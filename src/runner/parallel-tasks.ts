import { expandSubflows } from '@graph/expand-subflows.ts'
import { nodeOutputDefinitions, nodeVariableNames } from '@graph/workflow-variables.ts'
import { validateGraph, validatePublishConnections } from '@graph/validate.ts'
import { upstreamNodes } from '@graph/upstream-nodes.ts'
import { createHash } from 'node:crypto'
import { createNode, createEdge } from '@graph/mutate.ts'
import { parallelConfigErrors, taskWorkflow, taskOutputMappings } from '@graph/parallel-tasks.ts'
import { resolveBindingInContext, type WorkflowContext } from './context.ts'
import { safeErrorMessage } from './error-message.ts'
import type { JsonValue, ParallelTasksConfig, WorkflowGraph, WorkflowNode } from '@graph/types.ts'
import type { BrowserDriver, BrowserRunOptions } from './browser-run.ts'
import type { RunHandlers, RunLogLine, RunState, StepResult } from './walk.ts'

type TaskState = { name: string; status: 'pending' | 'running' | 'waiting-approval' | 'succeeded' | 'failed'; outputs: Record<string, JsonValue>; error?: string }
export interface ParallelProgress { readonly result: JsonValue; readonly logs: readonly RunLogLine[] }

function selectedValue(values: Readonly<Record<string, JsonValue>>, path: string): JsonValue {
  let value: unknown = values
  for (const part of path.replace(/\[(\d+)\]/g, '.$1').split('.')) {
    if (value === null || typeof value !== 'object' || !Object.hasOwn(value, part)) throw new Error(`任务未产出所选变量：${path}`)
    value = (value as Record<string, unknown>)[part]
  }
  return structuredClone(value) as JsonValue
}

export async function executeParallelTasks(
  node: WorkflowNode & { config: ParallelTasksConfig }, graph: WorkflowGraph, context: WorkflowContext,
  driver: BrowserDriver, handlers: RunHandlers, options: BrowserRunOptions,
  run: (graph: WorkflowGraph, driver: BrowserDriver, handlers: RunHandlers, options: BrowserRunOptions) => Promise<RunState>,
  progress: (update: ParallelProgress) => void,
): Promise<StepResult> {
  const config = node.config
  const bundle = options.subflows ?? []
  const errors = [...parallelConfigErrors(config, graph, bundle),...config.tasks.flatMap(task=>task.graph?[...validateGraph({...task.graph,context:graph.context,webhook:graph.webhook},bundle,upstreamNodes(graph,node.id)),...validatePublishConnections(task.graph)].map(issue=>`任务「${task.name}」：${issue.message}`):[])]
  if (errors.length) throw new Error(errors.join('；'))
  // Freeze the common starting state before any task can execute.
  const snapshot = structuredClone(context)
  const plans = config.tasks.map(task => {
    const child = taskWorkflow(task, bundle)
    if (!child) throw new Error(`任务「${task.name}」缺少已发布流程版本`)
    const start = { ...createNode('start', {x:0,y:0}), id: `${node.id}_${task.id}_start`, config: {type:'start' as const, url:''} }
    const call = { ...createNode('call-subflow', {x:200,y:0}), id: `${node.id}_${task.id}_call`, name: task.name, config: {type:'call-subflow' as const, workflowId:child.workflowId, workflowVersion:child.version,
      inputMappings:task.inputMappings.map(mapping => ({inputName:mapping.inputName, source:{kind:'literal' as const, value:resolveBindingInContext(mapping.source,snapshot)}}))} }
    const end = { ...createNode('end', {x:400,y:0}), id:`${node.id}_${task.id}_end` }
    const wrapper: WorkflowGraph = {workflowId:`${node.id}_${task.id}`,name:task.name,version:1,entryNodeId:start.id,nodes:[start,call,end],edges:[createEdge(start.id,'default',call.id),createEdge(call.id,'default',end.id)],context:graph.context,webhook:graph.webhook,aiRecovery:graph.aiRecovery,aiRecoveryModelId:graph.aiRecoveryModelId,llm:context.llm,llms:Object.values(context.llms ?? {})}
    return {task, flow:wrapper, dependencies:task.graph?[child,...bundle.filter(flow=>flow.workflowId!==child.workflowId||flow.version!==child.version)]:bundle}
  })
  const stableVariables = Object.fromEntries(Object.entries(snapshot.variables).filter(([key]) => key !== config.outputName && !/^(successCount|failureCount)(_|$)/.test(key)))
  const fingerprint = createHash('sha256').update(JSON.stringify({config,inputs:snapshot.inputs,variables:stableVariables,llm:snapshot.llm,llms:snapshot.llms,versions:bundle.map(f=>[f.workflowId,f.version])})).digest('hex')
  const previous = snapshot.outputs[node.id]?.[config.outputName] as { fingerprint?:string; status?:string; tasks?:Record<string,TaskState> } | undefined
  const taskStates: Record<string,TaskState> = Object.fromEntries(plans.map(({task}) => {
    const cached = previous?.status === 'failed' && previous.fingerprint === fingerprint ? previous.tasks?.[task.id] : undefined
    return [task.id, cached?.status === 'succeeded' ? structuredClone(cached) : {name:task.name,status:'pending',outputs:{}}]
  }))
  const summary = (status='running'): JsonValue => ({kind:'parallel-tasks',status,fingerprint,completed:Object.values(taskStates).filter(t=>t.status==='succeeded').length,total:plans.length,tasks:structuredClone(taskStates)})
  const emit = (logs: readonly RunLogLine[] = []) => {
    const states = Object.values(taskStates)
    const waiting = states.some(task=>task.status==='waiting-approval') && !states.some(task=>task.status==='running'||task.status==='pending')
    progress({result:summary(waiting?'waiting-approval':'running'),logs})
  }
  emit()
  const replayBlocked = new Set<string>()
  let mutationAttempted = false
  for (let attempt=1; attempt<=Math.max(1,node.execution.maxAttempts); attempt++) {
    const settled = await Promise.allSettled(plans.map(async ({task,flow,dependencies}) => {
      if (taskStates[task.id].status === 'succeeded' || replayBlocked.has(task.id)) return
      taskStates[task.id] = {name:task.name,status:'running',outputs:{}}
      let seenLogs=0
      emit([{at:Date.now(),nodeId:node.id,nodeName:node.name,message:`任务「${task.name}」开始（第 ${attempt} 次尝试）`}])
      try {
        const state = await run(flow, driver, {
          ...handlers, queueApproval:undefined,
          onUpdate: state => {
            taskStates[task.id].status = state.status === 'waiting-approval' ? 'waiting-approval' : 'running'
            const logs = state.logs.slice(seenLogs).map(log => ({...log,nodeName:`${node.name} / ${task.name} / ${log.nodeName}`}))
            seenLogs=state.logs.length
            emit(logs)
          },
          requestApproval: handlers.requestApproval === undefined ? undefined : prompt => handlers.requestApproval!({...prompt,executionId:context.runtime.executionId,workflowId:context.runtime.workflowId,nodeName:`${task.name} / ${prompt.nodeName}`}),
        }, {executionId:context.runtime.executionId,outputs:structuredClone(snapshot.outputs),inputs:structuredClone(snapshot.inputs),variables:structuredClone(snapshot.variables),subflows:dependencies,listRowAiModelLookup:options.listRowAiModelLookup,signal:options.signal,allowExistingPage:true,blockingApprovals:true})
        if (state.preventReplay) mutationAttempted = true
        if (state.status !== 'succeeded') {
          if (state.preventReplay) replayBlocked.add(task.id)
          throw new Error(`任务执行失败：${[...state.logs].reverse().find(log=>/失败|超时/.test(log.message))?.message ?? state.status}`)
        }
        const written = new Set<string>()
        for(const source of expandSubflows(flow,dependencies).nodes){
          if(state.nodes[source.id]!=='succeeded')continue
          if(source.type==='set-variable')for(const name of nodeVariableNames(source))written.add(name)
          const values=state.outputs[source.id]??{}
          for(const definition of nodeOutputDefinitions(source))if(definition.variableName&&Object.hasOwn(values,definition.name))written.add(definition.variableName)
        }
        const mappings=taskOutputMappings(task,dependencies).filter(mapping=>task.outputMappings.length||!task.graph||written.has(mapping.variable))
        const outputs = Object.fromEntries(mappings.map(mapping => [mapping.name, selectedValue(state.variables ?? {}, mapping.variable)]))
        taskStates[task.id] = {name:task.name,status:'succeeded',outputs}
      } catch (error) {
        taskStates[task.id] = {name:task.name,status:'failed',outputs:{},error:safeErrorMessage(error)}
      }
      emit([{at:Date.now(),nodeId:node.id,nodeName:node.name,message:`任务「${task.name}」${taskStates[task.id].status === 'succeeded' ? '成功' : '失败'}；已完成 ${Object.values(taskStates).filter(t=>t.status==='succeeded').length}/${plans.length}${taskStates[task.id].error ? `：${taskStates[task.id].error}` : ''}`}])
    }))
    const rejected = settled.find(item => item.status === 'rejected')
    if (rejected?.status === 'rejected') throw rejected.reason
    if (Object.values(taskStates).every(task=>task.status==='succeeded')) {
      const outputs: Record<string,JsonValue> = {[config.outputName]:summary('succeeded')}
      for (const task of Object.values(taskStates)) Object.assign(outputs,task.outputs)
      return {message:`${plans.length} 个并行任务全部成功，继续下一节点`,outputs,preventReplay:mutationAttempted}
    }
  }
  const failed=Object.values(taskStates).filter(t=>t.status==='failed').map(t=>t.name)
  return {message:`并行任务失败：${failed.join('、')}；已保留成功任务结果${replayBlocked.size ? '，已停止重试可能写入页面的任务' : '，重试时仅执行失败任务'}`,halt:'failed',status:node.execution.onError==='human-handoff'?'waiting-user':'failed',outputs:{[config.outputName]:summary('failed')},preventReplay:mutationAttempted}
}

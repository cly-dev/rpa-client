import { subflowInputTypeWarning } from './subflow-input-types.ts'
import { expandSubflows } from './expand-subflows.ts'
import { nodeVariableNames } from './workflow-variables.ts'
import type { ParallelTasksConfig, ParallelTask, WorkflowGraph, WorkflowNode } from './types.ts'

/** Includes dependencies hidden inside a parallel task, without exposing task-private variables. */
export function workflowCalls(graph: WorkflowGraph): WorkflowNode[] {
  return graph.nodes.flatMap(node => node.config.type === 'call-subflow' ? [node] : node.config.type === 'parallel-tasks'
    ? node.config.tasks.flatMap(task => task.graph ? workflowCalls(task.graph) : [{ ...node, id: `${node.id}::${task.id}`, name: `${node.name} · ${task.name}`, type: 'call-subflow' as const, config: { type: 'call-subflow' as const, workflowId: task.workflowId, workflowVersion: task.workflowVersion, inputMappings: task.inputMappings } }]) : [])
}

export function taskOutputMappings(task: ParallelTask, bundle: readonly WorkflowGraph[] = []): readonly {name:string;variable:string}[] {
  if(task.outputMappings.length || !task.graph) return task.outputMappings
  let graph=task.graph
  try {graph=expandSubflows(graph,bundle)} catch { /* dependency validation reports missing revisions */ }
  const names=[...new Set(graph.nodes.filter(n=>!['start','end','call-subflow','for-each','continue-loop'].includes(n.type)).flatMap(nodeVariableNames))]
  return names.filter(name=>!name.startsWith('subflow_')).map(name=>({name,variable:name}))
}

export function taskWorkflow(task: ParallelTask, bundle: readonly WorkflowGraph[]): WorkflowGraph | undefined {
  return task.graph ?? bundle.find(flow => flow.workflowId === task.workflowId && flow.version === task.workflowVersion)
}

export function graphUsesPage(graph: WorkflowGraph): boolean {
  return graph.nodes.some(({config: c}) => {
    if (c.type === 'start') return !!c.url.trim()
    if (c.type === 'wait') return !!(typeof c.selector === 'string' ? c.selector : c.selector.value).trim()
    if (c.type === 'page-action') return c.steps.some(step => step.type !== 'wait' || !!(typeof step.selector === 'string' ? step.selector : step.selector?.value ?? '').trim())
    if (c.type === 'condition') return c.mode === 'url' || c.mode === 'element'
    return ['file-download','open-page','click','type','extract','list-row-action','api-listen'].includes(c.type)
  })
}

export function parallelConfigErrors(config: ParallelTasksConfig, graph: WorkflowGraph, bundle: readonly WorkflowGraph[]): string[] {
  const errors: string[] = []
  const ids = new Set<string>()
  const targets = new Set<string>()
  const validName = (name: string) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && !['__proto__','prototype','constructor','successCount','failureCount','currentItem','currentIndex'].includes(name)
  if (config.tasks.length < 2 || config.tasks.length > 8) errors.push('请配置 2～8 个并行任务')
  if (!validName(config.outputName)) errors.push('请填写有效且非保留的结果变量名')
  targets.add(config.outputName)
  let pageTasks = 0
  const checkDependencies = (flow: WorkflowGraph, ancestors: readonly string[]) => {
    if (ancestors.includes(flow.workflowId) || ancestors.length >= 10) throw new Error('并行任务存在循环依赖或嵌套超过 10 层')
    for (const call of workflowCalls(flow)) {
      if (call.config.type !== 'call-subflow') continue
      const config = call.config
      const child = bundle.find(item => item.workflowId === config.workflowId && item.version === config.workflowVersion)
      if (!child) throw new Error(`缺少已发布任务流程：${call.name}`)
      checkDependencies(child, [...ancestors, flow.workflowId])
    }
  }
  const usesPage = (flow: WorkflowGraph): boolean => { const expanded=expandSubflows(flow,bundle);return graphUsesPage(expanded) || expanded.nodes.some(node => node.config.type === 'parallel-tasks' && node.config.tasks.some(task => {
    const child = taskWorkflow(task, bundle)
    return child ? usesPage(child) : false
  })) }
  for (const task of config.tasks) {
    if (!/^[A-Za-z0-9_-]+$/.test(task.id) || ids.has(task.id)) errors.push('任务标识不能为空、不能重复且只能包含字母、数字、下划线和短横线')
    ids.add(task.id)
    if (!task.name.trim()) errors.push('请填写任务名称')
    if (!task.graph && (!task.workflowId.trim() || !Number.isInteger(task.workflowVersion) || (task.workflowVersion ?? 0) < 1)) errors.push(`任务「${task.name}」请选择已发布的流程版本`)
    for (const output of taskOutputMappings(task,bundle)) {
      if (!validName(output.name) || !/^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*|\[\d+\])*$/.test(output.variable)) errors.push(`任务「${task.name}」的输出名称或来源无效`)
      if (targets.has(output.name)) errors.push(`多个任务不能写入同一个变量：${output.name}`)
      targets.add(output.name)
    }
    if (new Set(task.inputMappings.map(item => item.inputName)).size !== task.inputMappings.length) errors.push(`任务「${task.name}」输入映射重复`)
    if (task.workflowId === graph.workflowId) errors.push('并行任务不能调用自身流程')
    if(task.graph && !task.graph.nodes.some(n=>!['start','end'].includes(n.type)))errors.push(`任务「${task.name}」至少需要一个处理节点`)
    const child = taskWorkflow(task, bundle)
    if (!child) { if (bundle.length > 0) errors.push(`任务「${task.name}」缺少对应的已发布版本`); continue }
    try {
      checkDependencies(child, [graph.workflowId])
      if (usesPage(child)) pageTasks++
      const expanded = expandSubflows(child, bundle)
      const available = new Set([...(expanded.context?.variables ?? []).map(item => item.name), ...expanded.nodes.flatMap(nodeVariableNames)])
      for (const output of taskOutputMappings(task,bundle)) if (!available.has(output.variable.split(/[.\[]/)[0])) errors.push(`任务「${task.name}」没有输出变量：${output.variable}`)
      for (const input of task.graph ? [] : child.context?.inputs ?? []) {
        const mapping = task.inputMappings.find(item => item.inputName === input.name)
        if (mapping) { const warning = subflowInputTypeWarning(graph,input,mapping.source); if (warning) errors.push(`任务「${task.name}」：${warning}`) }
        if (input.required && input.defaultValue === undefined && (!mapping || mapping.source.kind === 'literal' && (mapping.source.value === null || mapping.source.value === ''))) errors.push(`任务「${task.name}」缺少必填输入：${input.name}`)
      }
    } catch (error) { errors.push(error instanceof Error ? error.message : String(error)) }
  }
  if (pageTasks > 1) errors.push('同一页面只能由一个并行任务操作，请将其他页面操作改为串行')
  return [...new Set(errors)]
}

import type { WorkflowGraph, WorkflowNode, ParallelTask } from './types.ts'

export function emptyTaskGraph(id: string, name: string): WorkflowGraph {
  const make = (type: 'start'|'end', x: number): WorkflowNode => ({id:`${id}_${type}`,type,name:type==='start'?'任务入口':'任务完成',position:{x,y:100},inputBindings:{},config:type==='start'?{type,url:''}:{type},execution:{timeoutMs:30000,maxAttempts:1,onError:'human-handoff'}})
  const start=make('start',0),end=make('end',600)
  return {workflowId:`inline_${id}`,name,version:1,entryNodeId:start.id,nodes:[start,end],edges:[{id:`${id}_empty`,sourceNodeId:start.id,sourcePort:'default',targetNodeId:end.id}]}
}

/** Move a closed region; ambiguous boundary rewiring is rejected before any mutation. */
export function moveNodesIntoTask(graph: WorkflowGraph, ownerId: string, taskId: string, selectedIds: readonly string[]): WorkflowGraph {
  const owner=graph.nodes.find(n=>n.id===ownerId)
  if(owner?.config.type!=='parallel-tasks')throw new Error('请选择并行任务容器')
  const task=owner.config.tasks.find(t=>t.id===taskId)
  if(!task)throw new Error('任务不存在')
  const chosen=new Set(selectedIds)
  const nodes=graph.nodes.filter(n=>chosen.has(n.id))
  if(!nodes.length||nodes.some(n=>['start','end'].includes(n.type)||n.id===ownerId))throw new Error('不能移入主流程入口、结束节点或容器自身')
  if(nodes.length!==chosen.size)throw new Error('所选节点已变化，请重新选择')
  if(task.graph?.nodes.some(n=>!['start','end'].includes(n.type)))throw new Error('请选择空任务区域，避免覆盖已有节点')
  const incoming=graph.edges.filter(e=>!chosen.has(e.sourceNodeId)&&chosen.has(e.targetNodeId))
  const outgoing=graph.edges.filter(e=>chosen.has(e.sourceNodeId)&&!chosen.has(e.targetNodeId))
  const entryIds=new Set(incoming.map(e=>e.targetNodeId)), exitIds=new Set(outgoing.map(e=>e.targetNodeId))
  if(entryIds.size>1||exitIds.size>1)throw new Error('所选节点有多个外部入口或出口，请先调整连线后再移动')
  const internal=graph.edges.filter(e=>chosen.has(e.sourceNodeId)&&chosen.has(e.targetNodeId)).map(e=>({...e,layoutPoints:undefined}))
  const rootNodes=nodes.filter(n=>!internal.some(e=>e.targetNodeId===n.id))
  const entry=[...entryIds][0]??(rootNodes.length===1?rootNodes[0].id:undefined)
  if(!entry)throw new Error('无法确定任务的唯一入口，请先连接所选节点')
  const seen=new Set<string>();const walk=(id:string)=>{if(seen.has(id))return;seen.add(id);internal.filter(e=>e.sourceNodeId===id).forEach(e=>walk(e.targetNodeId))};walk(entry)
  if(seen.size!==nodes.length)throw new Error('所选节点不属于同一段连通流程')
  const parentContinuation=graph.edges.find(e=>e.sourceNodeId===ownerId)
  if(outgoing.length && parentContinuation && parentContinuation.targetNodeId!==outgoing[0].targetNodeId && !chosen.has(parentContinuation.targetNodeId))throw new Error('容器出口与所选节点出口不一致，请先调整连线')
  // A downstream reference to an old node-output would become stale; require a variable binding first.
  const references=(value:unknown):boolean=>typeof value==='string'?[...value.matchAll(/\{\{\s*outputs\.([^.\s{}]+)\./g)].some(match=>chosen.has(match[1])):Array.isArray(value)?value.some(references):!!value&&typeof value==='object'?((value as {kind?:string;nodeId?:string}).kind==='node-output'&&chosen.has((value as {nodeId:string}).nodeId))||Object.values(value).some(references):false
  if(graph.nodes.some(n=>!chosen.has(n.id)&&n.id!==ownerId&&references(n)))throw new Error('外部节点直接引用了所选节点输出，请先改为变量引用后再移动')
  const body=emptyTaskGraph(taskId,task.name),start=body.nodes[0],end=body.nodes[1]
  const minX=Math.min(...nodes.map(n=>n.position.x)),minY=Math.min(...nodes.map(n=>n.position.y))
  const moved=nodes.map(n=>({...n,position:{x:n.position.x-minX+280,y:n.position.y-minY+100}}))
  const ports=(n:WorkflowNode):string[]=>n.config.type==='condition'?['matched','else']:n.config.type==='switch'?[...n.config.cases.map((_,i)=>`case-${i}`),'else']:n.config.type==='approval'?['approved','rejected','timeout']:n.config.type==='for-each'?['body','done']:n.config.type==='image-recognition'?[...n.config.cases.map(c=>`case-${c.id}`),'else']:n.type==='continue-loop'?[]:['default']
  const taskEdges=[...internal,{id:`${taskId}_entry`,sourceNodeId:start.id,sourcePort:'default',targetNodeId:entry},...nodes.flatMap(n=>ports(n).filter(port=>!internal.some(e=>e.sourceNodeId===n.id&&e.sourcePort===port)).map(port=>({id:`${taskId}_${n.id}_${port}_finish`,sourceNodeId:n.id,sourcePort:port,targetNodeId:end.id})))]
  const nextTask:ParallelTask={...task,graph:{...body,nodes:[start,...moved,{...end,position:{x:Math.max(...moved.map(n=>n.position.x))+300,y:100}}],edges:taskEdges}}
  const keep=graph.edges.filter(e=>!chosen.has(e.sourceNodeId)&&!chosen.has(e.targetNodeId))
  for(const e of incoming)if(e.sourceNodeId!==ownerId)keep.push({...e,targetNodeId:ownerId,layoutPoints:undefined})
  if(outgoing.length&&!keep.some(e=>e.sourceNodeId===ownerId))keep.push({id:`${ownerId}_return`,sourceNodeId:ownerId,sourcePort:'default',targetNodeId:outgoing[0].targetNodeId})
  return {...graph,nodes:graph.nodes.filter(n=>!chosen.has(n.id)).map(n=>n.id===ownerId?{...owner,config:{...owner.config,tasks:owner.config.type==='parallel-tasks'?owner.config.tasks.map(t=>t.id===taskId?nextTask:t):[]}}:n),edges:keep}
}

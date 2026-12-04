import { getWorkflowRevision, RPA_SERVICE_URL } from '../workflow-api.ts'
import { planBulkSubflowVersionUpdate } from './subflow-version.ts'
import {useEffect,useMemo,useRef,useState,type ReactNode,type DragEvent} from 'react'
import {ReactFlow,Background,Controls,ReactFlowProvider,type ReactFlowInstance,type NodeChange,type Connection,type Edge} from '@xyflow/react'
import {createNode,createEdge,addNode,patchNode,removeNodes,connectOrRewire,removeEdges} from '@graph/mutate.ts'
import {autoLayoutGraph} from '@graph/layout.ts'
import {validateGraph,validatePublishConnections} from '@graph/validate.ts'
import {nodeVariableNames} from '@graph/workflow-variables.ts'
import {availableSubflowVariableNames} from './subflow-variables.ts'
import {upstreamNodes} from '@graph/upstream-nodes.ts'
import {emptyTaskGraph} from '@graph/parallel-structure.ts'
import type {WorkflowGraph,WorkflowNode,ParallelTask} from '@graph/types.ts'
import {FlowNode} from './FlowNode.tsx'
import {toFlowNodes,recordNodeMeasurements,type NodeSize} from './flow-nodes.ts'
import {Properties} from './Properties.tsx'
import {Palette,readPaletteType} from './Palette.tsx'
import {VariablesPanel} from './VariablesPanel.tsx'

const nodeTypes={studio:FlowNode}
interface Props {rootGraph:WorkflowGraph;owner:WorkflowNode;task:ParallelTask;subflows:readonly WorkflowGraph[];onChange:(graph:WorkflowGraph)=>void;onClose:()=>void}
export function TaskGraphEditor(props:Props):ReactNode{return <ReactFlowProvider><TaskCanvas {...props}/></ReactFlowProvider>}
function TaskCanvas({rootGraph,owner,task,subflows,onChange,onClose}:Props):ReactNode{
  useEffect(()=>{const overflow=document.body.style.overflow;document.body.style.overflow='hidden';return ()=>{document.body.style.overflow=overflow}},[])
  const legacy=subflows.find(flow=>flow.workflowId===task.workflowId&&flow.version===task.workflowVersion)
  const body=task.graph??legacy??emptyTaskGraph(task.id,task.name)
  const [,refreshMeasurements]=useState(0)
  const [selected,setSelected]=useState<string>(),[message,setMessage]=useState(''),[nested,setNested]=useState<{ownerId:string;taskId:string}>()
  const instance=useRef<ReactFlowInstance|null>(null),sizes=useRef(new Map<string,NodeSize>())
  const external=upstreamNodes(rootGraph,owner.id)
  const inheritedNames=[...new Set([...external.flatMap(nodeVariableNames),...availableSubflowVariableNames(rootGraph,subflows,owner.id)])]
  const graph:WorkflowGraph={...body,name:task.name,context:{inputs:rootGraph.context?.inputs??[],variables:rootGraph.context?.variables??[]},llms:rootGraph.llms,llm:rootGraph.llm,webhook:rootGraph.webhook}
  const update=(next:WorkflowGraph)=>onChange({...body,nodes:next.nodes,edges:next.edges})
  const issues=useMemo(()=>[...validateGraph(graph,subflows,external),...validatePublishConnections(graph)],[body,rootGraph,subflows])
  const remove=(id:string)=>{if(body.nodes.find(n=>n.id===id)?.type==='end'){setMessage('任务完成出口由系统保留');return}update(removeNodes(body,[id]));setSelected(undefined)}
  const nodes=toFlowNodes(graph,{},selected,remove,sizes.current,issues,(ownerId,taskId)=>setNested({ownerId,taskId}))
  const edges:Edge[]=body.edges.map(e=>({id:e.id,source:e.sourceNodeId,target:e.targetNodeId,sourceHandle:e.sourcePort,type:'default'}))
  const node=body.nodes.find(n=>n.id===selected)
  const change=(id:string,patch:Parameters<typeof patchNode>[2])=>update(patchNode(body,id,patch))
  const drop=(event:DragEvent<HTMLDivElement>)=>{event.preventDefault();const type=readPaletteType(event);if(!type||!instance.current)return
    const next=createNode(type,instance.current.screenToFlowPosition({x:event.clientX,y:event.clientY}));let g=addNode(body,next)
    const empty=body.nodes.length===2&&body.edges.length===1
    if(empty&&type!=='end'&&type!=='continue-loop'){
      const end=body.nodes.find(n=>n.type==='end')!
      // For branch nodes, users connect each outlet explicitly; the default path is wired for actions.
      const normal=!['condition','switch','image-recognition','approval','for-each'].includes(type)
      g={...g,edges:[createEdge(body.entryNodeId,'default',next.id),...(normal?[createEdge(next.id,'default',end.id)]:[])]}
    }
    update(g);setSelected(next.id)
  }
  const nestedOwner=body.nodes.find(n=>n.id===nested?.ownerId),nestedTask=nestedOwner?.config.type==='parallel-tasks'?nestedOwner.config.tasks.find(t=>t.id===nested?.taskId):undefined
  return <div className="task-canvas-backdrop"><section className="task-canvas-editor" role="dialog" aria-modal="true" aria-label={`编辑任务 ${task.name}`}>
    <header><div><strong>{rootGraph.name} / {owner.name} / {task.name}</strong><small>直接拖入节点并连接；所有路径接到“任务完成”后，自动等待其他任务。</small></div><button type="button" onClick={async()=>{try{update(await autoLayoutGraph(body))}catch(error){setMessage(String(error))}}}>自动排列</button><button type="button" onClick={onClose}>返回并行容器</button></header>
    <div className="task-canvas-content"><Palette/><VariablesPanel extraVariables={inheritedNames} graph={graph} subflows={subflows}/><div className="task-canvas-area" onDragOver={e=>e.preventDefault()} onDrop={drop}>
      <ReactFlow nodes={nodes} edges={edges} nodeTypes={nodeTypes} onInit={i=>{instance.current=i}} fitView minZoom={0.08} deleteKeyCode={null}
        onNodeClick={(_,n)=>setSelected(n.id)} onPaneClick={()=>setSelected(undefined)}
        onNodesChange={(changes:NodeChange[])=>{if(recordNodeMeasurements(changes,sizes.current))refreshMeasurements(value=>value+1);const positions=new Map(changes.flatMap(c=>c.type==='position'&&c.position?[[c.id,c.position] as const]:[]));if(positions.size)update({...body,nodes:body.nodes.map(n=>positions.has(n.id)?{...n,position:positions.get(n.id)!}:n)});for(const c of changes)if(c.type==='select'&&c.selected)setSelected(c.id)}}
        onConnect={(c:Connection)=>{if(c.source&&c.target)update(connectOrRewire(body,createEdge(c.source,c.sourceHandle??'default',c.target)))}}
        onEdgeDoubleClick={(_,e)=>update(removeEdges(body,[e.id]))}><Background/><Controls/></ReactFlow>
      {message?<p className="task-canvas-message" role="status">{message}</p>:null}
    </div><Properties extraVariables={inheritedNames} disableNodeRun="请在主流程运行整个并行任务" graph={graph} node={node} subflows={subflows} onChange={change} onBatchSubflowVersion={async(workflowId,version)=>{const revision=await getWorkflowRevision(RPA_SERVICE_URL,workflowId,version);if(revision.stage!=='published')throw new Error('请选择已发布版本');const plan=planBulkSubflowVersionUpdate(body,workflowId,revision.graph,subflows);if(plan.removedMappings||plan.nodesMissingRequired)throw new Error('此变更涉及输入映射调整，请逐个节点切换版本并确认');update({...body,nodes:body.nodes.map(n=>plan.updates.has(n.id)?{...n,config:plan.updates.get(n.id)!}:n)});setMessage('已更新本任务内的子流程版本')}} batchSubflowBusy={false} onImport={n=>change(n.id,n)} onDelete={remove} onRun={()=>setMessage('请返回主流程运行并行任务；可先使用主流程的节点测试进行验证。')} onPick={()=>setMessage('请先在主流程拾取页面操作，再将节点移入任务；也可以在此填写选择器。')} onEditTask={(ownerId,taskId)=>setNested({ownerId,taskId})}/></div>
    <footer>{issues.length?`${issues.length} 项待处理：${issues.slice(0,3).map(i=>i.message).join('；')}`:'任务结构检查通过'} · 修改已同步到主流程草稿</footer>
  </section>{nestedOwner&&nestedTask?<TaskGraphEditor rootGraph={graph} owner={nestedOwner} task={nestedTask} subflows={subflows} onChange={g=>{if(nestedOwner.config.type==='parallel-tasks')change(nestedOwner.id,{config:{...nestedOwner.config,tasks:nestedOwner.config.tasks.map(t=>t.id===nestedTask.id?{...t,graph:g}:t)}})}} onClose={()=>setNested(undefined)}/>:null}</div>
}

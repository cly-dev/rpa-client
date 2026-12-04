import {it,expect} from 'vitest'
import {createNode,createEdge} from './mutate.ts'
import {emptyTaskGraph,moveNodesIntoTask} from './parallel-structure.ts'
import {parseWorkflow} from './parse.ts'
import {workflowCalls} from './parallel-tasks.ts'
import type {WorkflowGraph} from './types.ts'
function fixture(){
 const start={...createNode('start',{x:0,y:0}),config:{type:'start' as const,url:''}},a=createNode('code',{x:200,y:0}),b=createNode('transform',{x:400,y:0}),end=createNode('end',{x:600,y:0}),parallel=createNode('parallel-tasks',{x:300,y:300})
 const graph:WorkflowGraph={workflowId:'root',name:'Root',version:1,entryNodeId:start.id,nodes:[start,a,b,end,parallel],edges:[createEdge(start.id,'default',a.id),createEdge(a.id,'default',b.id),createEdge(b.id,'default',end.id)]}
 if(parallel.config.type!=='parallel-tasks')throw new Error('fixture')
 return {graph,start,a,b,end,parallel,task:parallel.config.tasks[0]}
}
it('moves a connected region without changing node configurations and reconnects its parent path',()=>{
 const {graph,a,b,start,end,parallel,task}=fixture();const moved=moveNodesIntoTask(graph,parallel.id,task.id,[a.id,b.id]);const owner=moved.nodes.find(n=>n.id===parallel.id)!
 if(owner.config.type!=='parallel-tasks')throw new Error('type')
 const body=owner.config.tasks[0].graph!
 expect(body.nodes.find(n=>n.id===a.id)?.config).toEqual(a.config);expect(body.edges.some(e=>e.sourceNodeId===a.id&&e.targetNodeId===b.id)).toBe(true)
 expect(moved.nodes.some(n=>n.id===a.id)).toBe(false);expect(moved.edges.some(e=>e.sourceNodeId===start.id&&e.targetNodeId===parallel.id)).toBe(true);expect(moved.edges.some(e=>e.sourceNodeId===parallel.id&&e.targetNodeId===end.id)).toBe(true)
 expect(parseWorkflow(JSON.parse(JSON.stringify(moved))).ok).toBe(true)
})
it('rejects multi-entry regions and stale downstream node-output references atomically',()=>{
 const {graph,a,b,parallel,task,end}=fixture();const snapshot=JSON.stringify(graph)
 expect(()=>moveNodesIntoTask(graph,parallel.id,task.id,[graph.entryNodeId])).toThrow('主流程入口')
 expect(()=>moveNodesIntoTask({...graph,edges:[...graph.edges,createEdge(graph.entryNodeId,'extra',b.id)]},parallel.id,task.id,[a.id,b.id])).toThrow('多个外部入口')
 const external={...graph,nodes:graph.nodes.map(n=>n.id===end.id?{...n,inputBindings:{value:{kind:'node-output' as const,nodeId:a.id,port:'result'}}}:n)}
 expect(()=>moveNodesIntoTask(external,parallel.id,task.id,[a.id,b.id])).toThrow('变量引用')
 expect(JSON.stringify(graph)).toBe(snapshot)
})
it('collects subflow dependencies inside embedded task graphs',()=>{
 const {graph,parallel,task}=fixture(),call=createNode('call-subflow',{x:0,y:0})
 const body={...emptyTaskGraph(task.id,task.name),nodes:[{...call,config:{type:'call-subflow' as const,workflowId:'child',workflowVersion:3}}]}
 if(parallel.config.type!=='parallel-tasks')throw new Error('type')
 expect(workflowCalls({...graph,nodes:[{...parallel,config:{...parallel.config,tasks:[{...task,graph:body}]}}]}).map(n=>n.id)).toEqual([call.id])
})

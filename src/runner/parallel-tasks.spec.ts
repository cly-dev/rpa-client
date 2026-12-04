import {describe,it,expect} from 'vitest'
import {createNode,createEdge} from '@graph/mutate.ts'
import {parseWorkflow} from '@graph/parse.ts'
import {validateGraph} from '@graph/validate.ts'
import {availableVariableNames} from '@graph/workflow-variables.ts'
import {parallelConfigErrors,workflowCalls} from '@graph/parallel-tasks.ts'
import type {WorkflowGraph,WorkflowNode} from '@graph/types.ts'
import {runBrowser,type BrowserDriver} from './browser-run.ts'
import {runDry} from './dry-run.ts'

function flow(id:string,body:WorkflowNode[],inputs:WorkflowGraph['context']={inputs:[],variables:[]}):WorkflowGraph {
 const start={...createNode('start',{x:0,y:0}),id:`${id}-start`,config:{type:'start' as const,url:''}}
 const end={...createNode('end',{x:800,y:0}),id:`${id}-end`}
 const nodes=[start,...body,end]
 return {workflowId:id,name:id,version:1,entryNodeId:start.id,nodes,edges:nodes.slice(1).map((node,i)=>createEdge(nodes[i].id,'default',node.id)),context:inputs}
}
function child(id:string):WorkflowGraph {
 const api={...createNode('api-request',{x:200,y:0}),id:`${id}-api`,config:{type:'api-request' as const,url:`https://example.com/${id}`,method:'GET',body:'',responseType:'json' as const,jsonPath:'',outputName:'response',timeoutMs:1000}}
 const code={...createNode('code',{x:400,y:0}),id:`${id}-code`,config:{type:'code' as const,input:{kind:'literal' as const,value:''},inputs:[{name:'response',binding:{kind:'variable' as const,name:'response'}},{name:'value',binding:{kind:'workflow-input' as const,name:'value'}}],outputs:[{name:'result',valueType:'object' as const},{name:'shared',valueType:'number' as const}],outputName:'result',code:'return {result:{response:input.response,value:input.value,baseline:variables.shared},shared:variables.shared+1};'}}
 return flow(id,[api,code],{inputs:[{name:'value',type:'number',required:true}],variables:[]})
}
function setup(attempts=1){
 const a=child('a'),b=child('b')
 const node={...createNode('parallel-tasks',{x:200,y:0}),id:'parallel',execution:{timeoutMs:30000,maxAttempts:attempts,onError:'fail-run' as const},config:{type:'parallel-tasks' as const,outputName:'parallelResults',tasks:[a,b].map((g,i)=>({id:g.workflowId,name:`Task ${g.workflowId}`,workflowId:g.workflowId,workflowVersion:1,inputMappings:[{inputName:'value',source:{kind:'literal' as const,value:i+1}}],outputMappings:[{name:`result_${g.workflowId}`,variable:'result'}]}))}}
 const root=flow('root',[node],{inputs:[],variables:[{name:'shared',type:'number',defaultValue:10}]})
 return {a,b,node,root}
}
const handlers={onUpdate(){},wait:async()=>{}}
function driver(requestApi:NonNullable<BrowserDriver['requestApi']>):BrowserDriver{return {async openPage(){},async click(){},async type(){},async extract(){return ''},async waitFor(){},requestApi}}
const ok=driver(async req=>({status:200,url:req.url,data:{ok:true}}))

describe('parallel tasks',()=>{
 it('parses, exposes results to downstream pickers and validates task dependencies',()=>{
  const {a,b,root,node}=setup();const parsed=parseWorkflow(JSON.parse(JSON.stringify(root)));expect(parsed.ok).toBe(true)
  expect(validateGraph(root,[a,b])).toEqual([])
  expect(availableVariableNames(root,'root-end')).toEqual(expect.arrayContaining(['parallelResults','result_a','result_b']))
  expect(workflowCalls(root).map(n=>n.config.type==='call-subflow'&&n.config.workflowId)).toEqual(['a','b'])
  expect(parallelConfigErrors({...node.config,tasks:node.config.tasks.map(t=>({...t,outputMappings:[{name:'same',variable:'result'}]}))},root,[a,b]).join()).toContain('同一个变量')
 })
 it('starts both tasks before either finishes, isolates variables and commits only selected outputs',async()=>{
  const {a,b,root}=setup();let entered=0;let release!:()=>void
  const gate=new Promise<void>(resolve=>{release=resolve})
  const states:unknown[]=[]
  const state=await runBrowser(root,driver(async req=>{entered++;if(entered===2)release();await gate;return {status:200,url:req.url,data:{url:req.url}}}),{...handlers,onUpdate:s=>states.push(s.outputs.parallel?.parallelResults)},{subflows:[a,b]})
  expect(entered).toBe(2);expect(state.status).toBe('succeeded');expect(state.variables?.shared).toBe(10)
  expect(state.variables?.result_a).toMatchObject({value:1,baseline:10});expect(state.variables?.result_b).toMatchObject({value:2,baseline:10})
  expect(state.variables).not.toHaveProperty('response');expect(states.some(s=>(s as any)?.completed===1)).toBe(true)
  expect((state.variables?.parallelResults as any).completed).toBe(2)
 })
 it('retries only the failed task and does not duplicate successful work',async()=>{
  const {a,b,root}=setup(2);const counts={a:0,b:0}
  const state=await runBrowser(root,driver(async req=>{const key=req.url.endsWith('/a')?'a':'b';counts[key]++;if(key==='b'&&counts.b===1)throw new Error('temporary failure');return {status:200,url:req.url,data:true}}),handlers,{subflows:[a,b]})
  expect(state.status).toBe('succeeded');expect(counts).toEqual({a:1,b:2})
 })
 it('blocks downstream and persists successful checkpoints across explicit retries',async()=>{
  const {a,b,root}=setup();const counts={a:0,b:0};let broken=true
  const d=driver(async req=>{const key=req.url.endsWith('/a')?'a':'b';counts[key]++;if(key==='b'&&broken)throw new Error('failed');return {status:200,url:req.url,data:true}})
  const first=await runBrowser(root,d,handlers,{subflows:[a,b]});expect(first.status).toBe('failed');expect(first.nodes['root-end']).toBe('pending');expect(first.variables).not.toHaveProperty('result_a')
  broken=false
  const second=await runBrowser(root,d,handlers,{subflows:[a,b],variables:first.variables,outputs:first.outputs})
  expect(second.status).toBe('succeeded');expect(counts).toEqual({a:1,b:2})
 })
 it('rejects missing selected runtime outputs instead of publishing null',async()=>{
  const {a,b,node,root}=setup();const bad={...node,config:{...node.config,tasks:node.config.tasks.map(t=>({...t,outputMappings:[{name:`missing_${t.id}`,variable:'result.noSuchField'}]}))}}
  const state=await runBrowser({...root,nodes:root.nodes.map(n=>n.id===node.id?bad:n)},ok,handlers,{subflows:[a,b]})
  expect(state.status).toBe('failed');expect(state.variables).not.toHaveProperty('missing_a')
 })
 it('rejects multiple browser tasks and recursive task dependencies before starting tasks',()=>{
  const {a,b,node,root}=setup();const page=(g:WorkflowGraph)=>({...g,nodes:g.nodes.map(n=>n.type==='start'?{...n,config:{type:'start' as const,url:'https://example.com'}}:n)})
  expect(parallelConfigErrors(node.config,root,[page(a),page(b)]).join()).toContain('同一页面')
  const cycle={...a,nodes:[...a.nodes,{...node,config:{...node.config,tasks:node.config.tasks.map(t=>({...t,workflowId:'root'}))}}]}
  expect(parallelConfigErrors(node.config,root,[cycle,b,root]).join()).toContain('循环依赖')
 })
 it('supports approvals inside one task without delaying other tasks, and waits at the join',async()=>{
  const {a,b,root}=setup();const approval={...createNode('approval',{x:200,y:0}),id:'approval'}
  const start=a.nodes[0],end=a.nodes.at(-1)!,code=a.nodes.find(n=>n.type==='code')!
  const childApproval={...a,nodes:[start,approval,code,end],edges:[createEdge(start.id,'default',approval.id),createEdge(approval.id,'approved',code.id),createEdge(approval.id,'rejected',end.id),createEdge(approval.id,'timeout',end.id),createEdge(code.id,'default',end.id)]}
  let approve!:()=>void;let requested!:()=>void;const prompted=new Promise<void>(resolve=>{requested=resolve});const waiting=new Promise<void>(resolve=>{approve=resolve});let otherFinished=false;let joinedWaiting=false
  const execution=runBrowser(root,driver(async req=>{otherFinished=true;return {status:200,url:req.url,data:true}}),{...handlers,onUpdate:s=>{if(s.status==='waiting-approval')joinedWaiting=true},requestApproval:async prompt=>{expect(prompt.executionId).toBe('run-test');expect(prompt.workflowId).toBe('root');requested();await waiting;return {decision:'approved',comment:'',approverName:'Tester',decidedAt:new Date().toISOString()}}},{executionId:'run-test',subflows:[childApproval,b]})
  await prompted;await new Promise(resolve=>setTimeout(resolve,10));expect(otherFinished).toBe(true);expect(joinedWaiting).toBe(true);approve()
  const state=await execution;expect(state.status).toBe('succeeded')
 })
 it('simulates declared parallel outputs in dry runs without invoking real tasks',async()=>{
  const {a,b,root}=setup();const state=await runDry(root,handlers,[a,b]);expect(state.status).toBe('succeeded');expect(state.outputs.parallel).toHaveProperty('result_a',null);expect(state.logs.some(l=>l.message.includes('模拟'))).toBe(true)
 })
})

it('runs embedded node chains directly without published workflow references',async()=>{
 const {a,b,node,root}=setup()
 const inline={...node,config:{...node.config,tasks:node.config.tasks.map((task,i)=>({...task,workflowId:'',workflowVersion:undefined,graph:{...(i===0?a:b),context:{inputs:[],variables:[]}},inputMappings:[]}))}}
 const graph={...root,context:{...root.context!,inputs:[{name:'value',type:'number' as const,defaultValue:9}]},nodes:root.nodes.map(n=>n.id===node.id?inline:n)}
 expect(validateGraph(graph)).toEqual([])
 const state=await runBrowser(graph,ok,handlers)
 expect(state.status).toBe('succeeded');expect(state.variables?.result_a).toMatchObject({value:9,baseline:10});expect(state.variables?.result_b).toMatchObject({value:9,baseline:10})
})

it('rejects invalid internal task wiring and automatically detects duplicate produced variables',()=>{
 const {a,b,node,root}=setup()
 const tasks=node.config.tasks.map((task,i)=>({...task,workflowId:'',graph:{...(i===0?a:b),context:{inputs:[],variables:[]}},inputMappings:[],outputMappings:[]}))
 const config={...node.config,tasks}
 expect(parallelConfigErrors(config,root,[]).some(e=>e.includes('同一个变量'))).toBe(true)
 const broken={...root,nodes:root.nodes.map(n=>n.id===node.id?{...node,config:{...config,tasks:tasks.map((t,i)=>i===0?{...t,graph:{...t.graph,edges:[]}}:t)}}:n)}
 expect(validateGraph(broken).some(e=>e.nodeId===node.id&&e.message.includes('任务'))).toBe(true)
})

it('auto-exports only values produced on the executed internal branch, never stale parent values',async()=>{
 const {node,root}=setup()
 const condition={...createNode('condition',{x:100,y:100}),config:{type:'condition' as const,left:{kind:'literal' as const,value:true},path:'',equals:'true',clauses:[{binding:{kind:'literal' as const,value:true},operator:'equals' as const,value:true}]}}
 const code=(id:string,name:string)=>({...createNode('code',{x:300,y:100}),id,config:{type:'code' as const,input:{kind:'literal' as const,value:''},inputs:[],outputs:[{name,valueType:'number' as const}],outputName:name,code:`return {${name}:1};`}})
 const yes=code('yes','chosen'),no=code('no','skipped'),other=code('other','otherValue')
 const a=flow('inline-a',[condition,yes,no]),b=flow('inline-b',[other]);const end=a.nodes.at(-1)!
 const branch={...a,edges:[createEdge(a.entryNodeId,'default',condition.id),createEdge(condition.id,'matched',yes.id),createEdge(condition.id,'else',no.id),createEdge(yes.id,'default',end.id),createEdge(no.id,'default',end.id)]}
 const config={...node.config,tasks:node.config.tasks.map((task,i)=>({...task,workflowId:'',graph:i===0?branch:b,inputMappings:[],outputMappings:[]}))}
 const result=await runBrowser({...root,nodes:root.nodes.map(n=>n.id===node.id?{...node,config}:n)},ok,handlers,{variables:{skipped:42}})
 expect(result.status).toBe('succeeded');expect(result.variables?.chosen).toBe(1);expect(result.variables?.skipped).toBe(42);expect((result.variables?.parallelResults as any).tasks.a.outputs).not.toHaveProperty('skipped')
})

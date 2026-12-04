import {existsSync} from 'node:fs'
import {chromium} from 'playwright'
import {createServer} from 'vite'
import {describe,it,expect} from 'vitest'

describe.skipIf((process.env.RPA_BROWSER_INTEGRATION!=='1'&&import.meta.env.MODE!=='parallel-test')||!existsSync(chromium.executablePath()))('parallel tasks editor',()=>{
 it('edits inline task nodes and output mappings without selecting published workflows',async()=>{
  const html=`<html><head><meta charset="utf-8"></head><body><div id="root"></div><script type="module">
import React from '/node_modules/.vite/deps/react.js';import ReactDOM from '/node_modules/.vite/deps/react-dom_client.js';const {createRoot}=ReactDOM;
import {Properties} from '/src/renderer/studio/Properties.tsx';import {TaskGraphEditor} from '/src/renderer/studio/TaskGraphEditor.tsx';import '/node_modules/@xyflow/react/dist/style.css';import {createNode,createEdge} from '/src/graph/mutate.ts';import '/src/renderer/styles.css';
const start={...createNode('start',{x:0,y:0}),config:{type:'start',url:''}};const parallel=createNode('parallel-tasks',{x:300,y:0});const end=createNode('end',{x:600,y:0});
const child={workflowId:'child',name:'任务流程',version:1,entryNodeId:'s',nodes:[{...start,id:'s'},{...createNode('code',{x:200,y:0}),id:'c',config:{type:'code',input:{kind:'literal',value:''},inputs:[],outputs:[{name:'result',valueType:'string'}],code:'return {result:"OK"};',outputName:'result'}},{...end,id:'e'}],edges:[createEdge('s','default','c'),createEdge('c','default','e')],context:{inputs:[],variables:[]}};
localStorage.setItem('rpa:pms-auth-session',JSON.stringify({token:'header.payload.signature',tokenType:'Bearer',expiresAt:'2099-01-01T00:00:00.000Z',user:{id:'42',username:'tester',name:'测试员'}}));
window.fetch=async(url)=>{const u=String(url);const data=u.includes('/revisions/1')?{version:1,stage:'published',graph:child}:u.includes('/revisions')?{items:[{id:'r1',version:1,stage:'published'}]}:u.includes('/workspaces')?{items:[{id:'default',name:'默认空间'}]}:{items:[{id:'child',name:'任务流程',workspaceId:'default',status:'published',publishedVersion:1}],total:1};return {ok:true,status:200,json:async()=>({code:0,data})}};
function App(){const [graph,setGraph]=React.useState({workflowId:'parent',name:'并行测试',version:1,entryNodeId:start.id,nodes:[start,parallel,end],edges:[createEdge(start.id,'default',parallel.id),createEdge(parallel.id,'default',end.id)]});const [edit,setEdit]=React.useState();window.graph=graph;const owner=graph.nodes.find(n=>n.id===parallel.id),task=owner.config.tasks.find(t=>t.id===edit);return React.createElement(React.Fragment,null,React.createElement(Properties,{graph,node:owner,subflows:[],onEditTask:(_id,taskId)=>setEdit(taskId),onChange:(id,patch)=>setGraph(g=>({...g,nodes:g.nodes.map(n=>n.id===id?{...n,...patch}:n)})),onBatchSubflowVersion:async()=>{},onImport:()=>{},onDelete:()=>{},onRun:()=>{},onPick:()=>{}}),task?React.createElement(TaskGraphEditor,{rootGraph:graph,owner,task,subflows:[],onClose:()=>setEdit(undefined),onChange:body=>setGraph(g=>({...g,nodes:g.nodes.map(n=>n.id===parallel.id?{...n,config:{...n.config,tasks:n.config.tasks.map(t=>t.id===edit?{...t,graph:body}:t)}}:n)}))}):null)}
createRoot(document.getElementById('root')).render(React.createElement(App));
</script></body></html>`
  const server=await createServer({configFile:false,root:process.cwd(),define:{'import.meta.env.VITE_RPA_SERVICE_URL':JSON.stringify('http://mock.local')},esbuild:{jsx:'automatic'},resolve:{alias:{'@graph':process.cwd()+'/src/graph','@runner':process.cwd()+'/src/runner'}},optimizeDeps:{entries:[],include:['react','react-dom/client','react/jsx-runtime','react/jsx-dev-runtime','squire-rte','dompurify','@codemirror/state','@codemirror/view','react-dom','@codemirror/autocomplete','@codemirror/lang-javascript','elkjs/lib/elk.bundled.js','@xyflow/react']},server:{host:'127.0.0.1',port:0},plugins:[{name:'parallel-editor-test',configureServer(s){s.middlewares.use('/__parallel_test',(_req,res)=>{res.setHeader('Content-Type','text/html');res.end(html)})}}]})
  const errors:string[]=[]
  let browser:Awaited<ReturnType<typeof chromium.launch>>|undefined
  try{
   await server.listen();browser=await chromium.launch({headless:true});const page=await browser.newPage({viewport:{width:1500,height:1000}});page.setDefaultTimeout(8000);page.on('pageerror',e=>errors.push(e.message));page.on('requestfailed',req=>errors.push(req.url()+' '+req.failure()?.errorText));page.on('response',res=>{if(res.status()>=400)errors.push(String(res.status())+' '+res.url())});page.on('console',msg=>{if(msg.type()==='error')errors.push(msg.text())});
   await page.goto(`http://127.0.0.1:${(server.httpServer!.address() as any).port}/__parallel_test`)
   await page.waitForFunction(()=>!!(window as any).graph);
   expect(errors).toEqual([])
   await page.getByLabel('任务 1 名称',{exact:true}).fill('车型核查')
   const first=page.getByRole('region',{name:'并行任务 1',exact:true})
   expect(await first.getByRole('combobox').count()).toBe(0)
   await first.getByRole('button',{name:'编辑任务节点',exact:true}).click()
   const dialog=page.getByRole('dialog',{name:'编辑任务 车型核查',exact:true})
   await dialog.locator('.palette-item').filter({hasText:'用户代码'}).dragTo(dialog.locator('.task-canvas-area'),{targetPosition:{x:280,y:180}})
   await page.waitForFunction(()=>(window as any).graph.nodes.find((n:any)=>n.type==='parallel-tasks').config.tasks[0].graph.nodes.some((n:any)=>n.type==='code'))
   await dialog.locator('.properties-name-field input').fill('解析客户描述')
   await dialog.getByRole('button',{name:'返回并行容器',exact:true}).click()
   await first.getByRole('button',{name:'＋ 添加输出',exact:true}).click()
   await page.getByLabel('任务 1 输出 1 来源',{exact:true}).selectOption('result')
   await page.getByLabel('任务 1 输出 1 名称',{exact:true}).fill('customerAnalysis')
   await page.getByRole('button',{name:'＋ 添加任务',exact:true}).click()
   await page.getByLabel('删除任务 3',{exact:true}).click()
   const config=await page.evaluate(()=>(window as any).graph.nodes.find((n:any)=>n.type==='parallel-tasks').config)
   expect(config.tasks).toHaveLength(2);expect(config.tasks[0].name).toBe('车型核查');expect(config.tasks[0].graph.nodes.find((n:any)=>n.type==='code').name).toBe('解析客户描述');expect(config.tasks[0].graph.edges).toHaveLength(2);expect(config.tasks[0].outputMappings).toEqual([{name:'customerAnalysis',variable:'result'}]);expect(errors).toEqual([])
   await page.screenshot({path:'/tmp/node-parallel-editor.png',fullPage:true})
  }catch(error){console.log('Browser errors:',errors);if(browser){const page=browser.contexts()[0]?.pages()[0];if(page){console.log('UI diagnostic:',await page.locator('body').innerText());await page.screenshot({path:'/tmp/parallel-task-editor-failure.png',fullPage:true})}}throw error}finally{await browser?.close();await server.close()}
 },30000)
})

import { existsSync } from 'node:fs'
import { chromium } from 'playwright'
import { createServer } from 'vite'
import { expect, it } from 'vitest'
import { openPlaywrightSession } from '../../runner/playwright-driver.ts'
import { displayPickedSelector } from './selector-display.ts'

it.skipIf(process.env.RPA_BROWSER_INTEGRATION !== '1' || !existsSync(chromium.executablePath()))('preserves legacy picks and switches new extract and wait nodes between container and text', async () => {
  const picker = await openPlaywrightSession({ headless: true })
  let picked: Awaited<ReturnType<typeof picker.pickElement>>
  try {
    const html = '<svg xmlns="http://www.w3.org/2000/svg" class="arco-icon arco-icon-sync" width="40" height="40" viewBox="0 0 40 40"><path style="pointer-events:none" fill="black" d="M0 0H40V40H0Z"/></svg>'
    await picker.driver.openPage(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`)
    const selecting = picker.pickElement()
    await picker.driver.waitFor(2000, '#__rpa_picker_panel__', 'visible')
    await picker.driver.click('svg.arco-icon.arco-icon-sync')
    await picker.driver.click('#__rpa_picker_panel__ [data-action="confirm"]')
    picked = await selecting
    expect(picked.tagName).toBe('svg')
    expect(picked.id).toBe('')
    expect(picked.selector).toBeTruthy()
  } finally { await picker.close() }
  const expectedSelector = displayPickedSelector(picked!.selector)

  const html = `<html><head><meta charset="utf-8"></head><body><div id="root"></div><script type="module">
    import React from '/node_modules/.vite/deps/react.js';
    import ReactDOM from '/node_modules/.vite/deps/react-dom_client.js';
    import {Studio} from '/src/renderer/studio/Studio.tsx';
    import {createNode,createEdge} from '/src/graph/mutate.ts';
    import {saveAuthSession} from '/src/renderer/auth.ts';
    import '/src/renderer/styles.css';
    const user={id:'test',username:'test',name:'Tester'};
    saveAuthSession({token:'test.session.token',tokenType:'Bearer',expiresAt:'2099-01-01T00:00:00Z',user});
    const start={...createNode('start',{x:0,y:0}),id:'start',config:{type:'start',url:''}};
    const action={...createNode('page-action',{x:240,y:0}),id:'action',name:'页面节点',config:{type:'page-action',steps:[{type:'wait',ms:1000},{type:'click',selector:''}]}};
    const wait={...createNode('wait',{x:480,y:0}),id:'wait',config:{type:'wait',mode:'hidden',selector:'',ms:1000}};
    const extract={...createNode('extract',{x:480,y:240}),id:'extract'};
    const containerWait={...createNode('wait',{x:720,y:240}),id:'container-wait'};
    const end={...createNode('end',{x:720,y:0}),id:'end'};
    let graph={workflowId:'svg-test',name:'SVG回填测试',version:1,entryNodeId:'start',context:{inputs:[],variables:[]},nodes:[start,action,wait,extract,containerWait,end],edges:[createEdge('start','default','action'),createEdge('action','default','wait'),createEdge('wait','default','extract'),createEdge('extract','default','container-wait'),createEdge('container-wait','default','end')]};
    const meta={id:'svg-test',workspaceId:'default',name:graph.name,kind:'main',status:'draft',publishedVersion:null,draftVersion:1,parentCount:0,childCount:0,createdAt:new Date().toISOString(),updatedAt:new Date().toISOString()};
    window.fetch=async(url,init)=>{
      let data={items:[],total:0,page:1,pageSize:20};
      if(String(url).includes('/workspaces'))data={items:[{id:'default',name:'默认空间',description:''}]};
      else if(String(url).includes('/workflows/svg-test')){
        if(init?.method==='PUT'){graph=JSON.parse(init.body).graph;window.savedGraph=graph}
        data={...meta,graph};
      }else if(String(url).includes('/workflows'))data={items:[meta],total:1,page:1,pageSize:20};
      return {ok:true,status:200,json:async()=>({code:0,data})};
    };
    window.studio=new Proxy({
      prepareAndPickElement:async(_graph,_url,mode)=>{
        window.pickedModes=(window.pickedModes||[]).concat(mode);
        if(window.cancelNextPick){window.cancelNextPick=false;return {...(${JSON.stringify(picked!)}),selector:''}}
        return {...(${JSON.stringify(picked!)}),selector:mode==='container'?'container:#price':mode==='text'?'text-exact:25.31USD · 父级:#price':(${JSON.stringify(picked!)}).selector};
      },
      pickElement:async()=>(${JSON.stringify(picked!)}),
      runWorkflow:async(graph,options)=>{
        window.nodeRunCall={graph,options};
        return {status:'succeeded',nodes:Object.fromEntries(graph.nodes.map(node=>[node.id,'succeeded'])),inputs:{},outputs:{},variables:{},logs:[]};
      },
      getDeviceInfo:async()=>({deviceId:'test',deviceName:'test',clientVersion:'test'})
    },{get:(target,key)=>target[key]??(String(key).startsWith('on')?()=>()=>{}:async()=>({ok:true}))});
    ReactDOM.createRoot(document.getElementById('root')).render(React.createElement(Studio,{currentUser:user,onLogout:()=>{}}));
  </script></body></html>`
  const server = await createServer({ configFile: false, root: process.cwd(), define: { 'import.meta.env.VITE_RPA_SERVICE_URL': JSON.stringify('http://mock.local') }, esbuild: { jsx: 'automatic' }, resolve: { alias: { '@graph': process.cwd() + '/src/graph', '@runner': process.cwd() + '/src/runner' } }, optimizeDeps: { entries: [], include: ['react', 'react-dom/client', 'react/jsx-runtime', 'react/jsx-dev-runtime', 'squire-rte', 'dompurify', '@codemirror/state', '@codemirror/view', 'react-dom', '@codemirror/autocomplete', '@codemirror/lang-javascript', 'elkjs/lib/elk.bundled.js', '@xyflow/react'] }, server: { host: '127.0.0.1', port: 0 }, plugins: [{ name: 'picker-backfill-test', configureServer(s) { s.middlewares.use('/__picker_test', (_req, res) => { res.setHeader('Content-Type', 'text/html'); res.end(html) }) } }] })
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined
  try {
    await server.listen()
    browser = await chromium.launch({ headless: true })
    const page = await browser.newPage({ viewport: { width: 1600, height: 1050 } })
    page.setDefaultTimeout(7000)
    const errors: string[] = []
    page.on('pageerror', error => errors.push(error.message))
    await page.goto(`http://127.0.0.1:${(server.httpServer!.address() as { port: number }).port}/__picker_test`)
    await page.locator('.workbench-flow-open').filter({ hasText: 'SVG回填测试' }).click()
    await page.locator('.react-flow__node[data-id="action"]').click()
    const steps = page.locator('.page-action-step')
    await steps.nth(0).getByRole('button', { name: '拾取', exact: true }).click()
    await expect.poll(() => steps.nth(0).getByRole('textbox').inputValue()).toBe(expectedSelector)
    await steps.nth(1).getByRole('button', { name: '拾取', exact: true }).click()
    await expect.poll(() => steps.nth(1).getByRole('textbox').first().inputValue()).toBe(expectedSelector)
    await page.locator('.react-flow__node[data-id="wait"]').click()
    expect(await page.getByRole('combobox', { name: '定位方式', exact: true }).inputValue()).toBe('legacy')
    await page.getByRole('button', { name: '拾取元素', exact: true }).click()
    await expect.poll(() => page.getByPlaceholder('点击拾取，或填写 CSS 选择器').inputValue()).toBe(expectedSelector)
    await expect.poll(() => page.evaluate(() => (window as any).savedGraph?.nodes.find((node: any) => node.id === 'action').config.steps[0].selector), { timeout: 5000 }).toBe(picked!.selector)
    await expect.poll(() => page.evaluate(() => (window as any).savedGraph?.nodes.find((node: any) => node.id === 'wait').config.selector), { timeout: 5000 }).toBe(picked!.selector)
    await page.locator('.react-flow__node[data-id="extract"]').click()
    await expect.poll(() => page.getByRole('combobox', { name: '定位方式', exact: true }).inputValue()).toBe('container')
    await page.getByRole('button', { name: '拾取元素', exact: true }).click()
    await expect.poll(() => page.getByPlaceholder('点击拾取页面元素').inputValue()).toBe('container:#price')
    await expect.poll(() => page.evaluate(() => (window as any).pickedModes.at(-1))).toBe('container')
    await page.getByRole('combobox', { name: '定位方式', exact: true }).selectOption('text')
    expect(await page.getByPlaceholder('点击拾取页面元素').inputValue()).toBe('container:#price')
    await page.getByRole('button', { name: '拾取元素', exact: true }).click()
    await expect.poll(() => page.getByPlaceholder('点击拾取页面元素').inputValue()).toBe('text-exact:25.31USD · 父级:#price')
    await expect.poll(() => page.evaluate(() => (window as any).pickedModes.at(-1))).toBe('text')
    await page.getByRole('combobox', { name: '定位方式', exact: true }).selectOption('container')
    await page.evaluate(() => { (window as any).cancelNextPick = true })
    await page.getByRole('button', { name: '拾取元素', exact: true }).click()
    expect(await page.getByPlaceholder('点击拾取页面元素').inputValue()).toBe('text-exact:25.31USD · 父级:#price')
    await page.locator('.react-flow__node[data-id="container-wait"]').click()
    await expect.poll(() => page.getByRole('combobox', { name: '定位方式', exact: true }).inputValue()).toBe('container')
    await page.getByRole('button', { name: '拾取元素', exact: true }).click()
    await expect.poll(() => page.getByPlaceholder('点击拾取，或填写 CSS 选择器').inputValue()).toBe('container:#price')
    await expect.poll(() => page.evaluate(() => (window as any).savedGraph?.nodes.find((node: any) => node.id === 'container-wait').config.selector)).toBe('container:#price')
    await page.getByRole('button', { name: '运行节点', exact: false }).click()
    const nodeRun = page.getByRole('dialog', { name: '运行节点', exact: true })
    await nodeRun.getByRole('radio', { name: /从当前节点执行到结束/ }).check()
    expect(await nodeRun.getByRole('radiogroup', { name: '浏览器窗口' }).count()).toBe(0)
    await nodeRun.getByRole('button', { name: '开始运行', exact: false }).click()
    await expect.poll(() => page.evaluate(() => (window as any).nodeRunCall?.graph.entryNodeId)).toBe('container-wait')
    const called = await page.evaluate(() => (window as any).nodeRunCall)
    expect(called.graph.nodes.map((node: any) => node.id)).toEqual(['container-wait', 'end'])
    expect(called.options).toMatchObject({ headless: false, reuseCurrentPage: true, requireCurrentPage: true })
    expect(called.options.stopAfterNodeId).toBeUndefined()
    expect(await page.evaluate(() => (window as any).savedGraph.nodes.length)).toBe(6)
    expect(errors).toEqual([])
  } catch (error) {
    const page = browser?.contexts()[0]?.pages()[0]
    if (page) console.log('UI:', (await page.locator('body').innerText()).slice(-3000))
    throw error
  } finally { await browser?.close(); await server.close() }
}, 45000)

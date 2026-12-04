import { existsSync } from 'node:fs'
import { chromium } from 'playwright'
import { createServer } from 'vite'
import { describe, expect, it } from 'vitest'

const enabled = process.env.RPA_BROWSER_INTEGRATION === '1' || import.meta.env.MODE === 'parallel-test'
describe.skipIf(!enabled || !existsSync(chromium.executablePath()))('file transfer node configuration', () => {
  it('configures a download button and multipart file, text and auth fields without breaking raw bodies', async () => {
    const html = `<html><body><div id="root"></div><script type="module">
import React from '/node_modules/.vite/deps/react.js';import ReactDOM from '/node_modules/.vite/deps/react-dom_client.js';
import {Properties} from '/src/renderer/studio/Properties.tsx';import {Palette} from '/src/renderer/studio/Palette.tsx';import {createNode,createEdge} from '/src/graph/mutate.ts';import '/src/renderer/styles.css';
const start=createNode('start',{x:0,y:0}),download=createNode('file-download',{x:200,y:0}),api=createNode('api-request',{x:400,y:0});
function App(){const [graph,setGraph]=React.useState({workflowId:'file-editor',name:'测试',version:1,entryNodeId:start.id,nodes:[start,download,{...api,config:{...api.config,body:'{"original":true}'}}],edges:[createEdge(start.id,'default',download.id),createEdge(download.id,'default',api.id)]});const [id,setId]=React.useState(download.id);window.graph=graph;window.editApi=()=>setId(api.id);return React.createElement(React.Fragment,null,React.createElement(Palette),React.createElement(Properties,{graph,node:graph.nodes.find(n=>n.id===id),subflows:[],onChange:(id,patch)=>setGraph(g=>({...g,nodes:g.nodes.map(n=>n.id===id?{...n,...patch}:n)})),onBatchSubflowVersion:async()=>{},onImport:()=>{},onDelete:()=>{},onRun:()=>{},onPick:(nodeId,field)=>{window.pick={nodeId,field}}}))};ReactDOM.createRoot(document.getElementById('root')).render(React.createElement(App));
</script></body></html>`
    const server = await createServer({ configFile: false, root: process.cwd(), define: { 'import.meta.env.VITE_RPA_SERVICE_URL': JSON.stringify('http://mock.local') }, esbuild: { jsx: 'automatic' }, resolve: { alias: { '@graph': process.cwd() + '/src/graph', '@runner': process.cwd() + '/src/runner' } }, optimizeDeps: { entries: [], include: ['react', 'react-dom/client', 'react/jsx-runtime', 'react/jsx-dev-runtime', 'squire-rte', 'dompurify', '@codemirror/state', '@codemirror/view', 'react-dom', '@codemirror/autocomplete', '@codemirror/lang-javascript', 'elkjs/lib/elk.bundled.js', '@xyflow/react'] }, server: { host: '127.0.0.1', port: 0 }, plugins: [{ name: 'file-editor-test', configureServer(s) { s.middlewares.use('/__file_test', (_req, res) => { res.setHeader('Content-Type', 'text/html'); res.end(html) }) } }] })
    let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined
    try {
      await server.listen(); browser = await chromium.launch({ headless: true })
      const page = await browser.newPage({ viewport: { width: 1300, height: 1100 } }); page.setDefaultTimeout(6000)
      const errors: string[] = []; page.on('pageerror', error => errors.push(error.message))
      await page.goto(`http://127.0.0.1:${(server.httpServer!.address() as { port: number }).port}/__file_test`)
      expect(await page.locator('.palette-item').filter({ hasText: '文件下载' }).count()).toBe(1)
      await page.getByPlaceholder('拾取页面下载按钮，支持 {{变量名}}').fill('#export')
      await page.getByRole('button', { name: '拾取按钮', exact: true }).click()
      expect(await page.evaluate(() => (window as any).pick.field)).toBe('selector')
      await page.getByLabel('文件变量名', { exact: true }).fill('exportedFile')
      await page.evaluate(() => (window as any).editApi())
      await page.getByLabel('请求体类型', { exact: true }).selectOption('multipart')
      await expect.poll(() => page.evaluate(() => (window as any).graph.nodes[2].config.method)).toBe('POST')
      await page.getByLabel('表单字段 1 名称', { exact: true }).fill('attachment')
      const option = await page.getByLabel('上传文件 1来源', { exact: true }).locator('option').filter({ hasText: '.exportedFile' }).getAttribute('value')
      await page.getByLabel('上传文件 1来源', { exact: true }).selectOption(option!)
      await page.getByRole('button', { name: '＋ 添加表单字段', exact: true }).click()
      await page.getByLabel('表单字段 2 名称', { exact: true }).fill('orderId')
      await page.getByRole('textbox', { name: '参数值 2内容', exact: true }).fill('{{orderId}}')
      const headers = page.locator('.api-form-section').filter({ has: page.locator('.api-form-heading strong', { hasText: '请求头' }) })
      await headers.getByRole('button', { name: '＋添加', exact: true }).click()
      await headers.getByPlaceholder('名称', { exact: true }).fill('Authorization')
      await headers.getByPlaceholder('值，可写 {{变量名}}', { exact: true }).fill('Bearer {{token}}')
      const config = await page.evaluate(() => (window as any).graph.nodes[2].config)
      expect(config.formFields[0]).toMatchObject({ name: 'attachment', type: 'file', value: { kind: 'node-output', port: 'exportedFile' } })
      expect(config.formFields[1]).toMatchObject({ name: 'orderId', type: 'text', value: { kind: 'literal', value: '{{orderId}}' } })
      expect(config.headers).toEqual([{ name: 'Authorization', value: 'Bearer {{token}}' }])
      await page.getByLabel('请求体类型', { exact: true }).selectOption('raw')
      expect(await page.evaluate(() => (window as any).graph.nodes[2].config.body)).toBe('{"original":true}')
      await page.getByLabel('请求体类型', { exact: true }).selectOption('multipart')
      expect(await page.getByLabel('表单字段 1 名称', { exact: true }).inputValue()).toBe('attachment')
      expect(errors).toEqual([])
      await page.screenshot({ path: '/tmp/rpa-file-transfer-editor.png', fullPage: true })
    } catch (error) { const page = browser?.contexts()[0]?.pages()[0]; if (page) { console.log('UI:', (await page.locator('body').innerText()).slice(-3000)); await page.screenshot({ path: '/tmp/rpa-file-transfer-editor-failure.png' }) }; throw error } finally { await browser?.close(); await server.close() }
  }, 30000)
})

import { typeRichContent } from '../../runner/rich-input.ts'
import { existsSync } from 'node:fs'
import { chromium } from 'playwright'
import { createServer } from 'vite'
import { describe, expect, it } from 'vitest'

describe.skipIf((process.env.RPA_BROWSER_INTEGRATION !== '1' && import.meta.env.MODE !== 'parallel-test') || !existsSync(chromium.executablePath()))('notification and rich input editing', () => {
  it('saves per-node delivery mode and applies rich drafts only on confirmation', async () => {
    const html = `<html><body><div id="root"></div><script type="module">
import React from '/node_modules/.vite/deps/react.js';import ReactDOM from '/node_modules/.vite/deps/react-dom_client.js';
import {ApprovalRichText} from '/src/renderer/studio/ApprovalRichText.tsx';window.showPreview=value=>{const container=document.createElement('div');container.id='preview';document.body.append(container);ReactDOM.createRoot(container).render(React.createElement(ApprovalRichText,{value}))};
import {Properties} from '/src/renderer/studio/Properties.tsx';import {createNode} from '/src/graph/mutate.ts';import '/src/renderer/styles.css';
window.fetch=async()=>({ok:true,status:200,json:async()=>({code:0,data:{items:[]}})});
const notice=createNode('handoff',{x:0,y:0});notice.config.note='Hello {{orderId}}';notice.notifications={enabled:true,onSuccess:true,messageTemplate:'Hello {{orderId}}'};
const page=createNode('page-action',{x:300,y:0});page.config.steps=[{type:'type',selector:'#message',value:{kind:'literal',value:'Hello {{orderId}}'}}];
function App(){const [graph,setGraph]=React.useState({workflowId:'test',name:'测试',version:1,entryNodeId:notice.id,nodes:[notice,page],edges:[],webhook:{url:'https://example.com/hook'}});const [id,setId]=React.useState(notice.id);window.graph=graph;window.selectPage=()=>setId(page.id);return React.createElement(React.Fragment,null,React.createElement('button',{onClick:()=>setId(page.id)},'编辑页面输入'),React.createElement(Properties,{graph,node:graph.nodes.find(n=>n.id===id),subflows:[],onChange:(id,patch)=>setGraph(g=>({...g,nodes:g.nodes.map(n=>n.id===id?{...n,...patch}:n)})),onBatchSubflowVersion:async()=>{},onImport:()=>{},onDelete:()=>{},onRun:()=>{},onPick:()=>{}}))};ReactDOM.createRoot(document.getElementById('root')).render(React.createElement(App));
</script></body></html>`
    const server = await createServer({ configFile: false, root: process.cwd(), define: { 'import.meta.env.VITE_RPA_SERVICE_URL': JSON.stringify('http://mock.local') }, esbuild: { jsx: 'automatic' }, resolve: { alias: { '@graph': process.cwd() + '/src/graph', '@runner': process.cwd() + '/src/runner' } }, optimizeDeps: { entries: [], include: ['react', 'react-dom/client', 'react/jsx-runtime', 'react/jsx-dev-runtime', 'squire-rte', 'dompurify', '@codemirror/state', '@codemirror/view', 'react-dom', '@codemirror/autocomplete', '@codemirror/lang-javascript', 'elkjs/lib/elk.bundled.js', '@xyflow/react'] }, server: { host: '127.0.0.1', port: 0 }, plugins: [{ name: 'rich-input-test', configureServer(s) { s.middlewares.use('/__rich_test', (_req, res) => { res.setHeader('Content-Type', 'text/html'); res.end(html) }) } }] })
    let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined
    try {
      await server.listen()
      browser = await chromium.launch({ headless: true })
      const page = await browser.newPage({ viewport: { width: 1200, height: 900 } })
      page.setDefaultTimeout(6000)
      const errors: string[] = []
      page.on('pageerror', error => errors.push(error.message))
      await page.goto(`http://127.0.0.1:${(server.httpServer!.address() as { port: number }).port}/__rich_test`)
      const summary = page.getByRole('checkbox', { name: '汇总发送', exact: true })
      await expect.poll(() => summary.isChecked()).toBe(false)
      await summary.check()
      await expect.poll(() => page.evaluate(() => (window as any).graph.nodes[0].notifications.summary)).toBe(true)
      await summary.uncheck()
      await expect.poll(() => page.evaluate(() => (window as any).graph.nodes[0].notifications.summary)).toBe(false)
      await summary.check()
      await page.getByRole('button', { name: '富文本编辑', exact: true }).click()
      let dialog = page.getByRole('dialog', { name: '富文本编辑：通知内容', exact: true })
      const editor = dialog.getByRole('textbox', { name: '通知内容', exact: true })
      await editor.click(); await page.keyboard.press('ControlOrMeta+A'); await page.keyboard.type('Cancelled edit')
      await dialog.getByRole('button', { name: '取消', exact: true }).click()
      expect(await page.evaluate(() => (window as any).graph.nodes[0].notifications.messageTemplate)).toBe('Hello {{orderId}}')
      await page.getByRole('button', { name: '富文本编辑', exact: true }).click()
      dialog = page.getByRole('dialog', { name: '富文本编辑：通知内容', exact: true })
      await dialog.getByRole('button', { name: '应用内容', exact: true }).click()
      expect(await page.evaluate(() => (window as any).graph.nodes[0].notifications.messageTemplate)).toBe('Hello {{orderId}}')
      await page.getByRole('button', { name: '富文本编辑', exact: true }).click()
      dialog = page.getByRole('dialog', { name: '富文本编辑：通知内容', exact: true })
      await dialog.getByRole('textbox', { name: '通知内容', exact: true }).click()
      await page.keyboard.press('ControlOrMeta+A')
      await page.keyboard.type('Please confirm {{orderId}}')
      await page.keyboard.press('ControlOrMeta+A')
      await dialog.getByRole('button', { name: '加粗', exact: true }).click()
      await expect.poll(() => dialog.getByRole('textbox', { name: '通知内容', exact: true }).innerHTML()).toMatch(/<(b|strong)>/)
      await dialog.getByRole('combobox', { name: '行高', exact: true }).selectOption('2')
      await expect.poll(() => dialog.getByRole('textbox', { name: '通知内容', exact: true }).innerHTML()).toMatch(/line-height:\s*2/)
      await dialog.getByRole('combobox', { name: '段落样式', exact: true }).selectOption('h2')
      await expect.poll(() => dialog.getByRole('textbox', { name: '通知内容', exact: true }).innerHTML()).toMatch(/<h2[^>]*line-height:\s*2/)

      await dialog.getByRole('button', { name: '应用内容', exact: true }).click()
      const content = await page.evaluate(() => (window as any).graph.nodes[0].notifications.messageTemplate)
      expect(content).toMatch(/<(b|strong)>/)
      expect(content).toContain('{{orderId}}')
      expect(content).toMatch(/line-height:\s*2/)
      await page.evaluate(value => (window as any).showPreview(value), content)
      await expect.poll(() => page.locator('#preview h2').evaluate(element => (element as HTMLElement).style.lineHeight)).toBe('2')
      expect(await page.evaluate(() => (window as any).graph.nodes[0].config.note)).toBe(content)
      expect(await summary.isChecked()).toBe(true)
      await page.getByRole('button', { name: '富文本编辑', exact: true }).click()
      dialog = page.getByRole('dialog', { name: '富文本编辑：通知内容', exact: true })
      await expect.poll(() => dialog.getByRole('combobox', { name: '行高', exact: true }).inputValue()).toBe('2')
      await dialog.getByRole('combobox', { name: '行高', exact: true }).selectOption('1.5')
      await expect.poll(() => dialog.getByRole('textbox', { name: '通知内容', exact: true }).innerHTML()).toMatch(/line-height:\s*1.5/)
      await dialog.getByRole('button', { name: '撤销', exact: true }).click()
      await expect.poll(() => dialog.getByRole('textbox', { name: '通知内容', exact: true }).innerHTML()).toMatch(/line-height:\s*2/)
      await dialog.getByRole('button', { name: '取消', exact: true }).click()
      expect(await page.evaluate(() => (window as any).graph.nodes[0].notifications.messageTemplate)).toBe(content)

      await page.evaluate(() => (window as any).selectPage())
      await page.getByRole('button', { name: '富文本编辑', exact: true }).click()
      dialog = page.getByRole('dialog', { name: '富文本编辑：步骤 1 输入内容', exact: true })
      await dialog.getByRole('textbox', { name: '步骤 1 输入内容', exact: true }).click()
      await page.keyboard.press('ControlOrMeta+A'); await page.keyboard.type('Page {{orderId}}')
      await page.keyboard.press('Enter'); await page.keyboard.type('Second paragraph')
      await page.keyboard.press('ControlOrMeta+A')
      await dialog.getByRole('combobox', { name: '行高', exact: true }).selectOption('1.5')
      await expect.poll(() => dialog.getByRole('textbox', { name: '步骤 1 输入内容', exact: true }).locator('[style*="line-height"]').count()).toBeGreaterThanOrEqual(2)

      await dialog.getByRole('button', { name: '应用内容', exact: true }).click()
      expect(await page.evaluate(() => (window as any).graph.nodes[1].config.steps[0].value.value)).toContain('Page {{orderId}}')
      expect(await page.evaluate(() => (window as any).graph.nodes[1].config.steps[0].inputFormat)).toBe('html')
      const targetPage = await browser.newPage()
      await targetPage.setContent('<div id="rich" contenteditable="true">Old</div><input id="plain">')
      await targetPage.evaluate(() => { (window as any).inputEvents = 0; document.querySelector('#rich')!.addEventListener('input', () => { (window as any).inputEvents++ }) })
      const target = targetPage.locator('#rich')
      expect(await typeRichContent(target, '<p style="line-height: 2"><strong>New</strong></p><img src="x" onerror="alert(1)"><script>bad()</script>', false)).toBe(true)
      expect(await target.innerHTML()).toMatch(/<(b|strong)>New<\/(b|strong)>/)
      expect(await target.innerHTML()).not.toMatch(/script|onerror|img/)
      expect(await target.locator('[style*="line-height"]').first().evaluate(element => (element as HTMLElement).style.lineHeight)).toBe('2')
      expect(await typeRichContent(target, '<p>More</p>', true)).toBe(true)
      expect(await target.innerText()).toContain('New')
      expect(await target.innerText()).toContain('More')
      expect(await targetPage.evaluate(() => (window as any).inputEvents)).toBeGreaterThanOrEqual(2)
      expect(await typeRichContent(targetPage.locator('#plain'), '<b>raw</b>', false)).toBe(false)
      await targetPage.close()
      expect(errors).toEqual([])
      await page.screenshot({ path: '/tmp/rpa-rich-input.png' })
    } catch (error) { const page = browser?.contexts()[0]?.pages()[0]; if (page) { console.log('UI:', (await page.locator('body').innerText()).slice(-4000)); await page.screenshot({ path: '/tmp/rpa-rich-input-failure.png' }) }; throw error } finally { await browser?.close(); await server.close() }
  }, 30000)
})

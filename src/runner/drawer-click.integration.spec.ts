import { existsSync } from 'node:fs'
import { chromium } from 'playwright'
import { describe, expect, it } from 'vitest'
import { createEdge, createNode } from '@graph/mutate.ts'
import { parseWorkflow } from '@graph/parse.ts'
import { runBrowser } from './browser-run.ts'
import { openPlaywrightSession } from './playwright-driver.ts'

const savedDrawerScroll = 'html > body:nth-of-type(1) > div.arco-drawer-wrapper:nth-of-type(4) > div.arco-drawer:nth-of-type(2) > div.arco-drawer-inner:nth-of-type(1) > div.arco-drawer-scroll:nth-of-type(1)'
const savedSubmitParent = `${savedDrawerScroll} > div.arco-drawer-footer:nth-of-type(3) > div.arco-space.arco-space-horizontal:nth-of-type(1) > div.arco-space-item:nth-of-type(2)`

describe.skipIf(process.env.RPA_BROWSER_INTEGRATION !== '1' || !existsSync(chromium.executablePath()))('drawer click browser regression', () => {
  const picked = 'text-exact:提交 · 父级:html > body:nth-of-type(1) > div.arco-drawer-wrapper:nth-of-type(6)'

  it('clicks the unique visible drawer button after portal indices change, ignoring hidden and background buttons', async () => {
    const session = await openPlaywrightSession({ headless: true })
    try {
      await session.driver.openPage(`data:text/html;charset=utf-8,${encodeURIComponent(`<button>提交</button><div class="arco-drawer-wrapper" style="display:none"><button>提交</button></div><div class="arco-drawer-wrapper"><button onclick="this.id='submitted'">提交</button></div>`)}`)
      await session.driver.click(picked, 1000)
      expect(await session.driver.elementState!('#submitted')).toMatchObject({ exists: true })
    } finally { await session.close() }
  })

  it('waits for the drawer button to appear asynchronously', async () => {
    const session = await openPlaywrightSession({ headless: true })
    try {
      await session.driver.openPage(`data:text/html;charset=utf-8,${encodeURIComponent(`<div class="arco-drawer-wrapper"></div><script>setTimeout(()=>{const b=document.createElement('button');b.textContent='提交';b.onclick=()=>b.id='submitted';document.querySelector('div').append(b)},200)</script>`)}`)
      await session.driver.click(picked, 1500)
      expect(await session.driver.elementState!('#submitted')).toMatchObject({ exists: true })
    } finally { await session.close() }
  })

  it('refuses ambiguous submit buttons without clicking either', async () => {
    const session = await openPlaywrightSession({ headless: true })
    try {
      await session.driver.openPage(`data:text/html;charset=utf-8,${encodeURIComponent(`<div class="arco-drawer-wrapper"><button onclick="this.id='submitted'">提交</button></div><div class="arco-drawer-wrapper"><button onclick="this.id='submitted'">提交</button></div>`)}`)
      await expect(session.driver.click(picked, 1000)).rejects.toThrow('匹配到 2 个元素')
      expect(await session.driver.elementState!('#submitted')).toMatchObject({ exists: false })
    } finally { await session.close() }
  })

  it('preserves an explicit inner form scope', async () => {
    const session = await openPlaywrightSession({ headless: true })
    try {
      await session.driver.openPage(`data:text/html;charset=utf-8,${encodeURIComponent(`<div class="arco-drawer-wrapper"><div id="wanted"><button onclick="this.id='submitted'">提交</button></div><button>提交</button></div>`)}`)
      await session.driver.click('text-exact:提交 · 父级:#wanted', 1000)
      expect(await session.driver.elementState!('#submitted')).toMatchObject({ exists: true })
    } finally { await session.close() }
  })

  it.each([
    ['arco-drawer-wrapper', 'arco-drawer-footer', 'arco-space-item'],
    ['arco-modal-wrapper', 'arco-modal-footer', 'arco-space-item'],
    ['ant-drawer', 'ant-drawer-footer', 'ant-space-item'],
  ])('replays a saved %s footer path after the portal and button order change', async (wrapper, footer, item) => {
    const session = await openPlaywrightSession({ headless: true })
    try {
      const parent = `html > body:nth-of-type(1) > div.${wrapper}:nth-of-type(4) > div.${footer}:nth-of-type(3) > div.${item}:nth-of-type(2)`
      const markup = `<meta charset="utf-8"><button id="background" onclick="this.dataset.clicked='yes'">提交</button>
        <div class="${wrapper}"><div class="${footer}"><div class="${item}"><button id="wanted" onclick="this.dataset.clicked='yes'">提交</button></div></div></div>`
      await session.driver.openPage(`data:text/html;charset=utf-8,${encodeURIComponent(markup)}`)
      const selector = `text-exact:提交 · 父级:${parent}`
      await session.driver.waitForCondition!(1_000, selector, 'visible')
      const actual: string[] = []
      await session.driver.click(selector, 1_000, locator => actual.push(locator))
      expect(actual.join(' ')).toContain(`.${wrapper} .${footer}`)
      expect(await session.driver.elementState!('#wanted[data-clicked=yes]')).toMatchObject({ exists: true })
      expect(await session.driver.elementState!('#background[data-clicked=yes]')).toMatchObject({ exists: false })
    } finally { await session.close() }
  })

  it.each(['readable', 'fingerprint'] as const)('resolves a legacy %s with the complete deep drawer path', async format => {
    const session = await openPlaywrightSession({ headless: true })
    try {
      const parentPath = savedSubmitParent
      const selector = format === 'readable' ? `text-exact:提交 · 父级:${parentPath}` : `text-exact:rpa-context:${encodeURIComponent(JSON.stringify({
        version: 1, parentPath, css: `${parentPath} > button`, role: 'button', tag: 'button', text: '提交', attributes: {},
      }))}`
      const markup = `<meta charset="utf-8"><button onclick="this.id='wrong'">提交</button>
        <div class="arco-drawer-wrapper"><div class="arco-drawer"><div class="arco-drawer-inner"><div class="arco-drawer-scroll">
          <div class="arco-drawer-footer"><div class="arco-space arco-space-horizontal"><div class="arco-space-item">
          <button id="submit" onclick="this.hidden=true"><span>提交</span></button></div></div></div>
        </div></div></div></div>`
      await session.driver.openPage(`data:text/html;charset=utf-8,${encodeURIComponent(markup)}`)
      await session.driver.waitFor!(1_000, selector, 'visible')
      await session.driver.click(selector, 1_000)
      await session.driver.waitForCondition!(1_000, selector, 'hidden')
      expect(await session.driver.elementState!('#submit')).toMatchObject({ exists: true, visible: false })
      expect(await session.driver.elementState!('#wrong')).toMatchObject({ exists: false })
    } finally { await session.close() }
  })

  it.each([false, true])('runs the four saved workflow steps after a drawer reorders (duplicate=%s)', async duplicate => {
    const markup = `<meta charset="utf-8">
      <button onclick="this.id='wrong-submit'">提交</button>
      <div id="drawer" class="arco-drawer-wrapper"><div class="arco-drawer"><div class="arco-drawer-inner"><div class="arco-drawer-scroll">
        <div class="arco-drawer-content"><textarea id="infoList_0_groups_0_otherRemark_input"></textarea>
          <button id="infoList_0_groups_0_customerComplaintType_input" onclick="setTimeout(() => document.getElementById('options').hidden = false, 80)">选择客诉类型</button>
          <div id="options" class="arco-tree-select-popup" hidden><div class="arco-tree">
            <button class="arco-tree-node arco-tree-node-is-leaf" onclick="choose()">发货后取消</button>
          </div></div>
        </div><div id="footer" class="arco-drawer-footer" hidden><div class="arco-space arco-space-horizontal"><div class="arco-space-item">
          <button onclick="window.submitCount = (window.submitCount || 0) + 1; this.dataset.clicks = String(window.submitCount)"><span>提交</span></button>
        </div></div></div>
      </div></div></div></div>
      <script>
        function choose() {
          document.getElementById('options').hidden = true
          const drawer = document.getElementById('drawer')
          drawer.dataset.selected = '发货后取消'
          document.body.prepend(document.createElement('div'), document.createElement('div'))
          setTimeout(() => {
            const footer = document.getElementById('footer')
            footer.hidden = false
            if (${duplicate}) {
              const second = document.createElement('div')
              second.className = 'arco-drawer-wrapper'
              second.innerHTML = '<div class="arco-drawer-footer"><button>提交</button></div>'
              second.querySelector('button').onclick = event => { event.currentTarget.id = 'wrong-submit' }
              document.body.append(second)
            }
          }, 240)
        }
      </script>`
    const start = createNode('start', { x: 0, y: 0 })
    const action = createNode('page-action', { x: 100, y: 0 })
    const end = createNode('end', { x: 200, y: 0 })
    const oldConfig = {
      type: 'page-action',
      steps: [
        { type: 'type', selector: '#infoList_0_groups_0_otherRemark_input', value: { kind: 'literal', value: '模拟客诉备注' } },
        { type: 'click', selector: '#infoList_0_groups_0_customerComplaintType_input' },
        { type: 'click', selector: `text-exact:发货后取消 · 父级:${savedDrawerScroll} > div.arco-drawer-content:nth-of-type(2) > div:nth-of-type(2) > span.arco-trigger.arco-trigger-position-bl.arco-tree-select-trigger:nth-of-type(1) > div.arco-tree-select-popup:nth-of-type(1) > div.arco-tree:nth-of-type(1) > div.arco-tree-node.arco-tree-node-is-leaf:nth-of-type(5)` },
        { type: 'click', selector: `text-exact:提交 · 父级:${savedSubmitParent}` },
      ],
    }
    const parsed = parseWorkflow(JSON.parse(JSON.stringify({
      workflowId: 'published-order-fixture', version: 104, name: '订单售后回归', entryNodeId: start.id,
      nodes: [
        { ...start, config: { type: 'start', url: `data:text/html;charset=utf-8,${encodeURIComponent(markup)}` } },
        { ...action, name: '发货后取消', config: oldConfig, execution: { timeoutMs: 2_000, maxAttempts: 1, onError: 'human-handoff' } },
        end,
      ],
      edges: [createEdge(start.id, 'default', action.id), createEdge(action.id, 'default', end.id)],
    })))
    if (!parsed.ok) throw new Error(parsed.error)
    const beforeRun = JSON.stringify(parsed.graph)
    const session = await openPlaywrightSession({ headless: true })
    try {
      const result = await runBrowser(parsed.graph, session.driver, { onUpdate() {}, wait: ms => new Promise(resolve => setTimeout(resolve, ms)) }, { executionId: 'regression-published' })
      const messages = result.logs.map(line => line.message).join('\n')
      expect(messages).toContain('执行流程「订单售后回归」v104')
      expect(messages).toContain('页面步骤 3/4 完成：click')
      expect(messages).toContain('实际定位：locator(\'.arco-drawer-wrapper .arco-drawer-footer\')')
      expect(await session.driver.elementState!('#drawer[data-selected="发货后取消"]')).toMatchObject({ exists: true })
      expect(await session.driver.elementState!('#wrong-submit')).toMatchObject({ exists: false })
      expect(await session.driver.elementState!('button[data-clicks="1"]')).toMatchObject({ exists: !duplicate })
      if (duplicate) {
        expect(result.status).toBe('failed')
        expect(result.nodes[action.id]).toBe('waiting-user')
        expect(messages).toContain('匹配到 2 个元素')
        expect(await session.driver.elementState!('button[data-clicks]')).toMatchObject({ exists: false })
      } else {
        expect(result.status, messages).toBe('succeeded')
        expect(messages).toContain('页面步骤 4/4 完成：click')
      }
      expect(JSON.stringify(parsed.graph)).toBe(beforeRun)
    } finally { await session.close() }
  }, 15_000)

  it('picks a named control in a stable dialog and replays its role and name after layout changes', async () => {
    const session = await openPlaywrightSession({ headless: true })
    const open = (html: string) => session.driver.openPage(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`)
    try {
      await open('<section role="dialog" aria-label="Update order"><footer><div><button aria-label="Apply update"><span>Apply</span></button></div></footer></section>')
      const pending = session.pickElement()
      await session.driver.waitFor(2_000, '#__rpa_picker_panel__', 'visible')
      await session.driver.click('footer button')
      await session.driver.click('#__rpa_picker_panel__ [data-action="confirm"]')
      const { selector } = await pending
      expect(decodeURIComponent(selector)).toContain('"semanticScope":')
      expect(decodeURIComponent(selector)).toContain('"accessibleName":"Apply update"')

      await open(`<section role="dialog" aria-label="Other order"><footer><button aria-label="Apply update" onclick="this.dataset.clicked='yes'">Apply</button></footer></section>
        <section role="dialog" aria-label="Update order"><footer><div><span>Apply update</span><div>
        <button id="wanted" aria-label="Apply update" onclick="this.dataset.clicked='yes'">Confirm</button></div></div></footer></section>`)
      await session.driver.waitForCondition!(1_000, selector, 'visible')
      await session.driver.click(selector, 1_000)
      expect(await session.driver.elementState!('#wanted[data-clicked=yes]')).toMatchObject({ exists: true })
      expect(await session.driver.elementState!('[aria-label="Other order"] [data-clicked=yes]')).toMatchObject({ exists: false })
    } finally { await session.close() }
  }, 12_000)

  it('refuses to guess when a recovered footer belongs to two visible portals', async () => {
    const session = await openPlaywrightSession({ headless: true })
    try {
      const markup = '<div class="arco-drawer-wrapper"><div class="arco-drawer-footer"><button onclick="this.dataset.clicked=1">Save</button></div></div>'.repeat(2)
      await session.driver.openPage(`data:text/html,${encodeURIComponent(markup)}`)
      const selector = 'text-exact:Save · 父级:html > body:nth-of-type(1) > div.arco-drawer-wrapper:nth-of-type(1) > div.arco-drawer-footer:nth-of-type(1)'
      await expect(session.driver.click(selector, 1_000)).rejects.toThrow('匹配到 2 个元素')
      expect(await session.driver.elementState!('[data-clicked]')).toMatchObject({ exists: false })
    } finally { await session.close() }
  })
})

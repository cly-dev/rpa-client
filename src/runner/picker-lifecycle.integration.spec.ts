import { existsSync } from 'node:fs'
import { chromium } from 'playwright'
import { describe, expect, it } from 'vitest'
import { BrowserOperationGate } from '../main/browser-operation.ts'
import { openPlaywrightSession } from './playwright-driver.ts'

const integrationEnabled = process.env.RPA_BROWSER_INTEGRATION === '1' && existsSync(chromium.executablePath())

function within<T>(promise: Promise<T>, ms = 1500): Promise<T> {
  let timer: ReturnType<typeof setTimeout>
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('拾取没有结束，浏览器占用未释放')), ms) }),
  ]).finally(() => clearTimeout(timer))
}

describe.skipIf(!integrationEnabled)('picker operation lifecycle', () => {
  it('uncovers page elements when collapsed and preserves the selection after expanding', async () => {
    const session = await openPlaywrightSession({ headless: true })
    const gate = new BrowserOperationGate()
    try {
      const html = '<button id="covered-target" style="position:fixed;right:24px;top:110px;width:180px;height:32px">原来被遮挡的元素</button>'
      await session.driver.openPage(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`)
      const selecting = session.pickElement().finally(gate.begin('准备并拾取元素'))
      await session.driver.waitFor(2000, '#__rpa_picker_panel__', 'visible')
      const toggle = '#__rpa_picker_panel__ [data-action="toggle"]'
      await session.driver.click(toggle)
      expect(await session.driver.extract(toggle)).toBe('展开拾取')
      expect(await session.driver.elementState!('#__rpa_picker_content__')).toMatchObject({ visible: false })
      expect(gate.isBusy()).toBe(true)
      await session.driver.click('#covered-target')
      await session.driver.click(toggle)
      expect(await session.driver.extract(toggle)).toBe('收起')
      expect(await session.driver.elementState!('#__rpa_picker_content__')).toMatchObject({ visible: true })
      expect(await session.driver.elementState!('#__rpa_picker_panel__ [data-action="confirm"]:enabled')).toMatchObject({ exists: true })
      await session.driver.click('#__rpa_picker_panel__ [data-action="confirm"]')
      expect(await within(selecting)).toMatchObject({ id: 'covered-target', text: '原来被遮挡的元素' })
      expect(gate.isBusy()).toBe(false)
    } finally { await session.close() }
  }, 15000)

  it('finishes an SVG selection and releases the browser for the next pick', async () => {
    const session = await openPlaywrightSession({ headless: true })
    const gate = new BrowserOperationGate()
    try {
      await session.driver.openPage(`data:text/html;charset=utf-8,${encodeURIComponent('<svg id="picture" width="100" height="100"><rect id="shape" width="100" height="100" fill="red"/></svg>')}`)
      const release = gate.begin('准备并拾取元素')
      const selecting = session.pickElement().finally(release)
      await session.driver.waitFor(2000, '#__rpa_picker_panel__', 'visible')
      await session.driver.click('#shape')
      await session.driver.click('#__rpa_picker_panel__ [data-action="confirm"]')
      expect((await within(selecting)).selector).toBeTruthy()
      expect(gate.isBusy()).toBe(false)
      const releaseNext = gate.begin('拾取元素')
      const next = session.pickElement().finally(releaseNext)
      await session.driver.waitFor(2000, '#__rpa_picker_panel__', 'visible')
      await session.driver.click('#__rpa_picker_panel__ [data-action="cancel"]')
      expect((await within(next)).selector).toBe('')
      expect(gate.isBusy()).toBe(false)
    } finally { await session.close() }
  }, 15000)

  it('rejects confirmation errors instead of leaving a hidden picker holding the gate', async () => {
    const session = await openPlaywrightSession({ headless: true })
    const gate = new BrowserOperationGate()
    const html = `<div id="target">选择我</div><script>
      document.addEventListener('click', event => {
        if (event.target.matches('[data-action="confirm"]')) {
          Object.defineProperty(document.getElementById('target'), 'innerText', {
            get() { throw new Error('测试：元素读取失败') }
          })
        }
      }, true)
    </script>`
    try {
      await session.driver.openPage(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`)
      const selecting = session.pickElement().finally(gate.begin('准备并拾取元素'))
      const outcome = selecting.then(value => ({ value, error: undefined }), error => ({ value: undefined, error: String(error) }))
      await session.driver.waitFor(2000, '#__rpa_picker_panel__', 'visible')
      await session.driver.click('#target')
      await session.driver.click('#__rpa_picker_panel__ [data-action="confirm"]')
      expect((await within(outcome)).error).toContain('元素读取失败')
      expect(gate.isBusy()).toBe(false)
      expect(await session.driver.elementState!('#__rpa_picker_panel__')).toMatchObject({ exists: false })
      const release = gate.begin('执行流程')
      release()
    } finally { await session.close() }
  }, 15000)

  it('releases the browser gate when the picker browser is closed', async () => {
    const session = await openPlaywrightSession({ headless: true })
    const gate = new BrowserOperationGate()
    try {
      await session.driver.openPage('data:text/html,<p>Close this picker</p>')
      const selecting = session.pickElement().finally(gate.begin('准备并拾取元素'))
      const outcome = selecting.then(() => '', error => String(error))
      await session.driver.waitFor(2000, '#__rpa_picker_panel__', 'visible')
      await session.close()
      expect(await within(outcome)).toMatch(/closed/i)
      expect(gate.isBusy()).toBe(false)
      const release = gate.begin('执行流程')
      release()
    } finally { await session.close() }
  }, 15000)
})

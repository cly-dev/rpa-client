import { existsSync } from 'node:fs'
import { chromium } from 'playwright'
import { describe, expect, it } from 'vitest'
import { openPlaywrightSession } from './playwright-driver.ts'

const enabled = process.env.RPA_BROWSER_INTEGRATION === '1' && existsSync(chromium.executablePath())
const icon = (hash: string) => `<svg aria-hidden="true" focusable="false" class="DetailForm__iconSync--${hash} arco-icon arco-icon-sync" width="28" height="28" viewBox="0 0 28 28" onclick="this.setAttribute('data-clicked','yes')"><path style="pointer-events:none" fill="black" d="M0 0H28V28H0Z"/></svg>`
const form = (number: string, options = '') => `<div id="returnItemForm_RT${number}" ${options}><div class="DetailForm__formWrapper--hash"><div data-field="tracking-number">${icon('hash')}</div><div data-field="refund-amount">${icon('hash')}</div></div></div>`
const modal = (body: string) => `<div role="dialog" aria-modal="true" style="position:fixed;inset:0;z-index:1000;background:white">${body}</div>`
const otherForm = '<form id="other-business-form">' + icon('hash') + '</form>'

async function pick() {
  const session = await openPlaywrightSession({ headless: true })
  try {
    await session.driver.openPage(`data:text/html;charset=utf-8,${encodeURIComponent(form('10000397917'))}`)
    const selecting = session.pickElement()
    await session.driver.waitFor(2000, '#__rpa_picker_panel__', 'visible')
    await session.driver.click('[data-field="tracking-number"] svg')
    await session.driver.click('#__rpa_picker_panel__ [data-action="confirm"]')
    const picked = await selecting
    expect(picked.selector).not.toContain('10000397917')
    expect(picked.selector).toContain('[id^="returnItemForm_RT"]')
    expect(picked.selector).toContain('[data-field="tracking-number"]')
    return { session, selector: picked.selector }
  } catch (error) { await session.close(); throw error }
}

describe.skipIf(!enabled)('current return form SVG replay', () => {
  it('replays on a different order, ignoring hidden old orders and unrelated forms', async () => {
    const { session, selector } = await pick()
    try {
      const html = form('10000397917', 'style="display:none"') + otherForm + form('10000398117')
      await session.driver.openPage(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`)
      await session.driver.click(selector, 1000)
      expect(await session.driver.elementState!('#returnItemForm_RT10000398117 [data-field="tracking-number"] svg[data-clicked="yes"]')).toMatchObject({ exists: true })
      expect(await session.driver.elementState!('#returnItemForm_RT10000398117 [data-field="refund-amount"] svg[data-clicked="yes"]')).toMatchObject({ exists: false })
      expect(await session.driver.elementState!('#other-business-form svg[data-clicked="yes"]')).toMatchObject({ exists: false })
      // Fixed-ID SVG selectors from the preceding client version also replay
      // against the current form, rather than requiring a manual ID edit.
      await session.driver.click('#returnItemForm_RT10000397917 div[data-field="tracking-number"] svg[class*="DetailForm__iconSync--"]', 1000)
    } finally { await session.close() }
  }, 15000)

  it('uses the front dialog and never a still-visible background order', async () => {
    const { session, selector } = await pick()
    try {
      const html = form('10000397917') + otherForm + modal(form('10000398117'))
      await session.driver.openPage(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`)
      await session.driver.click(selector, 1000)
      expect(await session.driver.elementState!('#returnItemForm_RT10000398117 svg[data-clicked="yes"]')).toMatchObject({ exists: true })
      expect(await session.driver.elementState!('#returnItemForm_RT10000397917 svg[data-clicked="yes"]')).toMatchObject({ exists: false })
    } finally { await session.close() }
  }, 15000)

  it('keeps a relative field path when the page supplies no distinguishing field attributes', async () => {
    const session = await openPlaywrightSession({ headless: true })
    try {
      const withoutFieldAttributes = (number: string) => form(number).replaceAll(/ data-field="[^"]+"/g, '')
      await session.driver.openPage(`data:text/html;charset=utf-8,${encodeURIComponent(withoutFieldAttributes('10000397917'))}`)
      const selecting = session.pickElement()
      await session.driver.waitFor(2000, '#__rpa_picker_panel__', 'visible')
      await session.driver.click(':nth-match(svg, 2)')
      await session.driver.click('#__rpa_picker_panel__ [data-action="confirm"]')
      const picked = await selecting
      expect(picked.selector).not.toContain('10000397917')
      await session.driver.openPage(`data:text/html;charset=utf-8,${encodeURIComponent(withoutFieldAttributes('10000398117'))}`)
      await session.driver.click(picked.selector, 1000)
      expect(await session.driver.elementState!('#returnItemForm_RT10000398117 .DetailForm__formWrapper--hash > div:nth-of-type(2) svg[data-clicked="yes"]')).toMatchObject({ exists: true })
      expect(await session.driver.elementState!('#returnItemForm_RT10000398117 .DetailForm__formWrapper--hash > div:nth-of-type(1) svg[data-clicked="yes"]')).toMatchObject({ exists: false })
    } finally { await session.close() }
  }, 15000)

  it('uses the selected tab when another order remains visible in the DOM', async () => {
    const { session, selector } = await pick()
    try {
      const html = '<button aria-selected="true" aria-controls="current-panel">Current</button><div id="old-panel">' + form('10000397917') + '</div><div id="current-panel" role="tabpanel">' + form('10000398117') + '</div>'
      await session.driver.openPage(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`)
      await session.driver.click(selector, 1000)
      expect(await session.driver.elementState!('#returnItemForm_RT10000398117 svg[data-clicked="yes"]')).toMatchObject({ exists: true })
      expect(await session.driver.elementState!('#returnItemForm_RT10000397917 svg[data-clicked="yes"]')).toMatchObject({ exists: false })
    } finally { await session.close() }
  }, 15000)

  it('does not fall back to a background icon while the current form is still rendering', async () => {
    const { session, selector } = await pick()
    try {
      const html = form('10000397917') + modal('<div id="loading"></div>') + `<script>setTimeout(()=>document.getElementById('loading').innerHTML=${JSON.stringify(form('10000398117'))},200)</script>`
      await session.driver.openPage(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`)
      await session.driver.click(selector, 1500)
      expect(await session.driver.elementState!('#returnItemForm_RT10000398117 svg[data-clicked="yes"]')).toMatchObject({ exists: true })
      expect(await session.driver.elementState!('#returnItemForm_RT10000397917 svg[data-clicked="yes"]')).toMatchObject({ exists: false })
    } finally { await session.close() }
  }, 15000)

  it('waits through a modal opening animation instead of resolving the background form', async () => {
    const { session, selector } = await pick()
    try {
      const opening = modal(form('10000398117')).replace('role="dialog"', 'role="dialog" aria-hidden="true"')
      const html = form('10000397917') + opening + '<script>setTimeout(()=>document.querySelector("[role=dialog]").removeAttribute("aria-hidden"),200)</script>'
      await session.driver.openPage(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`)
      await session.driver.click(selector, 1500)
      expect(await session.driver.elementState!('#returnItemForm_RT10000398117 svg[data-clicked="yes"]')).toMatchObject({ exists: true })
      expect(await session.driver.elementState!('#returnItemForm_RT10000397917 svg[data-clicked="yes"]')).toMatchObject({ exists: false })
    } finally { await session.close() }
  }, 15000)

  it('fails clearly when two orders are equally active instead of choosing the first', async () => {
    const { session, selector } = await pick()
    try {
      await session.driver.openPage(`data:text/html;charset=utf-8,${encodeURIComponent(form('10000397917') + form('10000398117'))}`)
      await expect(session.driver.click(selector, 500)).rejects.toThrow('2 个可操作的退货单表单')
      expect(await session.driver.elementState!('svg[data-clicked="yes"]')).toMatchObject({ exists: false })
    } finally { await session.close() }
  }, 15000)

  it('waits only on the current order and never uses a background field when the current one is absent', async () => {
    const { session, selector } = await pick()
    try {
      const current = form('10000398117').replace(icon('hash'), '')
      await session.driver.openPage(`data:text/html;charset=utf-8,${encodeURIComponent(form('10000397917') + modal(current))}`)
      await expect(session.driver.click(selector, 300)).rejects.toThrow('当前退货单内')
      await session.driver.waitForCondition!(300, selector, 'hidden')
      await expect(session.driver.waitForCondition!(300, selector, 'visible')).rejects.toThrow('当前退货单内')
      expect(await session.driver.elementState!('#returnItemForm_RT10000397917 svg[data-clicked="yes"]')).toMatchObject({ exists: false })
    } finally { await session.close() }
  }, 15000)
})

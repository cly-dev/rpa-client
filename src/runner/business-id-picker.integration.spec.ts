import { existsSync } from 'node:fs'
import { chromium } from 'playwright'
import { describe, expect, it } from 'vitest'
import { displayPickedSelector } from '../renderer/studio/selector-display.ts'
import { openPlaywrightSession } from './playwright-driver.ts'

const enabled = process.env.RPA_BROWSER_INTEGRATION === '1' && existsSync(chromium.executablePath())
const prefix = '[id^="returnItemForm_RT"]'
function form(number: string, options = '', target = true): string {
  const view = (column: number) => `<button type="button" id="view_RT${number}_${column}" data-id="RT${number}" data-testid="view-RT${number}-${column}" class="view view-RT${number}" onclick="this.dataset.clicked='yes'">查看</button>`
  return `<section id="returnItemForm_RT${number}" ${options}><div></div><div><div></div><div></div><div><form class="arco-form arco-form-horizontal arco-form-size-default"><div class="arco-row arco-row-align-start arco-row-justify-start">${Array.from({ length: 11 }, (_, index) => `<div class="arco-col arco-col-12">${index === 0 || index === 10 && target ? view(index + 1) : ''}</div>`).join('')}</div></form></div></div></section>`
}
const order = '1010311781'
const nextOrder = '1010311882'
async function pick() {
  const session = await openPlaywrightSession({ headless: true })
  try {
    await session.driver.openPage(`data:text/html;charset=utf-8,${encodeURIComponent(form(order))}`)
    const selecting = session.pickElement()
    await session.driver.waitFor(2000, '#__rpa_picker_panel__', 'visible')
    await session.driver.click(`${prefix} .arco-col:nth-of-type(11) button`)
    await session.driver.click('#__rpa_picker_panel__ [data-action="confirm"]')
    const picked = await selecting
    expect(decodeURIComponent(picked.selector)).not.toContain(order)
    const readable = displayPickedSelector(picked.selector)
    expect(readable).toContain(`text-exact:查看 · 父级:${prefix} > div:nth-of-type(2) > div:nth-of-type(3)`)
    expect(readable).toContain('div.arco-col.arco-col-12:nth-of-type(11)')
    return { session, selector: picked.selector, readable }
  } catch (error) { await session.close(); throw error }
}

describe.skipIf(!enabled)('business IDs in picked element locators', () => {
  it('picks without document IDs and replays text on the current order using the complete field path', async () => {
    const { session, selector, readable } = await pick()
    try {
      const html = form(order, 'style="display:none"') + form('1010311993') + form(nextOrder, 'data-active="true"') + '<form><button>查看</button></form>'
      await session.driver.openPage(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`)
      for (const locator of [selector, readable]) {
        await session.driver.waitForCondition!(500, locator, 'visible')
        await session.driver.waitFor(500, locator, 'visible')
        await session.driver.click(locator, 500)
      }
      expect(await session.driver.elementState!(`#returnItemForm_RT${nextOrder} .arco-col:nth-of-type(11) [data-clicked="yes"]`)).toMatchObject({ exists: true })
      expect(await session.driver.elementState!(`#returnItemForm_RT${nextOrder} .arco-col:nth-of-type(1) [data-clicked="yes"]`)).toMatchObject({ exists: false })
      expect(await session.driver.elementState!('#returnItemForm_RT1010311993 [data-clicked="yes"]')).toMatchObject({ exists: false })
    } finally { await session.close() }
  }, 15000)

  it('does not accept another field or background order when the current field is missing', async () => {
    const { session, selector, readable } = await pick()
    try {
      await session.driver.openPage(`data:text/html;charset=utf-8,${encodeURIComponent(form(order) + form(nextOrder, 'data-active="true"', false))}`)
      for (const locator of [selector, readable]) {
        await session.driver.waitForCondition!(200, locator, 'hidden')
        await expect(session.driver.waitForCondition!(200, locator, 'visible')).rejects.toThrow('未匹配其他表单')
        await expect(session.driver.click(locator, 200)).rejects.toThrow('未匹配其他表单')
      }
    } finally { await session.close() }
  }, 15000)

  it('rejects ambiguous current orders rather than choosing the first matching field', async () => {
    const { session, selector, readable } = await pick()
    try {
      await session.driver.openPage(`data:text/html;charset=utf-8,${encodeURIComponent(form(order) + form(nextOrder))}`)
      for (const locator of [selector, readable]) {
        await expect(session.driver.click(locator, 300)).rejects.toThrow('当前退货单定位存在歧义')
        await expect(session.driver.waitForCondition!(300, locator, 'visible')).rejects.toThrow('当前退货单定位存在歧义')
      }
    } finally { await session.close() }
  }, 15000)

  it('waits for the picked field to disappear while the background view button stays visible', async () => {
    const { session, selector, readable } = await pick()
    try {
      const current = form(nextOrder, 'data-active="true"').replaceAll("this.dataset.clicked='yes'", "this.style.display='none'")
      await session.driver.openPage(`data:text/html;charset=utf-8,${encodeURIComponent(form(order) + current)}`)
      await session.driver.waitForCondition!(500, selector, 'visible')
      await session.driver.click(selector, 1000)
      for (const locator of [selector, readable]) {
        await session.driver.waitForCondition!(500, locator, 'hidden')
        await session.driver.waitFor(500, locator, 'hidden')
      }
      expect(await session.driver.elementState!(`#returnItemForm_RT${order} .arco-col:nth-of-type(11) button`)).toMatchObject({ visible: true })
    } finally { await session.close() }
  }, 15000)

  it('omits order codes from element and ancestor attributes outside a return form', async () => {
    const session = await openPlaywrightSession({ headless: true })
    try {
      const html = (number: string) => `<section id="orderForm_SO${number}" data-id="SO${number}"><button id="view_SO${number}" data-id="SO${number}" data-key="SO${number}" class="view SO${number}" onclick="this.dataset.clicked='yes'">查看</button></section>`
      await session.driver.openPage(`data:text/html;charset=utf-8,${encodeURIComponent(html(order))}`)
      const selecting = session.pickElement()
      await session.driver.waitFor(2000, '#__rpa_picker_panel__', 'visible')
      await session.driver.click('button.view')
      await session.driver.click('#__rpa_picker_panel__ [data-action="confirm"]')
      const picked = await selecting
      expect(decodeURIComponent(picked.selector)).not.toContain(order)
      await session.driver.openPage(`data:text/html;charset=utf-8,${encodeURIComponent(html(nextOrder))}`)
      await session.driver.click(picked.selector, 500)
      expect(await session.driver.elementState!('button[data-clicked="yes"]')).toMatchObject({ exists: true })
    } finally { await session.close() }
  }, 15000)
})

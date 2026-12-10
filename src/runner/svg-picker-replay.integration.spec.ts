import { existsSync } from 'node:fs'
import { chromium } from 'playwright'
import { describe, expect, it } from 'vitest'
import { openPlaywrightSession } from './playwright-driver.ts'

const enabled = process.env.RPA_BROWSER_INTEGRATION === '1' && existsSync(chromium.executablePath())
const moduleClass = 'src-afterSales-pages-afterSalesOrder-detail-partials-subOrder-returnOrder-partials-returnOrderDetail-detailForm-DetailForm__iconSync--'
function form(id: string, hash: string): string {
  return `<section id="${id}"><div class="field" data-field="tracking-number"><svg fill="none" stroke="currentColor" stroke-width="4" viewBox="0 0 48 48" aria-hidden="true" focusable="false" class="${moduleClass}${hash} arco-icon arco-icon-sync" width="32" height="32" onclick="this.setAttribute('data-clicked','yes')"><path style="pointer-events:none" d="M8 8H40V40H8Z"/></svg></div></section>`
}
const html = (count: number, hash = 'kmv5WcC', target = true) => '<meta charset="utf-8">' + (target ? form('target-form', hash) : '') + Array.from({ length: count - Number(target) }, (_, i) => form(`other-form-${i}`, hash)).join('')

describe.skipIf(!enabled)('SVG picker replay across repeated forms', () => {
  it('keeps the selected form when thirteen identical refresh icons appear and the CSS Modules hash changes', async () => {
    const session = await openPlaywrightSession({ headless: true })
    try {
      await session.driver.openPage(`data:text/html;charset=utf-8,${encodeURIComponent(html(1))}`)
      const selecting = session.pickElement()
      await session.driver.waitFor(2000, '#__rpa_picker_panel__', 'visible')
      await session.driver.click('#target-form svg')
      await session.driver.click('#__rpa_picker_panel__ [data-action="confirm"]')
      const picked = await selecting
      // Recreate the actual reported failure: the initial unique SVG becomes
      // one of fourteen indistinguishable icons during the next prefix replay.
      await session.driver.openPage(`data:text/html;charset=utf-8,${encodeURIComponent(html(14, 'newHash9'))}`)
      await session.driver.click(picked.selector, 1000)
      expect(await session.driver.elementState!('#target-form svg[data-clicked="yes"]')).toMatchObject({ exists: true })
      expect(await session.driver.elementState!('[id^="other-form-"] svg[data-clicked="yes"]')).toMatchObject({ exists: false })
      expect(picked.selector).toContain('#target-form')
      expect(picked.selector).toContain('DetailForm__iconSync--')
      expect(picked.selector).not.toContain('kmv5WcC')
      expect(picked.selector).toBe('#target-form div[data-field="tracking-number"] svg[class*="DetailForm__iconSync--"]')
      expect(picked.selector).not.toContain('nth-of-type')
      await session.driver.openPage(`data:text/html;charset=utf-8,${encodeURIComponent(html(14, 'anotherHash', false))}`)
      await expect(session.driver.click(picked.selector, 300)).rejects.toThrow()
      expect(await session.driver.elementState!('svg[data-clicked="yes"]')).toMatchObject({ exists: false })
    } finally { await session.close() }
  }, 15000)
})

import { existsSync } from 'node:fs'
import { chromium } from 'playwright'
import { describe, expect, it } from 'vitest'
import { createDefaultTemplate, createEdge, createNode } from '@graph/index.ts'
import { runBrowser } from './browser-run.ts'
import { openPlaywrightSession } from './playwright-driver.ts'

const enabled = process.env.RPA_BROWSER_INTEGRATION === '1' && existsSync(chromium.executablePath())
type Session = Awaited<ReturnType<typeof openPlaywrightSession>>
const form = (number: string, amount: string, attrs = '') => `<section id="returnItemForm_RT${number}" style="min-height:24px" ${attrs}><div class="amount"><span>${amount}</span></div></section>`
const url = (html: string) => `data:text/html;charset=utf-8,${encodeURIComponent(html)}`

async function pick(session: Session, mode: 'container' | 'element' | 'text', target = '.amount span', action?: 'parent' | 'parent-child') {
  const selecting = session.pickElement(undefined, mode)
  await session.driver.waitFor(2000, '#__rpa_picker_panel__', 'visible')
  await session.driver.click(target)
  if (action) await session.driver.click('#__rpa_picker_panel__ [data-action="parent"]')
  if (action === 'parent-child') await session.driver.click('#__rpa_picker_panel__ [data-action="child"]')
  await session.driver.click('#__rpa_picker_panel__ [data-action="confirm"]')
  return selecting
}

async function extractNode(session: Session, selector: string) {
  const base = createDefaultTemplate(), start = base.nodes[0], end = base.nodes.at(-1)!
  const extract = createNode('extract', { x: 250, y: 0 })
  return runBrowser({ ...base, nodes: [{ ...start, config: { type: 'start', url: '' } }, { ...extract, config: { type: 'extract', locatorMode: 'container', selector, outputName: 'amount', mode: 'text' } }, end], edges: [createEdge(start.id, 'default', extract.id), createEdge(extract.id, 'default', end.id)] }, session.driver, { onUpdate() {}, wait: async () => {} }, { allowExistingPage: true })
}

describe.skipIf(!enabled)('container picker and replay', () => {
  it('extracts changing and empty content across orders, without binding the picked amount or order number', async () => {
    const session = await openPlaywrightSession({ headless: true })
    try {
      await session.driver.openPage(url(form('1010311781', '25.31USD')))
      const picked = await pick(session, 'container')
      expect(picked.selector).toMatch(/^container:/)
      expect(picked.selector).not.toContain('25.31USD')
      expect(picked.selector).not.toContain('1010311781')
      expect(picked.tagName).toBe('span')
      for (const amount of ['30.00USD', '']) {
        await session.driver.openPage(url(form('1010311781', '25.31USD') + form('1010311882', amount, 'data-active="true"')))
        const result = await extractNode(session, picked.selector)
        expect(result.status, JSON.stringify(result.logs)).toBe('succeeded')
        expect(result.variables?.amount).toBe(amount)
      }
    } finally { await session.close() }
  }, 15000)

  it('waits on container visibility rather than matching content, while ignoring background orders', async () => {
    const session = await openPlaywrightSession({ headless: true })
    try {
      await session.driver.openPage(url(form('1010311781', '25.31USD')))
      const { selector } = await pick(session, 'container')
      const current = form('1010311882', '30.00USD', 'data-active="true"')
      await session.driver.openPage(url(form('1010311781', '25.31USD') + current + '<button type="button" onclick="document.querySelector(\'[data-active=true] .amount span\').remove()">Remove</button>'))
      await session.driver.waitForCondition!(500, selector, 'visible')
      await session.driver.click('button', 1000)
      await session.driver.waitForCondition!(500, selector, 'hidden')
      await expect(session.driver.waitForCondition!(150, selector, 'visible')).rejects.toThrow('未匹配其他表单')
    } finally { await session.close() }
  }, 15000)

  it('selects the actual clicked element, with explicit parent and child navigation', async () => {
    const session = await openPlaywrightSession({ headless: true })
    try {
      const html = '<div class="amount"><a href="#"><span>25.31USD</span></a></div>'
      await session.driver.openPage(url(html))
      const parent = await pick(session, 'container', '.amount span', 'parent')
      expect(parent.tagName).toBe('a')
      await session.driver.openPage(url(html))
      const child = await pick(session, 'container', '.amount span', 'parent-child')
      expect(child.tagName).toBe('span')
    } finally { await session.close() }
  }, 15000)

  it('continues to require the original content when exact text is selected', async () => {
    const session = await openPlaywrightSession({ headless: true })
    try {
      await session.driver.openPage(url('<div class="amount"><span id="price">25.31USD</span></div>'))
      const picked = await pick(session, 'text')
      expect(picked.selector).toMatch(/^text-exact:/)
      await session.driver.openPage(url('<div class="amount"><span id="price">30.00USD</span></div>'))
      await expect(session.driver.waitForCondition!(150, picked.selector, 'visible')).rejects.toThrow()
    } finally { await session.close() }
  }, 15000)

  it('rejects ambiguous containers and missing paths rather than falling back to page text', async () => {
    const session = await openPlaywrightSession({ headless: true })
    try {
      await session.driver.openPage(url('<div class="amount">25.31USD</div><div class="amount">25.31USD</div>'))
      await expect(session.driver.extract('container:.amount')).rejects.toThrow('容器定位存在歧义')
      for (const state of ['visible', 'hidden'] as const) await expect(session.driver.waitForCondition!(150, 'container:.amount', state)).rejects.toThrow('容器定位存在歧义')
      await expect(session.driver.waitForCondition!(150, 'container:#missing .amount', 'visible')).rejects.toThrow('未扩大范围')
      await session.driver.waitForCondition!(150, 'container:#missing .amount', 'hidden')
    } finally { await session.close() }
  }, 15000)
})

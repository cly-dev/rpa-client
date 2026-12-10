import { existsSync } from 'node:fs'
import { chromium } from 'playwright'
import { describe, expect, it } from 'vitest'
import { createDefaultTemplate, createEdge, createNode } from '@graph/index.ts'
import { runBrowser } from './browser-run.ts'
import { openPlaywrightSession } from './playwright-driver.ts'

const enabled = process.env.RPA_BROWSER_INTEGRATION === '1' && existsSync(chromium.executablePath())
const parentPath = '#returnItemForm_RT10000398117 > div:nth-of-type(2) > div:nth-of-type(3) > form.arco-form > div.arco-row > div.arco-col.arco-col-12:nth-of-type(11)'
const fingerprint = (parent = parentPath) => `text-exact:rpa-context:${encodeURIComponent(JSON.stringify({
  version: 1, tag: 'span', text: '查看', parentPath: parent,
  // This obsolete target path cannot distinguish any current element. The
  // exact parent must win without falling back to identical columns elsewhere.
  css: `${parent} > span:nth-of-type(2)`, role: '', attributes: {}, classes: ['view'], nearbyText: [],
}))}`
const readable = (parent = parentPath) => `text-exact:查看 · 父级:${parent}`
function forms(target = '<span class="view" id="wanted">查看</span>'): string {
  const form = (id: string, content: string) => `<section id="${id}"><div></div><div><div></div><div></div><div><form class="arco-form"><div class="arco-row">${'<div class="arco-col arco-col-12"></div>'.repeat(10)}<div class="arco-col arco-col-12">${content}</div></div></form></div></div></section>`
  return '<meta charset="utf-8">' + form('returnItemForm_RT10000398117', target) + Array.from({ length: 4 }, (_, index) => form(`other-${index}`, '<span class="view">查看</span>')).join('')
}
async function runWait(session: Awaited<ReturnType<typeof openPlaywrightSession>>, selector: string, mode: 'visible' | 'hidden') {
  const base = createDefaultTemplate()
  const start = { ...createNode('start', { x: 0, y: 0 }), config: { type: 'start' as const, url: '' } }
  const wait = createNode('wait', { x: 100, y: 0 })
  const end = createNode('end', { x: 200, y: 0 })
  const graph = { ...base, entryNodeId: start.id, nodes: [start, { ...wait, config: { type: 'wait' as const, mode, ms: 500, selector } }, end], edges: [createEdge(start.id, 'default', wait.id), createEdge(wait.id, 'default', end.id)] }
  return runBrowser(graph, session.driver, { onUpdate() {}, wait: async () => {} }, { allowExistingPage: true })
}

describe.skipIf(!enabled)('standalone wait node strict parent replay', () => {
  it('uses the unique complete parent despite five same-text columns and leaves page replay unchanged', async () => {
    const session = await openPlaywrightSession({ headless: true })
    try {
      await session.driver.openPage(`data:text/html;charset=utf-8,${encodeURIComponent(forms())}`)
      const selector = fingerprint()
      const result = await runWait(session, selector, 'visible')
      expect(result.status, JSON.stringify(result.logs)).toBe('succeeded')
      await expect(session.driver.waitFor(500, selector)).rejects.toThrow('仍匹配到 5 个可见元素')
      await expect(session.driver.click(selector, 500)).rejects.toThrow('仍匹配到 5 个可见元素')
    } finally { await session.close() }
  })

  it.each([fingerprint, readable])('does not expand a missing parent to another form (%#)', async makeSelector => {
    const session = await openPlaywrightSession({ headless: true })
    try {
      await session.driver.openPage(`data:text/html;charset=utf-8,${encodeURIComponent(forms())}`)
      const selector = makeSelector('#missing-form > div.arco-col.arco-col-12:nth-of-type(11)')
      const appeared = await runWait(session, selector, 'visible')
      expect(appeared.status).toBe('failed')
      expect(appeared.logs.at(-1)?.message).toContain('未扩大范围')
      expect((await runWait(session, selector, 'hidden')).status).toBe('succeeded')
    } finally { await session.close() }
  })

  it.each([fingerprint, readable])('reports ambiguity only inside the complete parent (%#)', async makeSelector => {
    const session = await openPlaywrightSession({ headless: true })
    try {
      await session.driver.openPage(`data:text/html;charset=utf-8,${encodeURIComponent(forms('<span class="view">查看</span><span class="view">查看</span>'))}`)
      // Use a broad old element CSS so it cannot choose one of the two local hits.
      const selector = makeSelector === fingerprint
        ? `text-exact:rpa-context:${encodeURIComponent(JSON.stringify({ version: 1, tag: 'span', text: '查看', parentPath, css: '.view', attributes: {}, classes: ['view'], role: '', nearbyText: [] }))}`
        : makeSelector()
      for (const mode of ['visible', 'hidden'] as const) {
        const result = await runWait(session, selector, mode)
        expect(result.status).toBe('failed')
        expect(result.logs.at(-1)?.message).toContain('2 个可见元素')
        expect(result.logs.at(-1)?.message).not.toContain('6 个可见元素')
      }
    } finally { await session.close() }
  })

  it.each([fingerprint, readable])('waits for disappearance inside the parent while other forms stay visible (%#)', async makeSelector => {
    const session = await openPlaywrightSession({ headless: true })
    try {
      const html = forms() + '<script>setTimeout(()=>document.getElementById("wanted").style.display="none",250)</script>'
      await session.driver.openPage(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`)
      const result = await runWait(session, makeSelector(), 'hidden')
      expect(result.status, JSON.stringify(result.logs)).toBe('succeeded')
      expect(await session.driver.elementState!('#wanted')).toMatchObject({ exists: true, visible: false })
    } finally { await session.close() }
  })

  it('waits for the actual target to appear rather than accepting another form', async () => {
    const session = await openPlaywrightSession({ headless: true })
    try {
      const html = forms('') + `<script>setTimeout(()=>{const element=document.createElement('span');element.id='wanted';element.className='view';element.textContent='查看';document.querySelector(${JSON.stringify(parentPath)}).append(element)},200)</script>`
      await session.driver.openPage(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`)
      const result = await runWait(session, fingerprint(), 'visible')
      expect(result.status, JSON.stringify(result.logs)).toBe('succeeded')
      expect(await session.driver.elementState!('#wanted')).toMatchObject({ exists: true, visible: true })
    } finally { await session.close() }
  })

  it('includes a picked scope element itself without counting its neighbours', async () => {
    const session = await openPlaywrightSession({ headless: true })
    try {
      await session.driver.openPage('data:text/html,<span id="scope">View</span><span>View</span>')
      const selector = `rpa-fingerprint:${encodeURIComponent(JSON.stringify({ version: 1, tag: 'span', text: 'View', parentPath: '#scope', css: '.obsolete', role: '', attributes: {}, classes: [], nearbyText: [] }))}`
      expect((await runWait(session, selector, 'visible')).status).toBe('succeeded')
    } finally { await session.close() }
  })
})

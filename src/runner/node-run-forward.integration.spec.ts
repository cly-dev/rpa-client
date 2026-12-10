import { existsSync } from 'node:fs'
import { chromium } from 'playwright'
import { expect, it, vi } from 'vitest'
import { createEdge, createNode } from '@graph/index.ts'
import type { WorkflowGraph, WorkflowNode } from '@graph/types.ts'
import { forwardNodeRunGraph } from '../renderer/studio/node-run-graph.ts'
import { runBrowser } from './browser-run.ts'
import { openPlaywrightSession } from './playwright-driver.ts'

it.skipIf(process.env.RPA_BROWSER_INTEGRATION !== '1' || !existsSync(chromium.executablePath()))('runs successors in the existing browser without reopening or executing predecessor steps', async () => {
  const session = await openPlaywrightSession({ headless: true })
  try {
    const html = '<div id="session-marker">same-window</div><div id="price">25.31USD</div><button id="next" onclick="document.getElementById(\'price\').textContent=\'30.00USD\'">Next</button>'
    const pageUrl = `data:text/html;charset=utf-8,${encodeURIComponent(html)}`
    await session.driver.openPage(pageUrl)
    const openPage = vi.spyOn(session.driver, 'openPage')
    const start = createNode('start', { x: 0, y: 0 })
    const before = createNode('click', { x: 200, y: 0 })
    const action: WorkflowNode = { ...createNode('page-action', { x: 400, y: 0 }), config: { type: 'page-action', steps: [{ type: 'click', selector: '#next' }] } }
    const extract: WorkflowNode = { ...createNode('extract', { x: 600, y: 0 }), config: { type: 'extract', selector: 'container:#price', mode: 'text', outputName: 'price' } }
    const end = createNode('end', { x: 800, y: 0 })
    const nodes = [start, before, action, extract, end]
    const graph: WorkflowGraph = { workflowId: 'current-page', name: 'Current page', version: 1, entryNodeId: start.id, nodes, edges: nodes.slice(1).map((target, index) => createEdge(nodes[index]!.id, 'default', target.id)) }
    const result = await runBrowser(forwardNodeRunGraph(graph, action.id), session.driver, { onUpdate() {}, wait: async () => {} }, { allowExistingPage: true })
    expect(result.status, JSON.stringify(result.logs)).toBe('succeeded')
    expect(result.variables?.price).toBe('30.00USD')
    expect(result.nodes[end.id]).toBe('succeeded')
    expect(openPage).not.toHaveBeenCalled()
    expect(session.driver.currentUrl?.()).toBe(pageUrl)
    expect(await session.driver.extract('#session-marker')).toBe('same-window')
  } finally { await session.close() }
}, 15000)

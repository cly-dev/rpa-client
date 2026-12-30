import { describe, expect, it, vi } from 'vitest'
import { createDefaultTemplate, createEdge, createNode } from '@graph/index.ts'
import { timeoutScreenshotInLog } from '../shared/timeout-screenshot.ts'
import type { BrowserDriver } from './browser-run.ts'
import { runBrowser } from './browser-run.ts'

function driver(waitFor: BrowserDriver['waitFor']): BrowserDriver {
  return {
    openPage: vi.fn(async () => undefined),
    click: vi.fn(async () => undefined),
    type: vi.fn(async () => undefined),
    extract: vi.fn(async () => ''),
    waitFor,
    currentUrl: () => 'https://example.com/current',
  }
}

function waitGraph(mode: 'visible' | 'hidden') {
  const base = createDefaultTemplate()
  const start = base.nodes.find(node => node.type === 'start')!
  const end = base.nodes.find(node => node.type === 'end')!
  const wait = createNode('wait', { x: 250, y: 0 })
  return {
    ...base,
    nodes: [start, { ...wait, config: { type: 'wait' as const, mode, ms: 12_000, selector: '#ready' } }, end],
    edges: [createEdge(start.id, 'default', wait.id), createEdge(wait.id, 'default', end.id)],
  }
}

describe('wait condition node', () => {
  it.each(['visible', 'hidden'] as const)('uses standalone strict replay for %s without changing page waits', async mode => {
    const waitFor = vi.fn(async () => undefined)
    const waitForCondition = vi.fn(async () => undefined)
    const state = await runBrowser(waitGraph(mode), { ...driver(waitFor), waitForCondition }, { onUpdate() {}, wait: async () => {} }, { allowExistingPage: true })
    expect(state.status).toBe('succeeded')
    expect(waitForCondition).toHaveBeenCalledWith(12_000, '#ready', mode)
    expect(waitFor).not.toHaveBeenCalled()
  })

  it('keeps page-action wait steps on the original replay method', async () => {
    const waitFor = vi.fn(async () => undefined)
    const waitForCondition = vi.fn(async () => undefined)
    const graph = waitGraph('visible')
    const pageGraph = { ...graph, nodes: graph.nodes.map(node => node.config.type === 'wait' ? {
      ...node, type: 'page-action' as const,
      config: { type: 'page-action' as const, steps: [{ type: 'wait' as const, ms: 700, selector: '#ready' }] },
    } : node) }
    const state = await runBrowser(pageGraph, { ...driver(waitFor), waitForCondition }, { onUpdate() {}, wait: async () => {} }, { allowExistingPage: true })
    expect(state.status).toBe('succeeded')
    expect(waitFor).toHaveBeenCalledWith(700, '#ready')
    expect(waitForCondition).not.toHaveBeenCalled()
  })

  it('waits until an element becomes visible', async () => {
    const waitFor = vi.fn(async () => undefined)
    const state = await runBrowser(waitGraph('visible'), driver(waitFor), { onUpdate() {}, wait: async () => {} }, { allowExistingPage: true })
    expect(state.status).toBe('succeeded')
    expect(waitFor).toHaveBeenCalledWith(12_000, '#ready', 'visible')
  })

  it('waits until an element becomes hidden or detached', async () => {
    const waitFor = vi.fn(async () => undefined)
    const state = await runBrowser(waitGraph('hidden'), driver(waitFor), { onUpdate() {}, wait: async () => {} }, { allowExistingPage: true })
    expect(state.status).toBe('succeeded')
    expect(waitFor).toHaveBeenCalledWith(12_000, '#ready', 'hidden')
  })

  it.each([
    { mode: 'visible', reason: '等待元素出现超时（12000ms）', diagnostic: '超时诊断' },
    { mode: 'hidden', reason: '等待节点元素定位存在歧义', diagnostic: '等待失败诊断' },
  ] as const)('keeps the $mode wait failure and adds a previewable screenshot', async ({ mode, reason, diagnostic }) => {
    const graph = waitGraph(mode)
    const name = '1790000000000-12345678-abcd-4000-8000-123456789abc.png'
    const captureTimeoutScreenshot = vi.fn(async () => `/diagnostics/page-timeouts/${name}`)
    const waitForCondition = vi.fn(async () => { throw new Error(reason) })
    const state = await runBrowser(graph, {
      ...driver(vi.fn()),
      currentUrl: () => 'https://example.com/current?token=private-token',
      waitForCondition,
      captureTimeoutScreenshot,
    }, { onUpdate() {}, wait: async () => {} }, { allowExistingPage: true })
    expect(state.status).toBe('failed')
    expect(captureTimeoutScreenshot).toHaveBeenCalledOnce()
    const logs = state.logs.filter(line => line.nodeId === graph.nodes[1]!.id).map(line => line.message)
    expect(logs.at(-1)).toContain(reason)
    const evidence = logs.find(message => message.includes('；页面截图：'))
    expect(timeoutScreenshotInLog(evidence ?? '')).toEqual({
      name, text: `第 1 次${diagnostic}：当前 URL：https://example.com/current?token=******`,
    })
  })
})

import { expect, it, vi } from 'vitest'
import { createNode, createEdge } from '../graph/mutate.ts'
import type { PageActionStep, WorkflowGraph } from '../graph/types.ts'
import { runBrowser, type BrowserDriver } from './browser-run.ts'
function graph(steps: PageActionStep[]): WorkflowGraph {
  const start = { ...createNode('start', { x: 0, y: 0 }), config: { type: 'start' as const, url: 'https://example.test' } }
  const action = { ...createNode('page-action', { x: 100, y: 0 }), id: 'action', config: { type: 'page-action' as const, steps }, execution: { timeoutMs: 20, maxAttempts: 1, onError: 'human-handoff' as const } }
  const end = createNode('end', { x: 200, y: 0 })
  return { workflowId: 'timeout', name: 'timeout', version: 1, entryNodeId: start.id, nodes: [start, action, end], edges: [createEdge(start.id, 'default', 'action'), createEdge('action', 'default', end.id)] }
}
const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))
const base: BrowserDriver = { async openPage() {}, async click() {}, async type() {}, async extract() { return '' }, async waitFor(ms) { await sleep(ms) } }
const handlers = { onUpdate() {}, wait: async () => {} }
it('retains the specific locator failure rather than racing the same outer timeout', async () => {
  vi.useFakeTimers()
  try {
    const pending = runBrowser(graph([{ type: 'click', selector: '#missing' }]), { ...base, async click() { await Promise.resolve(); await sleep(20); throw new Error('尾部选择器没有匹配到买错') } }, handlers)
    await vi.runAllTimersAsync()
    const state = await pending
    expect(state.status).toBe('failed')
    expect(state.logs.map(l => l.message).join('\n')).toContain('尾部选择器没有匹配到买错')
  } finally { vi.useRealTimers() }
})
it('budgets enabled waits and the explicit post-click delay separately', async () => {
  vi.useFakeTimers()
  try {
    const calls: string[] = []
    const pending = runBrowser(graph([{ type: 'click', selector: '#trigger', waitUntilEnabled: true, waitForLoading: true, waitAfterMs: 30 }]), { ...base,
      async waitUntilEnabled() { calls.push('enabled'); await sleep(15) }, async click() { calls.push('click'); await sleep(15) }, async waitForLoading() { calls.push('loading'); await sleep(15); return true },
    }, handlers)
    await vi.runAllTimersAsync()
    expect((await pending).status).toBe('succeeded')
    expect(calls).toEqual(['enabled', 'click', 'loading'])
  } finally { vi.useRealTimers() }
})
it('reports an unfinished click selector before attempting browser interaction', async () => {
  const click = vi.fn()
  const state = await runBrowser(graph([{ type: 'click', selector: '' }]), { ...base, click }, handlers)
  expect(click).not.toHaveBeenCalled()
  expect(state.logs.map(l => l.message).join('\n')).toContain('点击目标选择器')
})

it.each(['recover', 'exhaust', 'submitted'] as const)('refreshes within the page retry budget: %s', async scenario => {
  const workflow = graph([
    { type: 'type', selector: '#username', value: { kind: 'literal', value: 'demo' } },
    { type: 'click', selector: '#login' },
  ])
  const configured = { ...workflow, nodes: workflow.nodes.map(node => node.config.type === 'page-action'
    ? { ...node, config: { ...node.config, refreshOnRetry: true }, execution: { ...node.execution, maxAttempts: 3 } } : node) }
  const calls: string[] = []
  const driver: BrowserDriver = {
    ...base,
    async type() {
      calls.push('fill')
      if (scenario === 'exhaust' || (scenario === 'recover' && !calls.includes('reload'))) throw new Error('locator.fill: Timeout exceeded')
    },
    async click() {
      calls.push('click')
      if (scenario === 'submitted') throw new Error('locator.click: Timeout exceeded')
    },
    async reloadPage() { calls.push('reload') },
    async captureTimeoutScreenshot() { calls.push('snapshot'); return 'timeout.png' },
  }
  const state = await runBrowser(configured, driver, handlers)
  expect(state.status).toBe(scenario === 'recover' ? 'succeeded' : 'failed')
  expect(calls).toEqual(scenario === 'recover' ? ['fill', 'snapshot', 'reload', 'fill', 'click']
    : scenario === 'submitted' ? ['fill', 'click', 'snapshot']
    : ['fill', 'snapshot', 'reload', 'fill', 'snapshot', 'reload', 'fill', 'snapshot'])
})

it('logs previewable evidence from a start navigation timeout before its retry', async () => {
  const workflow = graph([])
  const file = '/diagnostics/page-timeouts/1790000000000-12345678-abcd-4000-8000-123456789abc.png'
  const opened = vi.fn().mockRejectedValueOnce(new Error('page.goto: Timeout 30000ms exceeded')).mockResolvedValue(undefined)
  const screenshot = vi.fn(async () => file)
  const state = await runBrowser({ ...workflow, nodes: workflow.nodes.map(node => node.type === 'start'
    ? { ...node, execution: { ...node.execution, maxAttempts: 2 } } : node) }, {
    ...base, openPage: opened, currentUrl: () => 'about:blank', captureTimeoutScreenshot: screenshot,
  }, handlers)
  expect(state.status).toBe('succeeded')
  expect(screenshot).toHaveBeenCalledOnce()
  expect(screenshot.mock.invocationCallOrder[0]).toBeLessThan(opened.mock.invocationCallOrder[1]!)
  expect(state.logs.some(log => log.nodeId === workflow.entryNodeId && log.message.includes('当前 URL：about:blank；页面截图：' + file))).toBe(true)
})

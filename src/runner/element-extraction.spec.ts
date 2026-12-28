import { afterEach, expect, it, vi } from 'vitest'
import type { Page } from 'playwright'
import { parseWorkflow } from '@graph/parse.ts'
import { createEdge, createNode } from '@graph/mutate.ts'
import { validateGraph } from '@graph/validate.ts'
import { nodeOutputDefinitions } from '@graph/workflow-variables.ts'
import type { ExtractConfig, WorkflowGraph, WorkflowLlmConfig } from '@graph/types.ts'
import { createLazyBrowserDriver } from '../main/lazy-browser-driver.ts'
import { runBrowser, type BrowserDriver } from './browser-run.ts'
import { extractPageElementWithAi } from './playwright-driver.ts'

const llm: WorkflowLlmConfig = {
  id: 'vision', name: '视觉模型', enabled: true, model: 'test-model', baseUrl: 'http://model.local',
  chatPath: '/v1/chat/completions', apiKey: '', maxTokens: 500,
}
const handlers = { onUpdate() {}, async wait() {} }
const driver: BrowserDriver = { async openPage() {}, async click() {}, async type() {}, async extract() { return '' }, async waitFor() {} }

function fixture(mode: ExtractConfig['mode'], llmId = llm.id, fields = ['orderId', 'status']) {
  const start = { ...createNode('start', { x: 0, y: 0 }), config: { type: 'start' as const, url: 'https://example.com/order' } }
  const config: ExtractConfig = {
    type: 'extract', mode, selector: mode === 'ai-dom' ? '{{scope}}' : '',
    outputName: 'pageData', outputMode: 'declare', updateVariable: 'pageData',
    ai: { enabled: false, fields, prompt: '提取 {{label}}', llmId },
  }
  const node = { ...createNode('extract', { x: 100, y: 0 }), config }
  const end = createNode('end', { x: 200, y: 0 })
  const graph: WorkflowGraph = {
    workflowId: 'ai-element-extraction', name: 'AI 元素提取', version: 1, entryNodeId: start.id,
    llm, llms: [llm], nodes: [start, node, end],
    edges: [createEdge(start.id, 'default', node.id), createEdge(node.id, 'default', end.id)],
  }
  return { graph, node }
}

it.each(['ai-dom', 'ai-screenshot'] as const)('preserves %s on import and returns an object from the lazy browser driver', async mode => {
  const { graph, node } = fixture(mode)
  const parsed = parseWorkflow(graph)
  expect(parsed.ok).toBe(true)
  if (!parsed.ok) throw new Error('解析失败')
  expect(parsed.graph.nodes[1]?.config).toMatchObject({ mode, ai: { enabled: false, fields: ['orderId', 'status'] } })
  expect(validateGraph(parsed.graph)).toEqual([])
  expect(nodeOutputDefinitions(node)[0]).toMatchObject({ name: 'pageData', type: 'object' })

  const result = { orderId: 'SO-123', status: '' }
  const extractElementAi = vi.fn(async () => result)
  const open = vi.fn(async () => ({ driver: { ...driver, extractElementAi } }))
  const state = await runBrowser(parsed.graph, createLazyBrowserDriver(driver, open).driver, handlers, {
    allowExistingPage: true, variables: { scope: '#order-panel', label: '当前订单' },
  })
  expect(open).toHaveBeenCalledOnce()
  expect(extractElementAi).toHaveBeenCalledWith(expect.objectContaining({
    mode, selector: mode === 'ai-dom' ? '#order-panel' : '', fields: ['orderId', 'status'], prompt: '提取 当前订单',
  }), llm)
  expect(state.status).toBe('succeeded')
  expect(state.outputs[node.id]?.pageData).toEqual(result)
  expect(state.variables?.pageData).toEqual(result)
  expect(state.logs.some(log => log.message.includes('SO-123'))).toBe(false)
})

it('reports duplicate fields and does not silently choose another model', async () => {
  expect(validateGraph(fixture('ai-dom', llm.id, ['orderId', ' orderId ']).graph)).toEqual(expect.arrayContaining([
    expect.objectContaining({ code: 'ai-element-extract-invalid' }),
  ]))
  const { graph } = fixture('ai-screenshot', 'missing-model')
  const extractElementAi = vi.fn()
  const state = await runBrowser(graph, { ...driver, extractElementAi }, handlers, { allowExistingPage: true })
  expect(state.status).toBe('failed')
  expect(extractElementAi).not.toHaveBeenCalled()
  expect(state.logs.some(log => log.message.includes('未找到所选模型'))).toBe(true)
})

it('does not expand to the whole page when a configured region variable is missing', async () => {
  const extractElementAi = vi.fn()
  const { graph } = fixture('ai-dom')
  const state = await runBrowser(graph, { ...driver, extractElementAi }, handlers)
  expect(state.status).toBe('failed')
  expect(extractElementAi).not.toHaveBeenCalled()
  expect(state.logs.some(log => log.message.includes('目标区域选择器不能为空'))).toBe(true)
})

afterEach(() => vi.unstubAllGlobals())

it.each(['ai-dom', 'ai-screenshot'] as const)('sends the expected evidence to the model for %s', async mode => {
  const body = vi.fn(async () => '<main><span>SO-123</span></main>')
  const screenshot = vi.fn(async () => Buffer.from('fixture-jpeg'))
  const page = {
    url: () => 'https://example.com/order',
    locator: () => ({ evaluate: body }),
    frames: () => [],
    screenshot,
  } as unknown as Page
  const request = vi.fn(async (_url: unknown, _init: RequestInit | undefined) => Response.json({
    id: 'test-completion',
    object: 'chat.completion',
    model: llm.model,
    choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: '{"orderId":"SO-123"}' } }],
  }))
  vi.stubGlobal('fetch', request)
  const result = await extractPageElementWithAi(page, { mode, selector: '', fields: ['orderId'], prompt: '', timeoutMs: 5000 }, llm)
  expect(result).toEqual({ orderId: 'SO-123' })
  expect(request).toHaveBeenCalledOnce()
  const payload = JSON.parse(String(request.mock.calls[0]?.[1]?.body))
  if (mode === 'ai-dom') {
    expect(payload.messages[1].content).toContain('<main><span>SO-123</span></main>')
    expect(screenshot).not.toHaveBeenCalled()
  } else {
    expect(payload.messages[1].content).toContainEqual({ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,Zml4dHVyZS1qcGVn' } })
    expect(body).not.toHaveBeenCalled()
  }
})

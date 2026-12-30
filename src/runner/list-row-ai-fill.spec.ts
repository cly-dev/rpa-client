import { afterEach, expect, it, vi } from 'vitest'
import { createEdge, createNode } from '@graph/mutate.ts'
import { parseWorkflow } from '@graph/parse.ts'
import { clearServiceLlmConfigCache, loadServiceLlmConfigs, resolveReferencedServiceLlms, withServiceLlms } from '@graph/service-llms.ts'
import { validateGraph } from '@graph/validate.ts'
import { DEFAULT_WINDOW_LOOP } from '@graph/window-loop.ts'
import type { ListRowActionConfig, WorkflowGraph } from '@graph/types.ts'
import { runBrowser, type BrowserDriver } from './browser-run.ts'
import { orderedAiFillValues } from './list-row-ai-fill.ts'
import { openPlaywrightSession } from './playwright-driver.ts'

function graphForAiFill(url = 'https://example.com', maxAttempts?: number, llmId?: string) {
  const start = { ...createNode('start', { x: 0, y: 0 }), config: { type: 'start' as const, url } }
  const config: ListRowActionConfig = {
    type: 'list-row-action', source: { kind: 'literal', value: [{ key: 'A', count: 1 }, { key: 'B', count: 2 }] },
    sourcePath: '', rowSelector: '.row',
    matchFields: [{ rowSelector: '.key', dataPath: 'key', readMode: 'text' }],
    matchedActions: [{ type: 'type', selector: 'input', value: '', aiFill: { enabled: true, prompt: '根据 {{item.count}} 和 {{rule}} 填写', includeRowText: true, maxAttempts, llmId } }],
    unmatchedMode: 'keep', deleteSelector: '', waitAfterDeleteMs: 0, maxDeleteCount: 5,
    missingMatchAction: 'stop', duplicateMatchAction: 'all', emptySourceAction: 'stop', outputName: 'result',
  }
  const operation = { ...createNode('list-row-action', { x: 100, y: 0 }), config }
  const end = createNode('end', { x: 200, y: 0 })
  const graph: WorkflowGraph = {
    workflowId: 'list-ai', name: 'List AI', version: 1, entryNodeId: start.id,
    llm: { id: 'mock', name: 'mock', enabled: true, model: 'mock', baseUrl: 'https://example.com', chatPath: '/v1/chat/completions', apiKey: '', maxTokens: 300 },
    nodes: [start, operation, end], edges: [createEdge(start.id, 'default', operation.id), createEdge(operation.id, 'default', end.id)],
  }
  return graph
}

const handlers = { onUpdate() {}, async wait() {} }
const baseDriver: BrowserDriver = { async openPage() {}, async click() {}, async type() {}, async extract() { return '' }, async waitFor() {} }
afterEach(() => { clearServiceLlmConfigCache(); vi.unstubAllGlobals() })

it('validates exactly one scalar per row and preserves zeros, empty strings and row order', () => {
  expect(orderedAiFillValues([{ row: 3, value: '' }, { row: 1, value: '01' }, { row: 2, value: 0 }], 3)).toEqual(['01', '0', ''])
  for (const output of [
    [{ row: 2, value: 1 }],
    [{ row: 1, value: 'a' }, { row: 1, value: 'b' }],
    [{ row: 1, value: 'a' }, { row: 3, value: 'b' }],
    [{ row: 1, value: null }, { row: 2, value: 'b' }],
  ]) expect(() => orderedAiFillValues(output, 2)).toThrow()
})

it('round-trips an AI input step and passes each matched group plus its resolved prompt to the selected model', async () => {
  const parsed = parseWorkflow(graphForAiFill())
  expect(parsed.ok).toBe(true)
  if (!parsed.ok) throw new Error('解析失败')
  expect(validateGraph(parsed.graph)).toEqual([])
  expect(parsed.graph.nodes[1]?.config).toMatchObject({ matchedActions: [{ aiFill: { enabled: true, includeRowText: true, maxAttempts: 3 } }] })
  const model = vi.fn<NonNullable<BrowserDriver['generateListAiFill']>>(async ({ rows }) => rows.map(({ row }) => ({ row, value: String(row * 2) })))
  const state = await runBrowser(parsed.graph, {
    ...baseDriver, generateListAiFill: model,
    async operateListRows(request) {
      for (const [i, item] of request.items.entries()) {
        const rows = Array.from({ length: i + 2 }, (_, j) => ({ row: j + 1, pageRow: j + 1, matchValues: item.matchValues, text: '页面信息' }))
        expect(await item.fillWithAi!(0, rows, new AbortController().signal)).toEqual(i === 0 ? ['2', '4'] : ['2', '4', '6'])
      }
      return { totalPageRows: 5, targetDataCount: 2, matchedCount: 5, updatedCount: 5, deletedCount: 0, finalPageRows: 5, missingItems: [], duplicateItems: [], deletedKeys: [] }
    },
  }, handlers, { variables: { rule: '自定义规则' } })
  expect(state.status).toBe('succeeded')
  expect(model.mock.calls.map(([input]) => [input.prompt, input.item, input.rows.length])).toEqual([
    ['根据 1 和 自定义规则 填写', { key: 'A', count: 1 }, 2],
    ['根据 2 和 自定义规则 填写', { key: 'B', count: 2 }, 3],
  ])
})

it('resolves an explicit model omitted by the catalog and uses it in every window', async () => {
  const source = graphForAiFill(undefined, undefined, 'selected')
  const [start, rows, end] = source.nodes
  const loop = {
    ...createNode('for-each', { x: 0, y: 0 }), config: {
      type: 'for-each' as const, collection: { kind: 'literal' as const, value: ['A', 'B', 'C'] },
      itemVar: 'item', indexVar: 'index', maxItems: 3, retryCount: 0, onItemError: 'stop' as const,
      windowExecution: DEFAULT_WINDOW_LOOP,
    },
  }
  const open = { ...createNode('open-page', { x: 0, y: 0 }), config: { type: 'open-page' as const, url: 'https://example.test/list' } }
  const next = createNode('continue-loop', { x: 0, y: 0 })
  const persisted = parseWorkflow({
    ...source, version: 7, nodes: [start!, loop, open, rows!, next, end!],
    edges: [
      createEdge(start!.id, 'default', loop.id), createEdge(loop.id, 'body', open.id),
      createEdge(open.id, 'default', rows!.id), createEdge(rows!.id, 'default', next.id),
      createEdge(loop.id, 'done', end!.id),
    ],
  })
  if (!persisted.ok) throw new Error('解析失败')
  const base = 'https://service.test'
  const token = 'test-token'
  const selected = { ...source.llm!, id: 'selected', name: '填值模型' }
  const mockFetch = vi.fn()
    .mockResolvedValueOnce(Response.json({ code: 0, data: { items: [source.llm!], total: 1 } }))
    .mockResolvedValueOnce(Response.json({ code: 0, data: selected }))
  vi.stubGlobal('fetch', mockFetch)
  const catalog = await loadServiceLlmConfigs(base, token)
  const { configs } = await resolveReferencedServiceLlms(base, token, catalog, [persisted.graph, persisted.graph])
  const graph = withServiceLlms(persisted.graph, configs, token, base)
  const generateListAiFill = vi.fn<NonNullable<BrowserDriver['generateListAiFill']>>(async () => [{ row: 1, value: 1 }])
  const state = await runBrowser(graph, {
    ...baseDriver,
    async prepareLoopWindows() {
      return async signal => ({
        driver: {
          ...baseDriver, generateListAiFill,
          async operateListRows({ items }) {
            const item = items[0]!
            expect(await item.fillWithAi!(0, [{ row: 1, pageRow: 1, matchValues: item.matchValues }], signal)).toEqual(['1'])
            return { totalPageRows: 1, targetDataCount: 2, matchedCount: 1, updatedCount: 1, deletedCount: 0, finalPageRows: 1, missingItems: [1], duplicateItems: [], deletedKeys: [] }
          },
        },
        async close() {},
      })
    },
  }, handlers)
  expect(state.status, state.logs.map(log => log.message).join('\n')).toBe('succeeded')
  expect(mockFetch).toHaveBeenCalledTimes(2)
  expect(mockFetch).toHaveBeenLastCalledWith(`${base}/llm-configs/selected`, expect.objectContaining({ headers: { Authorization: `Bearer ${token}` } }))
  expect(generateListAiFill).toHaveBeenCalledTimes(3)
  for (const [, model] of generateListAiFill.mock.calls) {
    expect(model).toMatchObject({ id: 'selected', baseUrl: `${base}/llm-configs/selected` })
  }
  expect(state.logs[0]?.message).toBe('执行流程「List AI」v7')
  expect(state.logs.filter(log => log.message.includes('AI 填值使用模型「填值模型」（ID：selected）'))).toHaveLength(3)
})

it.each([
  { llmId: 'unavailable', enabled: true, checked: true, expected: 'RPA 服务 service.test 按 ID 查询返回 HTTP 404（40411）' },
  { llmId: 'unavailable', enabled: true, checked: false, expected: '在本次运行加载的配置中找不到模型（ID：unavailable）' },
  { llmId: 'configured', enabled: false, checked: true, expected: '模型「填值模型」未启用' },
] as const)('reports why the configured model could not be used ($llmId, checked=$checked)', async ({ llmId, enabled, checked, expected }) => {
  const source = graphForAiFill(undefined, undefined, llmId)
  const base = 'https://service.test'
  const token = 'test-token'
  const catalog = [source.llm!, { ...source.llm!, id: 'configured', enabled, name: '填值模型' }]
  const mockFetch = vi.fn().mockResolvedValue(Response.json({ code: 40411 }, { status: 404 }))
  vi.stubGlobal('fetch', mockFetch)
  const { configs, lookup } = await resolveReferencedServiceLlms(base, token, catalog, checked ? [source] : [])
  expect(mockFetch).toHaveBeenCalledTimes(checked && llmId === 'unavailable' ? 1 : 0)
  const graph = withServiceLlms(source, configs, token, base)
  const generateListAiFill = vi.fn()
  const operateListRows = vi.fn()
  const state = await runBrowser(graph, { ...baseDriver, generateListAiFill, operateListRows }, handlers, { listRowAiModelLookup: lookup })
  expect(state.status).toBe('failed')
  expect(state.logs.some(log => log.message.includes(expected))).toBe(true)
  expect(generateListAiFill).not.toHaveBeenCalled()
  expect(operateListRows).not.toHaveBeenCalled()
})

it('keeps a root list-row model usable after expanding a subflow that shares the same catalog', async () => {
  const selected = { id: 'llm-1793168930962', name: 'qwen3.7-plus', enabled: true, model: 'qwen3.7-plus', baseUrl: 'https://example.com', chatPath: '/v1/chat/completions', apiKey: '', maxTokens: 100 }
  const fallback = { ...selected, id: 'llm-other', name: '默认模型', model: 'other' }
  const source = graphForAiFill('https://example.com', undefined, selected.id)
  const start = source.nodes[0]!
  const rows = source.nodes[1]!
  const end = source.nodes[2]!
  const call = { ...createNode('call-subflow', { x: 50, y: 0 }), config: { type: 'call-subflow' as const, workflowId: 'child', workflowVersion: 1, inputMappings: [] } }
  const root = withServiceLlms({
    ...source,
    nodes: [start, call, rows, end],
    edges: [createEdge(start.id, 'default', call.id), createEdge(call.id, 'default', rows.id), createEdge(rows.id, 'default', end.id)],
  }, [fallback, selected], 'token', 'https://service.test')
  const childStart = { ...createNode('start', { x: 0, y: 0 }), config: { type: 'start' as const, url: 'https://example.com' } }
  const childEnd = createNode('end', { x: 200, y: 0 })
  const child = withServiceLlms({
    workflowId: 'child', name: 'child', version: 1, entryNodeId: childStart.id,
    nodes: [childStart, childEnd], edges: [createEdge(childStart.id, 'default', childEnd.id)],
  }, [fallback, selected], 'token', 'https://service.test')
  const generateListAiFill = vi.fn<NonNullable<BrowserDriver['generateListAiFill']>>(async ({ rows: matched }) => matched.map(({ row }) => ({ row, value: String(row) })))
  const state = await runBrowser(root, {
    ...baseDriver, generateListAiFill,
    async operateListRows({ items }) {
      for (const item of items) {
        expect(await item.fillWithAi!(0, [{ row: 1, pageRow: 1, matchValues: item.matchValues }], new AbortController().signal)).toEqual(['1'])
      }
      return { totalPageRows: 2, targetDataCount: 2, matchedCount: 2, updatedCount: 2, deletedCount: 0, finalPageRows: 2, missingItems: [], duplicateItems: [], deletedKeys: [] }
    },
  }, handlers, { subflows: [child] })
  expect(state.status, state.logs.map(log => log.message).join('\n')).toBe('succeeded')
  expect(generateListAiFill).toHaveBeenCalledTimes(2)
  for (const [, model] of generateListAiFill.mock.calls) {
    expect(model).toMatchObject({ id: selected.id, name: 'qwen3.7-plus' })
  }
})

it('retries only AI generation up to the configured limit when the group is invalid', async () => {
  const parsed = parseWorkflow(graphForAiFill(undefined, 2))
  if (!parsed.ok) throw new Error('解析失败')
  const generateListAiFill = vi.fn(async () => [{ row: 1, value: 'a' }, { row: 1, value: 'b' }])
  const operateListRows = vi.fn<NonNullable<BrowserDriver['operateListRows']>>(async ({ items }) => {
    await items[0]!.fillWithAi!(0, [{ row: 1, pageRow: 1, matchValues: ['A'] }, { row: 2, pageRow: 2, matchValues: ['A'] }], new AbortController().signal)
    throw new Error('Should stop before this point')
  })
  const graph = { ...parsed.graph, nodes: parsed.graph.nodes.map(node => ({ ...node, execution: { ...node.execution, maxAttempts: 3 } })) }
  const state = await runBrowser(graph, { ...baseDriver, generateListAiFill, operateListRows }, handlers)
  expect(state.status).toBe('failed')
  expect(operateListRows).toHaveBeenCalledOnce()
  expect(generateListAiFill).toHaveBeenCalledTimes(2)
  expect(state.logs.some(log => log.message.includes('第 1/2 次失败，将重试'))).toBe(true)
  expect(state.logs.some(log => log.message.includes('重复、缺失或超出匹配范围'))).toBe(true)
})

it('starts a fresh AI request after a timeout and stops retrying when the operation is cancelled', async () => {
  const graph = graphForAiFill()
  const nodes = graph.nodes.map(node => node.type === 'list-row-action' ? { ...node, execution: { ...node.execution, timeoutMs: 30 } } : node)
  const controller = new AbortController()
  const generateListAiFill = vi.fn<NonNullable<BrowserDriver['generateListAiFill']>>()
    .mockImplementationOnce(() => new Promise(() => {}))
    .mockResolvedValueOnce([{ row: 1, value: 0 }])
    .mockImplementationOnce(() => {
      controller.abort(new Error('运行已取消'))
      return new Promise(() => {})
    })
  const state = await runBrowser({ ...graph, nodes }, {
    ...baseDriver, generateListAiFill,
    async operateListRows({ items }) {
      const rows = [{ row: 1, pageRow: 1, matchValues: ['A'] }]
      expect(await items[0]!.fillWithAi!(0, rows, controller.signal)).toEqual(['0'])
      await items[1]!.fillWithAi!(0, rows, controller.signal)
      throw new Error('Should stop before this point')
    },
  }, handlers)
  expect(state.status).toBe('failed')
  expect(generateListAiFill).toHaveBeenCalledTimes(3)
  expect(generateListAiFill.mock.calls[0]![2].aborted).toBe(true)
  expect(generateListAiFill.mock.calls[1]![2].aborted).toBe(false)
  expect(state.logs.some(log => log.message.includes('将重试：超时 30ms'))).toBe(true)
  expect(state.logs.some(log => log.message.includes('运行已取消'))).toBe(true)
})

it.skipIf(process.env.RPA_BROWSER_INTEGRATION !== '1')('retries a failed AI step before filling real inputs and stops if the group is reordered', async () => {
  const markup = `<main>${['A', 'A', 'B', 'B', 'B'].map((key, i) =>
    `<div class="row"><span class="key">${key}</span><input type="number" oninput="document.querySelector('#events').textContent += '${i + 1}:' + this.value + ';'"></div>`).join('')}</main>
    <p id="events">writes:</p><button id="reorder" onclick="document.querySelector('main').prepend(document.querySelectorAll('.row')[1])">Reorder</button>`
  const graph = graphForAiFill(`data:text/html;charset=utf-8,${encodeURIComponent(markup)}`)
  const session = await openPlaywrightSession({ headless: true })
  try {
    const generateListAiFill = vi.fn<NonNullable<BrowserDriver['generateListAiFill']>>(async ({ rows }) => {
      return rows.map(({ row }) => ({ row, value: rows.length === 2 || row === 1 ? 1 : 0 }))
    }).mockRejectedValueOnce(new Error('模拟模型暂时不可用'))
      .mockResolvedValueOnce([{ row: 1, value: 1 }, { row: 2, value: '文本' }])
    const state = await runBrowser(graph, { ...session.driver, generateListAiFill }, handlers)
    expect(state.status).toBe('succeeded')
    expect(generateListAiFill.mock.calls.map(([input]) => input.rows.length)).toEqual([2, 2, 2, 3])
    expect(state.logs.some(log => log.message.includes('将重试：匹配组第 2 行的 AI 填值与输入框类型不兼容'))).toBe(true)
    expect(await session.driver.extract('#events')).toBe('writes:1:1;2:1;3:1;4:0;5:0;')
    expect(state.logs.filter(log => log.message.includes('AI 已填入')).map(log => log.message)).toEqual([
      '目标数据第 1 条，操作 1，匹配组第 1 行：AI 已填入 "1"',
      '目标数据第 1 条，操作 1，匹配组第 2 行：AI 已填入 "1"',
      '目标数据第 2 条，操作 1，匹配组第 1 行：AI 已填入 "1"',
      '目标数据第 2 条，操作 1，匹配组第 2 行：AI 已填入 "0"',
      '目标数据第 2 条，操作 1，匹配组第 3 行：AI 已填入 "0"',
    ])
    const reordered = await runBrowser(graph, { ...session.driver, async generateListAiFill({ rows }) {
      await session.driver.click('#reorder')
      return rows.map(({ row }) => ({ row, value: 9 }))
    } }, handlers)
    expect(reordered.status).toBe('failed')
    expect(reordered.logs.some(log => log.message.includes('匹配行已变化或重排'))).toBe(true)
    expect(reordered.logs.some(log => log.message.includes('AI 已填入'))).toBe(false)
    expect(await session.driver.extract('#events')).toBe('writes:')
  } finally {
    await session.close()
  }
}, 25_000)

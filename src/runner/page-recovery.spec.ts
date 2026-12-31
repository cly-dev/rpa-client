import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { expect, it, vi } from 'vitest'
import { createEdge, createNode } from '@graph/mutate.ts'
import { parseWorkflow } from '@graph/parse.ts'
import type { ExtractConfig, ListRowActionConfig, PageActionConfig, WaitConfig, WorkflowGraph } from '@graph/types.ts'
import { runBrowser, type BrowserDriver, type PreparedPageClick } from './browser-run.ts'
import { createLazyBrowserDriver } from '../main/lazy-browser-driver.ts'
import { createHttpOnlyDriver, openPlaywrightSession } from './playwright-driver.ts'

const baseUrl = 'https://example.test/work'

function workflow(config: PageActionConfig | WaitConfig | ExtractConfig | ListRowActionConfig, url = baseUrl, timeoutMs = 300): WorkflowGraph {
  const start = { ...createNode('start', { x: 0, y: 0 }), config: { type: 'start' as const, url } }
  const node = { ...createNode(config.type, { x: 100, y: 0 }), config, execution: { timeoutMs, maxAttempts: 3, onError: 'human-handoff' as const } }
  const end = createNode('end', { x: 200, y: 0 })
  return {
    workflowId: 'recovery', version: 1, name: 'AI 页面修正', entryNodeId: start.id,
    llm: { id: 'test', name: 'test', enabled: true, model: 'test', baseUrl: 'https://example.test', chatPath: '/v1/chat/completions', apiKey: '', maxTokens: 100 },
    nodes: [start, node, end], edges: [createEdge(start.id, 'default', node.id), createEdge(node.id, 'default', end.id)],
  }
}

const baseDriver: BrowserDriver = {
  async openPage() {}, async click() {}, async type() {}, async extract() { return '' }, async waitFor() {},
  currentUrl: () => baseUrl,
}
const handlers = { onUpdate() {}, async wait() {} }

it('uses the selected workflow model for wait recovery and honors explicit off on legacy nodes', async () => {
  const source = workflow({ type: 'wait', mode: 'visible', ms: 250, selector: '#ready', aiRecovery: true })
  const chosen = { ...source.llm!, id: 'recovery-model', name: '修正模型' }
  const parsed = parseWorkflow({ ...source, aiRecovery: true, aiRecoveryModelId: chosen.id, llms: [source.llm, chosen] })
  if (!parsed.ok) throw new Error(parsed.error)
  const recoverPageTarget = vi.fn<NonNullable<BrowserDriver['recoverPageTarget']>>(async () => {})
  const waitForCondition = vi.fn(async () => { throw new Error('等待元素超时') })
  const driver = { ...baseDriver, waitForCondition, recoverPageTarget }
  expect((await runBrowser(parsed.graph, driver, handlers)).status).toBe('succeeded')
  expect(recoverPageTarget.mock.calls[0]?.[1].id).toBe(chosen.id)
  const disabled = parseWorkflow({ ...parsed.graph, aiRecovery: false })
  if (!disabled.ok) throw new Error(disabled.error)
  expect((await runBrowser(disabled.graph, driver, handlers)).status).toBe('failed')
  const unavailable = await runBrowser({ ...parsed.graph, aiRecoveryModelId: 'removed' }, driver, handlers)
  expect(unavailable.status).toBe('failed')
  expect(unavailable.logs.some(line => line.message.includes('ID：removed'))).toBe(true)
  expect(recoverPageTarget).toHaveBeenCalledOnce()
})

it('retries only the failed read and keeps the extracted output name', async () => {
  const extract = vi.fn<BrowserDriver['extract']>()
    .mockRejectedValueOnce(new Error('找不到抽取区域'))
    .mockResolvedValueOnce('读取结果')
  const recoverPageTarget = vi.fn<NonNullable<BrowserDriver['recoverPageTarget']>>(async () => ({ selector: '#updated-area' }))
  const source = workflow({ type: 'extract', mode: 'text', selector: '#old-area', outputName: 'textResult' })
  const state = await runBrowser({ ...source, aiRecovery: true }, { ...baseDriver, extract, recoverPageTarget }, handlers)
  expect(state.status).toBe('succeeded')
  expect(state.outputs[source.nodes[1]!.id]).toEqual({ textResult: '读取结果' })
  expect(extract.mock.calls.map(([selector]) => selector)).toEqual(['#old-area', '#updated-area'])
  expect(recoverPageTarget.mock.calls[0]?.[0]).toMatchObject({ target: 'read', selector: '#old-area' })
})

it.skipIf(process.env.RPA_BROWSER_INTEGRATION !== '1').each([false, true])('rescans matching rows only before a list action is dispatched (%s)', async alreadyWrote => {
  const row = '<div class="row"><span class="sku">A</span><button id="save" onclick="document.querySelector(\'#count\').textContent += \'1\'">提交</button></div>'
  const markup = `<meta charset="utf-8"><div id="count"></div>
    <button id="reveal" onclick="document.getElementById('rows').hidden = false">加载完成</button>
    <div id="rows"${alreadyWrote ? '' : ' hidden'}>${alreadyWrote ? row : ''}</div>
    <script>document.getElementById('reveal').onclick = () => { document.getElementById('rows').innerHTML = ${JSON.stringify(row)}; document.getElementById('rows').hidden = false }</script>`
  const config: ListRowActionConfig = {
    type: 'list-row-action', containerSelector: '#rows', rowSelector: '.row', sourcePath: '',
    source: { kind: 'literal', value: alreadyWrote ? [{ sku: 'A' }, { sku: 'B' }] : [{ sku: 'A' }] },
    matchFields: [{ rowSelector: '.sku', dataPath: 'sku', matchMode: 'exact', readMode: 'text' }],
    matchedActions: [{ type: 'click', selector: 'button' }],
    unmatchedMode: 'keep', deleteSelector: '', waitAfterDeleteMs: 0, maxDeleteCount: 0,
    missingMatchAction: 'stop', duplicateMatchAction: 'first', emptySourceAction: 'stop', outputName: 'result',
  }
  const source = workflow(config, `data:text/html;charset=utf-8,${encodeURIComponent(markup)}`, 1_500)
  const session = await openPlaywrightSession({ headless: true })
  try {
    const recoverPageTarget = vi.fn<NonNullable<BrowserDriver['recoverPageTarget']>>(async request => {
      expect(request).toMatchObject({ selector: '#rows', target: 'list' })
      await session.driver.click('#reveal')
    })
    const state = await runBrowser({ ...source, aiRecovery: true }, { ...session.driver, recoverPageTarget }, handlers)
    expect(state.status, state.logs.at(-1)?.message).toBe(alreadyWrote ? 'failed' : 'succeeded')
    expect(recoverPageTarget).toHaveBeenCalledTimes(alreadyWrote ? 0 : 1)
    expect(await session.driver.extract('#count')).toBe('1')
    expect(state.preventReplay).toBe(true)
  } finally { await session.close() }
}, 15_000)

it('starts AI recovery on the first wait error and continues the same run', async () => {
  const parsed = parseWorkflow(workflow({ type: 'wait', mode: 'visible', ms: 250, selector: '#ready', aiRecovery: true }))
  expect(parsed.ok).toBe(true)
  if (!parsed.ok) throw new Error(parsed.error)
  const waitForCondition = vi.fn(async () => { throw new Error('等待元素出现超时') })
  const captureTimeoutScreenshot = vi.fn(async () => '/diagnostics/1790000000000-12345678-abcd-4000-8000-123456789abc.png')
  let messages: string[] = []
  const recoverPageTarget = vi.fn<NonNullable<BrowserDriver['recoverPageTarget']>>(async (_request, _llm, _signal, report) => {
    expect(messages.some(message => message.includes('AI 正在修正'))).toBe(true)
    expect(messages.some(message => message.includes('AI 修正诊断'))).toBe(true)
    expect(messages).toContain('等待节点：原选择器：#ready')
    report('正在重新等待目标')
  })
  const state = await runBrowser(parsed.graph, {
    ...baseDriver, waitForCondition, captureTimeoutScreenshot, recoverPageTarget,
  }, { ...handlers, onUpdate(next) { messages = next.logs.map(log => log.message) } })
  expect(state.status).toBe('succeeded')
  expect(waitForCondition).toHaveBeenCalledOnce()
  expect(recoverPageTarget).toHaveBeenCalledOnce()
  expect(recoverPageTarget.mock.calls[0]?.[0]).toEqual({ selector: '#ready', target: 'visible', pageUrl: baseUrl, failure: 'timeout' })
  expect(state.logs.some(log => log.message.includes('已通过修正后的等待条件'))).toBe(true)
})

it('repairs a failed click before dispatch and keeps earlier and later steps in order', async () => {
  const config: PageActionConfig = { type: 'page-action', refreshOnRetry: true, steps: [
    { type: 'click', selector: '#open' },
    { type: 'click', selector: '#option' },
    { type: 'click', selector: '#next' },
  ] }
  const actions: string[] = []
  const reloadPage = vi.fn()
  const recoverPageTarget = vi.fn<NonNullable<BrowserDriver['recoverPageTarget']>>(async (request, _llm, _signal, report) => {
    expect(actions).toEqual(['click #open', 'wait #option'])
    expect(request).toMatchObject({ target: 'click', selector: '#option' })
    report('修正后实际定位：#replacement')
    return async beforeDispatch => {
      beforeDispatch()
      actions.push('click recovered #option')
    }
  })
  const state = await runBrowser({ ...workflow(config), aiRecovery: true }, {
    ...baseDriver, recoverPageTarget, reloadPage,
    async preparePageClick(selector) {
      if (selector === '#option') {
        actions.push('wait #option')
        throw new Error('locator.click: Timeout exceeded')
      }
      return async beforeDispatch => {
        beforeDispatch()
        actions.push(`click ${selector}`)
      }
    },
  }, handlers)
  expect(state.status).toBe('succeeded')
  expect(actions).toEqual(['click #open', 'wait #option', 'click recovered #option', 'click #next'])
  expect(state.logs.map(log => log.message)).toEqual(expect.arrayContaining([
    '页面步骤 2：原选择器：#option',
    '页面步骤 2：修正后实际定位：#replacement',
  ]))
  expect(recoverPageTarget).toHaveBeenCalledOnce()
  expect(reloadPage).not.toHaveBeenCalled()
})

it('runs AI repair when locator.evaluate times out before the click is sent', async () => {
  const selector = '#combobox'
  const config: PageActionConfig = { type: 'page-action', steps: [{ type: 'click', selector }] }
  const sentClick = vi.fn()
  const recoverPageTarget = vi.fn<NonNullable<BrowserDriver['recoverPageTarget']>>(async (_request, _llm, _signal, report) => {
    expect(sentClick).not.toHaveBeenCalled()
    report('修正后实际定位（沿用原选择器，重新等待）：#combobox')
    return async beforeDispatch => {
      beforeDispatch()
      sentClick()
    }
  })
  const state = await runBrowser({ ...workflow(config), aiRecovery: true }, {
    ...baseDriver, recoverPageTarget,
    async preparePageClick() {
      return async () => { throw new Error('locator.evaluate: Timeout 500ms exceeded') }
    },
  }, handlers)

  expect(recoverPageTarget).toHaveBeenCalledExactlyOnceWith(
    { selector, target: 'click', pageUrl: baseUrl, failure: 'timeout' },
    expect.any(Object), expect.any(AbortSignal), expect.any(Function),
  )
  expect(sentClick).toHaveBeenCalledOnce()
  expect(state.status).toBe('succeeded')
  expect(state.logs.map(log => log.message)).toEqual(expect.arrayContaining([
    '页面步骤 1：原选择器：#combobox',
    '页面步骤 1：修正后实际定位（沿用原选择器，重新等待）：#combobox',
  ]))
})

it('repairs a loading wait after a click without dispatching the click again', async () => {
  const config: PageActionConfig = { type: 'page-action', aiRecovery: true, steps: [
    { type: 'click', selector: '#submit', waitForLoading: true, loadingSelector: '#loading' },
  ] }
  const dispatch = vi.fn<PreparedPageClick>(async beforeDispatch => { beforeDispatch() })
  const recoverPageTarget = vi.fn<NonNullable<BrowserDriver['recoverPageTarget']>>(async () => {})
  const state = await runBrowser(workflow(config), {
    ...baseDriver, recoverPageTarget,
    async preparePageClick() { return dispatch },
    async waitForLoading() { throw new Error('等待加载遮罩消失超时') },
  }, handlers)
  expect(state.status).toBe('succeeded')
  expect(dispatch).toHaveBeenCalledOnce()
  expect(recoverPageTarget.mock.calls[0]?.[0]).toMatchObject({ target: 'hidden', selector: '#loading' })
})

it('stops when an already dispatched click reports an error', async () => {
  const config: PageActionConfig = { type: 'page-action', aiRecovery: true, refreshOnRetry: true, steps: [
    { type: 'click', selector: '#submit' },
  ] }
  const dispatch = vi.fn<PreparedPageClick>(async beforeDispatch => {
    beforeDispatch()
    throw new Error('点击响应超时')
  })
  const recoverPageTarget = vi.fn()
  const reloadPage = vi.fn()
  const state = await runBrowser(workflow(config), {
    ...baseDriver, recoverPageTarget, reloadPage, async preparePageClick() { return dispatch },
  }, handlers)
  expect(state.status).toBe('failed')
  expect(state.preventReplay).toBe(true)
  expect(state.logs.some(log => log.message.includes('点击已发出，跳过 AI 点击修正'))).toBe(true)
  expect(dispatch).toHaveBeenCalledOnce()
  expect(recoverPageTarget).not.toHaveBeenCalled()
  expect(reloadPage).not.toHaveBeenCalled()
})

it('cancels an in-flight repair before it can dispatch a click', async () => {
  const controller = new AbortController()
  const click = vi.fn()
  const config: PageActionConfig = { type: 'page-action', aiRecovery: true, steps: [{ type: 'click', selector: '#submit' }] }
  await expect(runBrowser(workflow(config), {
    ...baseDriver,
    async preparePageClick() { throw new Error('等待元素超时') },
    async recoverPageTarget(_request, _llm, signal) {
      controller.abort(new Error('本次运行已取消'))
      expect(signal.aborted).toBe(true)
      return click
    },
  }, handlers, { signal: controller.signal })).rejects.toThrow('本次运行已取消')
  expect(click).not.toHaveBeenCalled()
})

it.skipIf(process.env.RPA_BROWSER_INTEGRATION !== '1')('checks that the prepared target still matches before marking a browser click as sent', async () => {
  const markup = `<button id="replace" onclick="document.querySelector('#target').replaceWith(document.querySelector('#target').cloneNode(true))">Replace</button>
    <button id="target" onclick="document.querySelector('#result').textContent += 'clicked'">Target</button>
    <output id="result"></output>`
  const session = await openPlaywrightSession({ headless: true })
  const markDispatch = vi.fn()
  try {
    await session.driver.openPage(`data:text/html;charset=utf-8,${encodeURIComponent(markup)}`)
    const prepared = await session.driver.preparePageClick!('#target', 1_500)
    await session.driver.click('#replace')
    await expect(prepared(markDispatch)).rejects.toThrow('已确认的点击目标发生变化')
    expect(markDispatch).not.toHaveBeenCalled()
    const recovered = await session.driver.preparePageClick!('#target', 1_500)
    await recovered(markDispatch)
    expect(markDispatch).toHaveBeenCalledOnce()
    expect(await session.driver.extract('#result')).toBe('clicked')
  } finally { await session.close() }
}, 15_000)

it.skipIf(process.env.RPA_BROWSER_INTEGRATION !== '1').each(['retry', 'scoped', 'wait'] as const)('logs the original selector and the locator used in recovery (%s)', async action => {
  let modelCalls = 0
  const server = createServer((request, response) => {
    if (request.url === '/v1/chat/completions') {
      modelCalls++
      response.setHeader('Content-Type', 'application/json')
      response.end(JSON.stringify({
        id: 'test', object: 'chat.completion', model: 'test', created: 1,
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify({ action: action === 'wait' ? 'retry' : action }) } }],
      }))
    } else if (request.url === '/ready') {
      response.writeHead(modelCalls > 0 ? 200 : 503).end()
    } else {
      response.setHeader('Content-Type', 'text/html')
      response.end(`<p id="events" style="min-height: 1px"></p>
        <button id="open" onclick="document.querySelector('#events').textContent += 'open;'">Open</button>
        <section id="option-scope"><button id="option" disabled onclick="document.querySelector('#events').textContent += 'option;'">Option</button></section>
        <button onclick="document.querySelector('#events').textContent += 'wrong;'">Option</button>
        <script>
          const poll = setInterval(async () => {
            if ((await fetch('/ready')).ok) {
              document.querySelector('#option').${action === 'wait' ? 'hidden = true' : 'disabled = false'};
              clearInterval(poll);
            }
          }, 50);
        </script>`)
    }
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const lazy = createLazyBrowserDriver(createHttpOnlyDriver(), () => openPlaywrightSession({ headless: true }))
  try {
    const original = action === 'scoped' ? 'text-exact:Option · 父级:#option-scope' : '#option'
    const graph = workflow(action === 'wait' ? {
      type: 'wait', mode: 'hidden', selector: original, aiRecovery: true, ms: 200,
    } : { type: 'page-action', aiRecovery: true, steps: [
      { type: 'click', selector: '#open' },
      { type: 'click', selector: original },
    ] }, url, 1_500)
    const state = await runBrowser({ ...graph, llm: { ...graph.llm!, baseUrl: url } }, lazy.driver, handlers)
    expect(state.status, state.logs.map(log => log.message).join('\n')).toBe('succeeded')
    expect(modelCalls).toBe(1)
    expect(await lazy.driver.extract('#events')).toBe(action === 'wait' ? '' : 'open;option;')
    const messages = state.logs.map(log => log.message)
    expect(messages).toContain(`${action === 'wait' ? '等待节点' : '页面步骤 2'}：原选择器：${original}`)
    const actual = messages.find(message => message.includes('修正后实际定位'))
    if (action === 'scoped') {
      expect(actual).toContain('原容器内的唯一匹配')
      expect(actual).toContain('#option-scope')
      expect(actual).toMatch(/getByText.*Option.*exact: true/)
    } else {
      expect(actual).toContain('沿用原选择器')
      expect(actual).toMatch(/locator\(.#option.\)/)
    }
  } finally {
    await lazy.getSession()?.close()
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  }
}, 30_000)

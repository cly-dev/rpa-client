import { describe, expect, it } from 'vitest'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { createEdge, createNode } from '@graph/mutate.ts'
import { parseWorkflow } from '@graph/parse.ts'
import type { ApprovalConfig, ApprovalDecision, ApprovalPrompt, ForEachConfig, WorkflowGraph } from '@graph/types.ts'
import { validatePublishConnections } from '@graph/validate.ts'
import { approvalsRequiringCurrentPage, DEFAULT_WINDOW_LOOP, windowLoopBody } from '@graph/window-loop.ts'
import { runBrowser, type BrowserDriver } from './browser-run.ts'
import { runDry } from './dry-run.ts'
import { openPlaywrightSession } from './playwright-driver.ts'
import type { RunState } from './walk.ts'

function workflow(overrides: Partial<ForEachConfig> = {}, timeoutMs = 1_000): WorkflowGraph {
  const start = { ...createNode('start', { x: 0, y: 0 }), id: 'start', config: { type: 'start' as const, url: 'https://example.test/main' } }
  const loop = {
    ...createNode('for-each', { x: 0, y: 0 }), id: 'loop',
    config: {
      type: 'for-each' as const, collection: { kind: 'literal' as const, value: ['A', 'B', 'C'] },
      itemVar: 'item', indexVar: 'index', maxItems: 3, retryCount: 2, onItemError: 'skip' as const,
      windowExecution: { ...DEFAULT_WINDOW_LOOP, concurrency: 2, collectVariables: ['order.value', 'order.owner', 'index'] },
      ...overrides,
    },
  }
  const open = { ...createNode('open-page', { x: 0, y: 0 }), id: 'open', config: { type: 'open-page' as const, url: 'https://example.test/{{item}}' } }
  const extract = { ...createNode('extract', { x: 0, y: 0 }), id: 'extract', config: { type: 'extract' as const, mode: 'text' as const, selector: '#order', outputName: 'order.value' } }
  const set = { ...createNode('set-variable', { x: 0, y: 0 }), id: 'set', config: { type: 'set-variable' as const, name: 'order.owner', value: { kind: 'variable' as const, name: 'currentItem' }, path: '' } }
  const click = { ...createNode('click', { x: 0, y: 0 }), id: 'click', config: { type: 'click' as const, selector: '#{{order.owner}}-{{order.value}}' } }
  const next = { ...createNode('continue-loop', { x: 0, y: 0 }), id: 'continue' }
  const after = { ...createNode('extract', { x: 0, y: 0 }), id: 'after', config: { type: 'extract' as const, mode: 'text' as const, selector: '#main', outputName: 'mainValue' } }
  const end = { ...createNode('end', { x: 0, y: 0 }), id: 'end' }
  return {
    workflowId: 'window-loop', name: 'Window loop', version: 1, entryNodeId: start.id,
    nodes: [start, loop, open, extract, set, { ...click, execution: { ...click.execution, maxAttempts: 3, timeoutMs } }, next, after, end],
    edges: [
      createEdge('start', 'default', 'loop'), createEdge('loop', 'body', 'open'), createEdge('loop', 'done', 'after'),
      createEdge('open', 'default', 'extract'), createEdge('extract', 'default', 'set'), createEdge('set', 'default', 'click'),
      createEdge('click', 'default', 'continue'), createEdge('after', 'default', 'end'),
    ],
  }
}

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

function withApproval(mode: ApprovalConfig['executionMode'] = 'deferred-in-loop') {
  const graph = workflow({
    windowExecution: { ...DEFAULT_WINDOW_LOOP, concurrency: 2, collectVariables: ['order.owner', 'sent'] },
  })
  const approval = {
    ...createNode('approval', { x: 0, y: 0 }), id: 'approval',
    config: {
      type: 'approval' as const, title: '审核订单 {{item}}', description: '',
      content: { kind: 'variable' as const, name: 'order.owner' }, fields: [],
      executionMode: mode, requireCommentOnReject: true, timeoutMinutes: 30,
    },
  }
  const send = {
    ...createNode('set-variable', { x: 0, y: 0 }), id: 'send',
    config: { type: 'set-variable' as const, name: 'sent', value: { kind: 'variable' as const, name: 'reviewResult.content' }, path: '' },
  }
  const condition = {
    ...createNode('condition', { x: 0, y: 0 }), id: 'needsApproval',
    config: { type: 'condition' as const, left: { kind: 'variable' as const, name: 'item' }, equals: 'C', path: '',
      clauses: [{ binding: { kind: 'variable' as const, name: 'item' }, operator: 'notEquals' as const, value: 'C' }] },
  }
  return {
    ...graph,
    nodes: [...graph.nodes, condition, approval, send],
    edges: [
      ...graph.edges.filter(edge => edge.sourceNodeId !== 'click'),
      createEdge('click', 'default', condition.id),
      createEdge(condition.id, 'matched', approval.id), createEdge(condition.id, 'else', 'continue'),
      createEdge(approval.id, 'approved', send.id), createEdge(approval.id, 'rejected', 'continue'),
      createEdge(approval.id, 'timeout', 'continue'), createEdge(send.id, 'default', 'continue'),
    ],
  }
}

function waitForAbort(signal: AbortSignal): Promise<void> {
  return new Promise((_, reject) => {
    if (signal.aborted) reject(signal.reason)
    else signal.addEventListener('abort', () => reject(signal.reason), { once: true })
  })
}

function driverWithWindows({
  onExtract = async () => {},
  onClick = async () => {},
  onClose = () => {},
  onRequest,
}: {
  onExtract?: (item: string) => Promise<void>
  onClick?: (item: string, signal: AbortSignal) => Promise<void>
  onClose?: (item: string) => void
  onRequest?: NonNullable<BrowserDriver['requestApi']>
} = {}) {
  const calls: string[] = []
  const noOp = async () => {}
  let active = 0
  let maxActive = 0
  let mainUrl = ''
  const parent: BrowserDriver = {
    async openPage(url) { mainUrl = url; calls.push('main:open') },
    currentUrl: () => mainUrl,
    async extract() { calls.push('main:extract'); return 'main' },
    click: noOp, type: noOp, waitFor: noOp,
    async prepareLoopWindows() {
      calls.push('snapshot')
      return async signal => {
        active += 1
        maxActive = Math.max(maxActive, active)
        let url = ''
        let item = ''
        return {
          driver: {
            async openPage(value) { url = value; item = new URL(url).pathname.slice(1); calls.push(`${item}:open`) },
            currentUrl: () => url,
            async extract() { calls.push(`${item}:extract`); await onExtract(item); return item },
            async click(selector) { calls.push(`${item}:click:${selector}`); await onClick(item, signal) },
            async waitForCondition(_ms, selector) {
              if (!item) throw new Error('等待元素时页面尚未打开')
              calls.push(`${item}:wait:${selector}`)
            },
            requestApi: onRequest,
            waitFor: noOp, type: noOp,
          },
          async close() { calls.push(`${item}:close`); active -= 1; onClose(item) },
        }
      }
    },
  }
  return { parent, calls, maxActive: () => maxActive, active: () => active }
}

const handlers = { onUpdate() {}, wait: async () => {} }

describe('multi-window loop', () => {
  it('retains only the waiting item’s window when a downstream subflow needs its page', async () => {
    const source = withApproval()
    const childStart = { ...createNode('start', { x: 0, y: 0 }), id: 'label-start', config: { type: 'start' as const, url: '' } }
    const wait = { ...createNode('wait', { x: 0, y: 0 }), id: 'label-wait', name: '等待条件',
      config: { type: 'wait' as const, mode: 'visible' as const, selector: '#label-ready', ms: 1000 } }
    const childEnd = { ...createNode('end', { x: 0, y: 0 }), id: 'label-end' }
    const label: WorkflowGraph = {
      workflowId: 'label', version: 1, name: '自动发label子流程', entryNodeId: childStart.id,
      nodes: [childStart, wait, childEnd],
      edges: [createEdge(childStart.id, 'default', wait.id), createEdge(wait.id, 'default', childEnd.id)],
    }
    const call = { ...createNode('call-subflow', { x: 0, y: 0 }), id: 'label-call',
      config: { type: 'call-subflow' as const, workflowId: label.workflowId, workflowVersion: label.version, inputMappings: [] } }
    const root = { ...source, nodes: [...source.nodes, call], edges: [
      ...source.edges.filter(edge => edge.sourceNodeId !== 'send'),
      createEdge('send', 'default', call.id), createEdge(call.id, 'default', 'continue'),
    ] }
    expect(validatePublishConnections(root, [label])).toEqual([])
    const { parent, calls, active, maxActive } = driverWithWindows()
    const bothRequested = deferred()
    const thirdFinished = deferred()
    const decide = new Map<number, (decision: ApprovalDecision) => void>()
    const running = runBrowser(root, parent, {
      ...handlers,
      requestApproval: prompt => new Promise<ApprovalDecision>(resolve => {
        decide.set(prompt.windowIteration!.iterationIndex, resolve)
        if (decide.size === 2) bothRequested.resolve()
      }),
      registerWindowApproval: async () => { throw new Error('需要原页面的审批不应释放窗口') },
      onUpdate: state => {
        if (state.windowLoops?.loop?.waitingApproval === 1 && state.windowLoops.loop.succeeded === 2) thirdFinished.resolve()
      },
    }, { subflows: [label] })
    await bothRequested.promise
    expect(active()).toBe(2)
    expect(calls).not.toContain('C:open')
    const actor = { approverName: 'Reviewer', decidedAt: new Date().toISOString() }
    decide.get(0)!({ ...actor, decision: 'approved', comment: '' })
    await thirdFinished.promise
    expect(calls.filter(call => call.startsWith('A:'))).toEqual(['A:open', 'A:extract', 'A:click:#A-A', 'A:wait:#label-ready', 'A:close'])
    expect(calls).toContain('C:open')
    expect(calls).not.toContain('B:close')
    decide.get(1)!({ ...actor, decision: 'rejected', comment: 'reject B' })
    const state = await running
    expect(state.status).toBe('succeeded')
    expect(maxActive()).toBe(2)
    expect(active()).toBe(0)
    expect(calls).not.toContain('B:wait:#label-ready')
    expect(calls.filter(call => call === 'main:extract')).toHaveLength(1)
    expect(state.logs.some(line => line.message.includes('本轮保留窗口'))).toBe(true)
    expect(state.outputs.loop?.loopResults).toMatchObject([
      { index: 0, approvalDecision: 'approved' }, { index: 1, approvalDecision: 'rejected' }, { index: 2, status: 'succeeded' },
    ])
  })

  it('allows a window approval to release its window when the branch opens its own page', () => {
    const source = withApproval()
    const open = { ...createNode('open-page', { x: 0, y: 0 }), id: 'open-after', config: { type: 'open-page' as const, url: 'https://example.test/label' } }
    const wait = { ...createNode('wait', { x: 0, y: 0 }), id: 'wait-after',
      config: { type: 'wait' as const, mode: 'visible' as const, selector: '#label-ready', ms: 1000 } }
    const edges = source.edges.filter(edge => edge.sourceNodeId !== 'send')
    const root = { ...source, nodes: [...source.nodes, open, wait], edges: [
      ...edges, createEdge('send', 'default', open.id), createEdge(open.id, 'default', wait.id), createEdge(wait.id, 'default', 'continue'),
    ] }
    const usesExistingPage = { ...root, nodes: root.nodes.filter(node => node !== open), edges: [
      ...edges, createEdge('send', 'default', wait.id), createEdge(wait.id, 'default', 'continue'),
    ] }
    expect(validatePublishConnections(usesExistingPage)).toEqual([])
    expect(approvalsRequiringCurrentPage(windowLoopBody(usesExistingPage, 'loop'))).toEqual(new Set(['approval']))
    expect(approvalsRequiringCurrentPage(windowLoopBody(root, 'loop'))).toEqual(new Set())
  })

  it('frees both windows while approvals wait, handles decisions out of order, and joins only once', async () => {
    const { parent, calls, active, maxActive } = driverWithWindows()
    const prompts = new Map<number, ApprovalPrompt>()
    const decide = new Map<number, (decision: ApprovalDecision) => void>()
    const scanned = deferred()
    const secondDone = deferred()
    const graph = withApproval()
    expect(validatePublishConnections(graph)).toEqual([])
    const running = runBrowser(graph, parent, {
      ...handlers,
      async registerWindowApproval(prompt) {
        const index = prompt.windowIteration!.iterationIndex
        prompts.set(index, prompt)
        const decision = new Promise<ApprovalDecision>(resolve => { decide.set(index, resolve) })
        return { decision }
      },
      onUpdate: state => {
        const progress = state.windowLoops?.loop
        if (progress?.waitingApproval === 2 && progress.succeeded === 1) scanned.resolve()
        if (progress?.waitingApproval === 1 && progress.succeeded === 2) secondDone.resolve()
      },
    })
    await scanned.promise
    expect(prompts.get(0)).toMatchObject({ title: '审核订单 A', review: { content: 'A' } })
    expect(prompts.get(1)).toMatchObject({ title: '审核订单 B', review: { content: 'B' } })
    expect(prompts.get(0)?.id).not.toBe(prompts.get(1)?.id)
    expect(active()).toBe(0)
    expect(maxActive()).toBe(2)
    expect(calls).toContain('C:click:#C-C')
    expect(calls).not.toContain('main:extract')
    const actor = { approverName: 'Reviewer', decidedAt: new Date().toISOString() }
    decide.get(1)!({ ...actor, decision: 'approved', comment: '', reviewResult: { content: 'Edited B', plainText: 'Edited B', modified: true, comment: '' } })
    await secondDone.promise
    expect(calls).not.toContain('main:extract')
    decide.get(0)!({ ...actor, decision: 'rejected', comment: 'reject A' })
    const state = await running
    expect(state.status).toBe('succeeded')
    expect(calls.filter(call => call === 'main:extract')).toHaveLength(1)
    expect(state.outputs.loop?.loopResults).toEqual([
      { index: 0, status: 'succeeded', attempts: 1, approvalDecision: 'rejected', outputs: { 'order.owner': 'A', sent: null } },
      { index: 1, status: 'succeeded', attempts: 1, approvalDecision: 'approved', outputs: { 'order.owner': 'B', sent: 'Edited B' } },
      { index: 2, status: 'succeeded', attempts: 1, outputs: { 'order.owner': 'C', sent: null } },
    ])
  })

  it('does not replay an approved POST after the service response is lost', async () => {
    let requests = 0
    const { parent } = driverWithWindows({
      async onRequest() {
        requests += 1
        throw new Error('连接中断，无法确认邮件是否已发送')
      },
    })
    const graph = withApproval()
    const single = { ...graph, nodes: graph.nodes.map(node => {
      if (node.config.type === 'for-each') return { ...node, config: { ...node.config, maxItems: 1,
        windowExecution: { ...DEFAULT_WINDOW_LOOP, retryCount: 2 } } }
      if (node.id !== 'send') return node
      return {
        ...node, type: 'api-request' as const, execution: { ...node.execution, maxAttempts: 3 },
        config: { type: 'api-request' as const, url: 'https://example.test/mail', method: 'POST', headers: [], body: '{}',
          responseType: 'json' as const, jsonPath: '', outputName: 'mail', timeoutMs: 1_000 },
      }
    }) }
    const state = await runBrowser(single, parent, {
      ...handlers,
      async registerWindowApproval() {
        return { decision: Promise.resolve({ decision: 'approved', comment: '', approverName: 'Reviewer', decidedAt: new Date().toISOString() }) }
      },
    })
    expect(requests).toBe(1)
    expect(state.outputs.loop?.loopResults).toMatchObject([{ index: 0, status: 'failed', attempts: 1, approvalDecision: 'approved' }])
  })

  it('stops round retries once a page action with workflow recovery dispatched a click', async () => {
    const { parent, calls } = driverWithWindows({ async onClick() { throw new Error('点击响应超时') } })
    const source = workflow({ maxItems: 1, windowExecution: { ...DEFAULT_WINDOW_LOOP, retryCount: 2 } })
    const graph: WorkflowGraph = { ...source, aiRecovery: true, nodes: source.nodes.map(node => node.id !== 'click' ? node : {
      ...node, type: 'page-action', config: { type: 'page-action', steps: [{ type: 'click', selector: '#submit' }] },
    }) }
    const state = await runBrowser(graph, parent, handlers)
    expect(calls.filter(call => call === 'A:click:#submit')).toHaveLength(1)
    expect(state.outputs.loop?.loopResults).toMatchObject([{ index: 0, status: 'failed', attempts: 1 }])
    expect(state.logs.some(log => log.message.includes('停止整轮重试'))).toBe(true)
  })

  it('cancels an approval wait with every window already closed', async () => {
    const controller = new AbortController()
    const scanned = deferred()
    const { parent, calls, active } = driverWithWindows()
    const running = runBrowser(withApproval(), parent, {
      ...handlers,
      async registerWindowApproval() {
        return { decision: new Promise<ApprovalDecision>(() => {}) }
      },
      onUpdate(state) {
        if (state.windowLoops?.loop?.waitingApproval === 2 && state.windowLoops.loop.succeeded === 1) scanned.resolve()
      },
    }, { signal: controller.signal })
    await scanned.promise
    expect(active()).toBe(0)
    controller.abort(new Error('cancel approvals'))
    await expect(running).rejects.toThrow('cancel approvals')
    expect(calls).not.toContain('main:extract')
  })

  it('resumes the approval inside a pinned subflow at its timeout exit', async () => {
    const source = withApproval()
    const approval = source.nodes.find(node => node.id === 'approval')!
    const send = source.nodes.find(node => node.id === 'send')!
    const start = { ...createNode('start', { x: 0, y: 0 }), id: 'child-start', config: { type: 'start' as const, url: '' } }
    const end = { ...createNode('end', { x: 0, y: 0 }), id: 'child-end' }
    const child: WorkflowGraph = {
      workflowId: 'mail', version: 6, name: 'PMS发送邮件', entryNodeId: start.id,
      nodes: [start, approval, send, end],
      edges: [createEdge(start.id, 'default', approval.id), createEdge(approval.id, 'approved', send.id),
        createEdge(approval.id, 'rejected', end.id), createEdge(approval.id, 'timeout', end.id), createEdge(send.id, 'default', end.id)],
    }
    const call = { ...createNode('call-subflow', { x: 0, y: 0 }), id: 'mail-call',
      config: { type: 'call-subflow' as const, workflowId: child.workflowId, workflowVersion: child.version, inputMappings: [] } }
    const root: WorkflowGraph = {
      ...source,
      nodes: [...source.nodes.filter(node => node !== approval && node !== send).map(node =>
        node.config.type === 'for-each' ? { ...node, config: { ...node.config, maxItems: 1 } } : node), call],
      edges: [...source.edges.filter(edge => !['approval', 'send'].includes(edge.sourceNodeId) && edge.targetNodeId !== 'approval'),
        createEdge('needsApproval', 'matched', call.id), createEdge(call.id, 'default', 'continue')],
    }
    expect(validatePublishConnections(root, [child])).toEqual([])
    const prompts: ApprovalPrompt[] = []
    const { parent } = driverWithWindows()
    const result = await runBrowser(root, parent, {
      ...handlers, async registerWindowApproval(prompt) {
        prompts.push(prompt)
        return { decision: Promise.resolve({ decision: 'timeout', comment: '', approverName: '系统', decidedAt: new Date().toISOString() }) }
      },
    }, { subflows: [child] })
    expect(prompts[0]?.nodeName).toContain('PMS发送邮件')
    expect(result.status).toBe('succeeded')
    expect(result.outputs.loop?.loopResults).toMatchObject([{ index: 0, approvalDecision: 'timeout', outputs: { sent: null } }])
    expect(result.logs.some(line => line.message.includes('审批超时'))).toBe(true)
  })

  it('isolates nested variables and pages and joins out-of-order completion in input order', async () => {
    const secondClosed = deferred()
    const { parent, calls, active, maxActive } = driverWithWindows({
      onExtract: async item => { if (item === 'A') await secondClosed.promise },
      onClose: item => { if (item === 'B') secondClosed.resolve() },
    })
    const initial = { order: { value: 'main', owner: 'main' } }
    const updates: RunState[] = []
    const state = await runBrowser(workflow(), parent, { ...handlers, onUpdate: state => updates.push(state) }, { variables: initial })
    expect(state.status, state.logs.at(-1)?.message).toBe('succeeded')
    expect(maxActive()).toBe(2)
    expect(active()).toBe(0)
    expect(calls.filter(call => /:close$/.test(call))[0]).toBe('B:close')
    for (const item of ['A', 'B', 'C']) {
      expect(calls.filter(call => call.startsWith(`${item}:`))).toEqual([
        `${item}:open`, `${item}:extract`, `${item}:click:#${item}-${item}`, `${item}:close`,
      ])
    }
    expect(calls.at(-1)).toBe('main:extract')
    expect(state.variables?.order).toEqual(initial.order)
    expect(state.outputs.loop?.loopResults).toEqual(['A', 'B', 'C'].map((item, index) => ({
      index, attempts: 1, status: 'succeeded', outputs: { 'order.value': item, 'order.owner': item, index },
    })))
    expect(state.page?.url).toBe('https://example.test/main')
    expect(updates.some(update => update.windowLoops?.loop?.running === 2)).toBe(true)
    expect(state.windowLoops?.loop).toMatchObject({ succeeded: 3, running: 0, pending: 0 })
    for (const [index, update] of updates.entries()) {
      if (index > 0) expect(update.logs.slice(0, updates[index - 1]!.logs.length)).toEqual(updates[index - 1]!.logs)
    }
  })

  it('stops dispatch after a final failure and drains the already running item', async () => {
    const failed = deferred()
    const bothStarted = deferred()
    const { parent, calls } = driverWithWindows({
      onExtract: async item => {
        if (item === 'A') { await bothStarted.promise; throw new Error('item A failed') }
        if (item === 'B') { bothStarted.resolve(); await failed.promise }
      },
    })
    const state = await runBrowser(workflow({ onItemError: 'stop' }), parent, {
      ...handlers, onUpdate: state => { if (state.windowLoops?.loop?.failed === 1) failed.resolve() },
    })
    expect(state.status).toBe('failed')
    expect(calls).toContain('B:close')
    expect(calls).not.toContain('C:open')
    expect(calls).not.toContain('main:extract')
    expect(state.windowLoops?.loop).toMatchObject({ succeeded: 1, failed: 1, skipped: 1 })
  })

  it('skips one failed item and exposes successful results plus the error', async () => {
    const { parent, calls } = driverWithWindows({ onExtract: async item => {
      if (item === 'A') throw new Error('item A failed')
    } })
    const state = await runBrowser(workflow(), parent, handlers)
    expect(state.status).toBe('succeeded')
    expect(calls.at(-1)).toBe('main:extract')
    expect(state.outputs.loop?.loopResults).toMatchObject([
      { index: 0, status: 'failed', error: expect.stringContaining('item A failed') },
      { index: 1, status: 'succeeded' }, { index: 2, status: 'succeeded' },
    ])
    expect(state.outputs.loop).toMatchObject({ successCount: 2, failureCount: 1 })
  })

  it('closes a timed-out window before retrying the item in a fresh window', async () => {
    let clicks = 0
    const { parent, calls } = driverWithWindows({ onClick: async (_item, signal) => {
      if (++clicks === 1) await waitForAbort(signal)
    } })
    const state = await runBrowser(workflow({ maxItems: 1, windowExecution: { ...DEFAULT_WINDOW_LOOP, retryCount: 1 } }, 25), parent, handlers)
    expect(state.status).toBe('succeeded')
    expect(calls.filter(call => /^A:(open|close|click)/.test(call))).toEqual([
      'A:open', 'A:click:#A-A', 'A:close', 'A:open', 'A:click:#A-A', 'A:close',
    ])
    expect(state.outputs.loop?.loopResults).toMatchObject([{ index: 0, status: 'succeeded', attempts: 2 }])
  })

  it('cancels and closes all active windows before returning', async () => {
    const controller = new AbortController()
    const bothStarted = deferred()
    let clicks = 0
    const { parent, calls, active } = driverWithWindows({ onClick: async (_item, signal) => {
      if (++clicks === 2) bothStarted.resolve()
      await waitForAbort(signal)
    } })
    const run = runBrowser(workflow(), parent, handlers, { signal: controller.signal })
    await bothStarted.promise
    controller.abort(new Error('cancel window loop'))
    await expect(run).rejects.toThrow('cancel window loop')
    expect(active()).toBe(0)
    expect(calls).toContain('A:close')
    expect(calls).toContain('B:close')
    expect(calls).not.toContain('C:open')
  })

  it('round-trips configuration, simulates a batch, and rejects a body that exits early', async () => {
    const graph = workflow()
    const parsed = parseWorkflow(JSON.parse(JSON.stringify(graph)))
    expect(parsed.ok && parsed.graph.nodes.find(node => node.id === 'loop')?.config).toMatchObject(graph.nodes[1]!.config)
    expect(validatePublishConnections(graph)).toEqual([])
    const incomplete = { ...graph, edges: graph.edges.map(edge => edge.sourceNodeId === 'click' ? { ...edge, targetNodeId: 'after' } : edge) }
    expect(validatePublishConnections(incomplete)).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'window-loop-invalid' })]))
    const state = await runDry(graph, handlers)
    expect(state.outputs.loop?.loopResults).toMatchObject([{ index: 0 }, { index: 1 }, { index: 2 }])
  })
})

describe.skipIf(process.env.RPA_BROWSER_INTEGRATION !== '1')('multi-window Chromium integration', () => {
  it('copies the login state and isolates cookies and local storage through the normal runner', async () => {
    const cookies: string[] = []
    const server = createServer((request, response) => {
      response.setHeader('Content-Type', 'text/html; charset=utf-8')
      const item = request.url?.slice(1) ?? ''
      if (item === 'main') {
        response.end(`<div id="main">Ready</div><button id="read">Read</button><script>
          document.cookie = 'login=initial; Path=/'
          localStorage.setItem('login', 'initial')
          document.querySelector('#read').onclick = () => {
            document.querySelector('#main').innerText = document.cookie + '/' + localStorage.getItem('login')
          }
        </script>`)
      } else if (['A', 'B', 'C'].includes(item)) {
        cookies.push(request.headers.cookie ?? '')
        response.end(`<div id="order"></div><button id="${item}-${item}">Apply</button><script>
          const id = ${JSON.stringify(item)}
          const clean = document.cookie === 'login=initial' && localStorage.getItem('login') === 'initial'
          document.cookie = 'login=' + id + '; Path=/'
          localStorage.setItem('login', id)
          document.querySelector('#order').innerText = clean ? id : 'polluted'
        </script>`)
      } else {
        response.writeHead(404).end()
      }
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve() })
    })
    let session: Awaited<ReturnType<typeof openPlaywrightSession>> | undefined
    try {
      session = await openPlaywrightSession({ headless: true })
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
      const graph = workflow({}, 4_000)
      const local = { ...graph, nodes: graph.nodes.map(node => node.config.type === 'start' || node.config.type === 'open-page'
        ? { ...node, config: { ...node.config, url: node.config.url.replace('https://example.test', base) } }
        : node) }
      const state = await runBrowser(local, session.driver, handlers)
      expect(state.status, state.logs.map(line => line.message).join('\n')).toBe('succeeded')
      expect(state.windowLoops?.loop, state.logs.map(line => line.message).join('\n')).toMatchObject({ succeeded: 3, failed: 0 })
      expect(cookies).toEqual(['login=initial', 'login=initial', 'login=initial'])
      expect(state.outputs.loop?.loopResults).toMatchObject(['A', 'B', 'C'].map((item, index) => ({
        index, outputs: { 'order.value': item, 'order.owner': item },
      })))
      await session.driver.click('#read')
      expect(await session.driver.extract('#main')).toBe('login=initial/initial')
    } finally {
      await session?.close()
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    }
  }, 20_000)
})

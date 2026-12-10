import { describe, expect, it, vi } from 'vitest'
import { createEdge, createNode, parseWorkflow } from '@graph/index.ts'
import type { WorkflowGraph, WorkflowNode } from '@graph/types.ts'
import { runBrowser, type BrowserDriver } from '@runner/browser-run.ts'
import { forwardNodeRunGraph } from './node-run-graph.ts'

const node = (type: WorkflowNode['type']) => createNode(type, { x: 0, y: 0 })
const line = (nodes: WorkflowNode[]): WorkflowGraph => ({ workflowId: 'forward-test', name: 'Forward test', version: 1, entryNodeId: nodes[0]!.id, nodes, edges: nodes.slice(1).map((target, index) => createEdge(nodes[index]!.id, 'default', target.id)) })
const driver = (): BrowserDriver => ({ openPage: vi.fn(async () => {}), click: vi.fn(async () => {}), type: vi.fn(async () => {}), extract: vi.fn(async () => '42'), waitFor: vi.fn(async () => {}), currentUrl: () => 'https://example.test/already-open' })
const handlers = { onUpdate() {}, wait: async () => {} }

describe('run from the selected node to the end', () => {
  it('does not execute the start URL or preceding actions and does not change the saved graph', async () => {
    const start = node('start'), before = node('click'), target = node('extract'), end = node('end')
    const graph = line([start, before, { ...target, config: { type: 'extract', selector: '#price', mode: 'text', outputName: 'price' } }, end])
    const snapshot = structuredClone(graph), runnable = forwardNodeRunGraph(graph, target.id), browser = driver()
    expect(runnable.entryNodeId).toBe(target.id)
    expect(runnable.nodes.map(item => item.id)).toEqual([target.id, end.id])
    const parsed = parseWorkflow(runnable)
    expect(parsed.ok).toBe(true)
    const result = await runBrowser(runnable, browser, handlers, { allowExistingPage: true })
    expect(result.status).toBe('succeeded')
    expect(result.nodes[end.id]).toBe('succeeded')
    expect(result.variables?.price).toBe('42')
    expect(browser.openPage).not.toHaveBeenCalled()
    expect(browser.click).not.toHaveBeenCalled()
    expect(graph).toEqual(snapshot)
  })

  it('keeps all successor branches and uses injected predecessor outputs without rerunning them', async () => {
    const start = node('start'), before = node('extract'), condition = node('condition'), yes = node('end'), no = node('end')
    const configured: WorkflowNode = { ...condition, config: { type: 'condition', mode: 'value', left: { kind: 'node-output', nodeId: before.id, port: 'status' }, path: '', equals: 'ready' } }
    const graph = { ...line([start, before, configured]), nodes: [start, before, configured, yes, no], edges: [createEdge(start.id, 'default', before.id), createEdge(before.id, 'default', condition.id), createEdge(condition.id, 'matched', yes.id), createEdge(condition.id, 'else', no.id)] }
    const browser = driver()
    const result = await runBrowser(forwardNodeRunGraph(graph, condition.id), browser, handlers, { allowExistingPage: true, outputs: { [before.id]: { status: 'ready' } } })
    expect(result.status).toBe('succeeded')
    expect(result.nodes[yes.id]).toBe('succeeded')
    expect(result.nodes[no.id]).toBe('pending')
    expect(browser.extract).not.toHaveBeenCalled()
  })

  it('returns from a selected subflow to its real successors instead of a single-node endpoint', async () => {
    const start = node('start'), call = node('call-subflow'), after = node('set-variable'), end = node('end')
    const graph = line([start, { ...call, config: { type: 'call-subflow', workflowId: 'child', workflowVersion: 1 } }, { ...after, config: { type: 'set-variable', name: 'completed', value: { kind: 'literal', value: true }, path: '' } }, end])
    const childStart = { ...node('start'), config: { type: 'start' as const, url: '' } }
    const child = { ...line([childStart, node('end')]), workflowId: 'child' }
    const result = await runBrowser(forwardNodeRunGraph(graph, call.id), driver(), handlers, { allowExistingPage: true, subflows: [child] })
    expect(result.status, JSON.stringify(result.logs)).toBe('succeeded')
    expect(result.nodes[after.id]).toBe('succeeded')
    expect(result.nodes[end.id]).toBe('succeeded')
    expect(result.variables?.completed).toBe(true)
  })

  it('executes the whole loop when starting at its entry, then follows the completion branch', async () => {
    const start = node('start'), loop = node('for-each'), body = node('set-variable'), again = node('continue-loop'), end = node('end')
    const configuredLoop: WorkflowNode = loop.config.type === 'for-each' ? { ...loop, config: { ...loop.config, collection: { kind: 'literal', value: [1, 2] } } } : loop
    const graph: WorkflowGraph = { ...line([start, loop]), nodes: [start, configuredLoop, { ...body, config: { type: 'set-variable', name: 'last', value: { kind: 'variable', name: 'item' }, path: '' } }, again, end], edges: [createEdge(start.id, 'default', loop.id), createEdge(loop.id, 'body', body.id), createEdge(body.id, 'default', again.id), createEdge(loop.id, 'done', end.id)] }
    const result = await runBrowser(forwardNodeRunGraph(graph, loop.id), driver(), handlers, { allowExistingPage: true })
    expect(result.status, JSON.stringify(result.logs)).toBe('succeeded')
    expect(result.variables?.last).toBe(2)
    expect(result.nodes[end.id]).toBe('succeeded')
  })

  it('rejects deleted selections and ignores unrelated subflow calls', () => {
    const start = node('start'), target = node('end'), unusedCall = node('call-subflow')
    const graph = { ...line([start, target]), nodes: [start, target, unusedCall] }
    expect(forwardNodeRunGraph(graph, target.id).nodes).toEqual([target])
    expect(() => forwardNodeRunGraph(graph, 'deleted')).toThrow('当前节点已不存在')
  })
})

import { describe, expect, it } from 'vitest'
import { createEdge, createNode } from '@graph/mutate.ts'
import { parseWorkflow } from '@graph/parse.ts'
import type { WorkflowGraph } from '@graph/types.ts'
import { runBrowser } from './browser-run.ts'

describe('rich page inputs', () => {
  it('retains explicit HTML mode on import and passes resolved content to the browser', async () => {
    const start = { ...createNode('start', { x: 0, y: 0 }), config: { type: 'start' as const, url: 'https://example.com' } }
    const page = createNode('page-action', { x: 200, y: 0 })
    const end = createNode('end', { x: 400, y: 0 })
    const graph: WorkflowGraph = {
      workflowId: 'rich-input', name: '富文本输入', version: 1, entryNodeId: start.id,
      nodes: [start, { ...page, config: { type: 'page-action', steps: [
        { type: 'type', selector: '#rich', value: { kind: 'literal', value: '<p><strong>{{inputs.name}}</strong></p>' }, inputFormat: 'html', inputMode: 'append' },
        { type: 'type', selector: '#plain', value: { kind: 'literal', value: 'Hello' } },
      ] } }, end],
      edges: [createEdge(start.id, 'default', page.id), createEdge(page.id, 'default', end.id)],
    }
    const parsed = parseWorkflow(JSON.parse(JSON.stringify(graph)))
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    const calls: unknown[][] = []
    const result = await runBrowser(parsed.graph, {
      async openPage() {}, async click() {}, async type(...args) { calls.push(args) }, async extract() { return '' }, async waitFor() {},
    }, { onUpdate() {}, wait: async () => {} }, { inputs: { name: '客户' } })
    expect(result.status).toBe('succeeded')
    expect(calls).toEqual([
      ['#rich', '<p><strong>客户</strong></p>', page.execution.timeoutMs, 'append', 'html'],
      ['#plain', 'Hello', page.execution.timeoutMs, 'replace'],
    ])
  })
})

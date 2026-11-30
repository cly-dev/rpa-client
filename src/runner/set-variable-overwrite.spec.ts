import { expect, it } from 'vitest'
import { createNode, createEdge } from '@graph/mutate.ts'
import { parseWorkflow } from '@graph/parse.ts'
import { validateGraph } from '@graph/validate.ts'
import { availableVariableNames, nodeDeclaredVariables, nodeVariableNames } from '@graph/workflow-variables.ts'
import type { WorkflowGraph } from '@graph/types.ts'
import { runBrowser, type BrowserDriver } from './browser-run.ts'

it.each([
  ['enabled', 'false', 'boolean', true, false],
  ['refundItems', '[{"barCode":"A"}]', 'array', [], [{ barCode: 'A' }]],
  ['order.shouldContinue', 'false', 'boolean', true, false],
] as const)('overwrites %s with its configured type without creating a second variable', async (target, value, valueType, initial, expected) => {
  const node = createNode('set-variable', { x: 0, y: 0 })
  const variables = target.startsWith('order.') ? { order: { shouldContinue: initial } } : { [target]: initial }
  const graph: WorkflowGraph = { workflowId: 'overwrite-variable', name: '覆盖变量', version: 1, entryNodeId: node.id, edges: [],
    nodes: [{ ...node, config: { type: 'set-variable', name: 'unusedOldName', outputMode: 'update', updateVariable: target, value: { kind: 'literal', value }, valueType, path: '' } }],
  }
  const parsed = parseWorkflow(JSON.parse(JSON.stringify(graph)))
  expect(parsed.ok).toBe(true)
  if (!parsed.ok) return
  expect(parsed.graph.nodes[0]!.config).toMatchObject({ outputMode: 'update', updateVariable: target })
  const state = await runBrowser(parsed.graph, {} as BrowserDriver, { onUpdate() {}, wait: async () => {} }, { variables: JSON.parse(JSON.stringify(variables)), stopAfterNodeId: node.id })
  expect(state.status, JSON.stringify(state)).toBe('succeeded')
  const actual = target.startsWith('order.') ? (state.variables?.order as Record<string, unknown>).shouldContinue : state.variables?.[target]
  expect(actual).toEqual(expected)
  expect(state.variables).not.toHaveProperty('unusedOldName')
  expect(nodeDeclaredVariables(parsed.graph.nodes[0]!)).toEqual([])
  expect(nodeVariableNames(parsed.graph.nodes[0]!)).toEqual([target])
})

it('allows overwriting a variable produced by an upstream node and exposes the updated value downstream', async () => {
  const source = createNode('code', { x: 0, y: 0 })
  const setter = createNode('set-variable', { x: 200, y: 0 })
  const consumer = createNode('code', { x: 400, y: 0 })
  const end = createNode('end', { x: 600, y: 0 })
  const graph: WorkflowGraph = { workflowId: 'upstream-overwrite', name: '覆盖节点产出', version: 1, entryNodeId: source.id,
    nodes: [
      { ...source, config: { type: 'code', code: 'return { enabled: true };', input: { kind: 'literal', value: null }, outputName: 'enabled', outputs: [{ name: 'enabled', valueType: 'boolean' }] } },
      { ...setter, config: { type: 'set-variable', name: '', outputMode: 'update', updateVariable: 'enabled', value: { kind: 'literal', value: 'false' }, valueType: 'boolean', path: '' } },
      { ...consumer, config: { type: 'code', code: 'return { seen: input.enabled };', input: { kind: 'literal', value: null }, inputs: [{ name: 'enabled', binding: { kind: 'variable', name: 'enabled' } }], outputName: 'seen', outputs: [{ name: 'seen', valueType: 'boolean' }] } },
      end,
    ], edges: [createEdge(source.id, 'default', setter.id), createEdge(setter.id, 'default', consumer.id), createEdge(consumer.id, 'default', end.id)],
  }
  expect(availableVariableNames(graph, setter.id)).toContain('enabled')
  const state = await runBrowser(graph, {} as BrowserDriver, { onUpdate() {}, wait: async () => {} })
  expect(state.status, JSON.stringify(state)).toBe('succeeded')
  expect(state.outputs[consumer.id]?.seen).toBe(false)
})

it('lets a loop body overwrite its continuation flag to false and end on the next condition check', async () => {
  const loop = createNode('for-each', { x: 0, y: 0 })
  if (loop.config.type !== 'for-each') throw new Error('Expected loop')
  const setter = createNode('set-variable', { x: 200, y: 0 })
  const end = createNode('end', { x: 400, y: 0 })
  const graph: WorkflowGraph = { workflowId: 'stop-loop', name: '覆盖循环条件', version: 1, entryNodeId: loop.id,
    context: { inputs: [], variables: [{ name: 'shouldContinue', type: 'boolean', defaultValue: true }] },
    nodes: [
      { ...loop, config: { ...loop.config, collection: { kind: 'literal', value: [1, 2, 3] }, conditionClauses: [{ binding: { kind: 'variable', name: 'shouldContinue' }, operator: 'equals', value: true }] } },
      { ...setter, config: { type: 'set-variable', name: '', outputMode: 'update', updateVariable: 'shouldContinue', value: { kind: 'literal', value: 'false' }, valueType: 'boolean', path: '' } }, end,
    ], edges: [createEdge(loop.id, 'body', setter.id), createEdge(setter.id, 'default', loop.id), createEdge(loop.id, 'done', end.id)],
  }
  const state = await runBrowser(graph, {} as BrowserDriver, { onUpdate() {}, wait: async () => {} })
  expect(state.status, JSON.stringify(state)).toBe('succeeded')
  expect(state.variables?.shouldContinue).toBe(false)
  expect(state.logs.filter(log => log.nodeId === setter.id && log.message.startsWith('开始执行'))).toHaveLength(1)
})

it('rejects overwrite mode without a selected destination even when a legacy name exists', () => {
  const node = createNode('set-variable', { x: 0, y: 0 })
  const graph: WorkflowGraph = { workflowId: 'invalid-overwrite', name: '覆盖校验', version: 1, entryNodeId: node.id, edges: [],
    nodes: [{ ...node, config: { type: 'set-variable', name: 'oldName', outputMode: 'update', updateVariable: '', value: { kind: 'literal', value: false }, path: '' } }],
  }
  expect(validateGraph(graph)).toEqual(expect.arrayContaining([expect.objectContaining({ message: '覆盖已有变量时，请选择要覆盖的变量' })]))
})

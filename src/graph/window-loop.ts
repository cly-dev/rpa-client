import { NODE_CATALOG } from './catalog.ts'
import type { ForEachConfig, WorkflowGraph, WorkflowNode } from './types.ts'

export const DEFAULT_WINDOW_LOOP = { concurrency: 3, retryCount: 0, outputName: 'loopResults', collectVariables: [] } as const
export const MAX_WINDOW_LOOP_CONCURRENCY = 5

export function windowLoopConfigError(config: ForEachConfig): string | undefined {
  const windows = config.windowExecution
  if (!windows) return
  if (config.condition?.trim() || config.conditionClauses?.length) return '多窗口并行需要数组数据源。使用循环条件时，请选择串行执行。'
  if (config.collection.kind === 'literal' && !Array.isArray(config.collection.value)) return '多窗口并行的数据源必须是数组'
  if (!Number.isSafeInteger(config.maxItems) || config.maxItems < 1) return '多窗口并行的最大处理条数必须是正整数'
  if (!Number.isInteger(windows.concurrency) || windows.concurrency < 1 || windows.concurrency > MAX_WINDOW_LOOP_CONCURRENCY) return '并发窗口数必须是 1–5 的整数'
  if (!Number.isSafeInteger(windows.retryCount) || windows.retryCount < 0) return '整轮重试次数必须是非负整数'
  const reserved = ['item', 'index', 'currentItem', 'currentIndex', 'successCount', 'failureCount', config.itemVar.trim(), config.indexVar.trim(), ...(config.declaredVariables ?? [])]
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(windows.outputName) || /^(?:successCount|failureCount)_/.test(windows.outputName) || reserved.includes(windows.outputName) || Object.hasOwn(Object.prototype, windows.outputName)) {
    return '请为多窗口汇总填写有效且不与循环变量冲突的名称'
  }
  if (windows.collectVariables.some(name => !/^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*|\[\d+\])*$/.test(name))) return '请为汇总字段填写有效的变量路径'
}

function outgoingPorts(node: WorkflowNode): readonly string[] {
  if (node.config.type === 'switch') return [...node.config.cases.map((_, index) => `case-${index}`), 'else']
  if (node.config.type === 'image-recognition') return [...node.config.cases.map(item => `case-${item.id}`), 'else']
  return NODE_CATALOG[node.type].flowOutputs.map(port => port.name)
}

function needsSelector(selector: string | { readonly value: string } | undefined): boolean {
  return (typeof selector === 'string' ? selector : selector?.value ?? '').trim().length > 0
}

function pageUse(node: WorkflowNode): 'open' | 'use' | undefined {
  const config = node.config
  if (config.type === 'start' || config.type === 'open-page') return config.url.trim() ? 'open' : undefined
  if (config.type === 'page-action') {
    for (const step of config.steps) {
      if (step.type === 'open' && step.url.trim()) return 'open'
      if (step.type !== 'wait' || needsSelector(step.selector)) return 'use'
    }
    return undefined
  }
  const needsPage = ['click', 'type', 'extract', 'list-row-action', 'file-download', 'api-listen'].includes(config.type)
    || config.type === 'wait' && config.mode !== 'duration' && needsSelector(config.selector)
    || config.type === 'condition' && (config.mode === 'element' || config.mode === 'url')
  return needsPage ? 'use' : undefined
}

/** An approval retains its window when any decision path needs the current page. */
export function approvalsRequiringCurrentPage(body: WorkflowGraph): ReadonlySet<string> {
  const nodes = new Map(body.nodes.map(node => [node.id, node]))
  const outgoing = new Map<string, string[]>()
  for (const edge of body.edges) {
    const targets = outgoing.get(edge.sourceNodeId) ?? []
    targets.push(edge.targetNodeId)
    outgoing.set(edge.sourceNodeId, targets)
  }
  const approvals = new Set<string>()
  for (const approval of body.nodes) {
    if (approval.config.type !== 'approval' || approval.config.executionMode === 'blocking') continue
    const queue = [...(outgoing.get(approval.id) ?? [])]
    const seen = new Set<string>()
    while (queue.length) {
      const id = queue.pop()!
      if (seen.has(id)) continue
      seen.add(id)
      const node = nodes.get(id)!
      if (node.type === 'continue-loop') continue
      const use = pageUse(node)
      if (use === 'open') continue
      if (use === 'use') {
        approvals.add(approval.id)
        break
      }
      queue.push(...(outgoing.get(node.id) ?? []))
    }
  }
  return approvals
}

/** Restrict each iteration to the paths owned by the loop's body exit. */
export function windowLoopBody(graph: WorkflowGraph, loopId: string): WorkflowGraph {
  const byId = new Map(graph.nodes.map(node => [node.id, node]))
  const outgoing = new Map<string, WorkflowGraph['edges'][number][]>()
  for (const edge of graph.edges) {
    const edges = outgoing.get(edge.sourceNodeId) ?? []
    edges.push(edge)
    outgoing.set(edge.sourceNodeId, edges)
  }
  const body = outgoing.get(loopId)?.find(edge => edge.sourcePort === 'body')
  const done = outgoing.get(loopId)?.find(edge => edge.sourcePort === 'done')
  if (!body || !done) throw new Error('多窗口循环需要连接「循环体」和「完成」出口')

  const visiting = new Set<string>()
  const visited = new Set<string>()
  const visit = (id: string): void => {
    const node = byId.get(id)
    if (!node || id === loopId || id === done.targetNodeId || node.type === 'end') throw new Error('多窗口循环体的每条路径都必须到达「本次循环结束」')
    if (visiting.has(id)) throw new Error(`多窗口循环体在节点「${node.name}」形成回路，请连接「本次循环结束」`)
    if (visited.has(id)) return
    if (node.type === 'for-each' || node.type === 'parallel-tasks') {
      throw new Error(`多窗口循环体中的「${node.name}」需要使用串行循环`)
    }
    visiting.add(id)
    if (node.type !== 'continue-loop') {
      const edges = outgoing.get(id) ?? []
      const ports = outgoingPorts(node)
      if (ports.length === 0 || ports.some(port => edges.filter(edge => edge.sourcePort === port).length !== 1)
        || edges.some(edge => !ports.includes(edge.sourcePort))) {
        throw new Error(`多窗口循环体中的「${node.name}」有未接通或重复的出口`)
      }
      for (const edge of edges) visit(edge.targetNodeId)
    }
    visiting.delete(id)
    visited.add(id)
  }
  visit(body.targetNodeId)
  if (graph.edges.some(edge => visited.has(edge.targetNodeId) && !visited.has(edge.sourceNodeId) && edge !== body)) {
    throw new Error('多窗口循环体的节点只能从该循环的「循环体」出口进入')
  }
  return {
    ...graph,
    entryNodeId: body.targetNodeId,
    nodes: graph.nodes.filter(node => visited.has(node.id)),
    edges: graph.edges.filter(edge => visited.has(edge.sourceNodeId) && visited.has(edge.targetNodeId)),
  }
}

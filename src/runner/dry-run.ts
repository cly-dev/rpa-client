import { isAiElementExtractMode } from '@graph/element-extraction.ts'
import { taskOutputMappings } from '@graph/parallel-tasks.ts'
import { approvalOutputName } from '../graph/approval-outputs.ts'
import { reviewOutputs } from '../graph/approval-review.ts'
import { NODE_CATALOG } from '@graph/catalog.ts'
import type { ElementLocator, JsonValue, NodeOutputs, WorkflowGraph, WorkflowNode } from '@graph/types.ts'
import { asText, resolveBinding, walkJsonPath, walkPath } from './bindings.ts'
import { walkGraph, type RunHandlers, type RunState, type StepResult } from './walk.ts'
import { expandSubflows } from '@graph/expand-subflows.ts'
import { workflowNeedsStartUrl } from './page-requirement.ts'
import { initialContextValues } from './context.ts'
import { windowLoopBody, windowLoopConfigError } from '@graph/window-loop.ts'
import { findSwitchCaseIndex } from '@graph/switch-cases.ts'
import { loopIterationTotal } from './loop.ts'

export type { RunHandlers as DryRunHandlers, RunLogLine, RunState, RunState as DryRunState } from './walk.ts'

function dryAgentValue(type: 'string' | 'number' | 'boolean' | 'object' | 'array'): import('@graph/types.ts').JsonValue {
  if (type === 'number') return 0
  if (type === 'boolean') return false
  if (type === 'object') return { dryRun: true }
  if (type === 'array') return []
  return '（试运行）Agent 结构化输出'
}

function selectorText(selector: string | ElementLocator): string {
  return typeof selector === 'string' ? selector : selector.value
}

function dryStep(
  node: WorkflowNode,
  outputs: Readonly<Record<string, NodeOutputs>>,
  loops: Map<string, { index: number; total: number }>,
): StepResult {
  if (node.config.type === 'parallel-tasks') {
    const config = node.config
    return {message:`并行任务试运行：模拟 ${config.tasks.length} 个任务汇合，不执行真实任务`,outputs:{
      [config.outputName]:{kind:'parallel-tasks',dryRun:true,status:'succeeded',completed:config.tasks.length,total:config.tasks.length,tasks:Object.fromEntries(config.tasks.map(task=>[task.id,{name:task.name,status:'succeeded',outputs:{}}]))},
      ...Object.fromEntries(config.tasks.flatMap(task=>taskOutputMappings(task).map(mapping=>[mapping.name,null]))),
    }}
  }
  if (node.config.type === 'call-subflow') {
    const name = /^调用 (.+) v\d+$/.exec(node.name)?.[1] ?? node.config.workflowId
    return { message: `进入子流程「${name}」（ID：${node.config.workflowId}，版本：${node.config.workflowVersion === undefined ? '未指定' : `v${node.config.workflowVersion}`}，试运行）` }
  }
  if (node.config.type === 'for-each') {
    const collection = resolveBinding(outputs, node.config.collection)
    const items = Array.isArray(collection) ? collection : []
    const state = loops.get(node.id) ?? { index: 0, total: loopIterationTotal(node.config, items.length) }
    if (state.index >= state.total) {
      loops.delete(node.id)
      return { message: `循环试运行完成，共处理 ${state.total} 项`, branch: 'done' }
    }
    const index = state.index
    const item = items[index] ?? null
    loops.set(node.id, { index: index + 1, total: state.total })
    return {
      message: `试运行第 ${index + 1}/${state.total} 项`,
      branch: 'body',
      outputs: { item, index, [node.config.itemVar || 'item']: item, [node.config.indexVar || 'index']: index },
    }
  }
  if (node.config.type === 'agent') {
    const outputs = node.config.outputs ?? []
    const result = Object.fromEntries(outputs.map(output => [output.name, dryAgentValue(output.valueType)]))
    return { message: `Agent 试运行产出 ${outputs.length} 个结构化字段`, outputs: result }
  }
  if (node.config.type === 'image-recognition') {
    return { message: '图片识别仅在真实运行时调用视觉模型；试运行进入否则分支', branch: 'else', outputs: { [node.config.outputName || 'imageResult']: { branch: 'else', label: '否则', reason: '试运行未调用视觉模型' } } }
  }
  if (node.config.type === 'approval') {
    const content = node.config.content ? resolveBinding(outputs, node.config.content) : undefined
    return { message: '人工审批（试运行自动通过）', branch: 'approved', outputs: { ...reviewOutputs(content === undefined ? undefined : { content, plainText: typeof content === 'string' ? content : JSON.stringify(content, null, 2), modified: false, comment: '' }, approvalOutputName(node.config)), approved: true, decision: 'approved', comment: '', approverName: '试运行', decidedAt: new Date().toISOString() } }
  }
  if (node.config.type === 'extract') {
    const config = node.config
    if (isAiElementExtractMode(config.mode)) {
      const sample = Object.fromEntries((config.ai?.fields ?? []).map(field => [field.trim(), '']))
      return { message: 'AI 元素提取试运行（未读取网页或调用模型）', outputs: { [config.outputName || 'text']: sample } }
    }
    return { message: `${NODE_CATALOG[node.type].title} → ${config.outputName || 'text'}（未操作网页）`, outputs: { [config.outputName || 'text']: '（试运行）示例文本' } }
  }
  if (node.config.type === 'list-row-action') {
    const source = walkPath(resolveBinding(outputs, node.config.source), node.config.sourcePath)
    const count = Array.isArray(source) ? source.length : 0
    return { message: `列表行操作试运行：目标数据 ${count} 条（未操作网页）`, outputs: { [node.config.outputName || 'listOperationResult']: { targetDataCount: count, dryRun: true } } }
  }
  if (node.config.type === 'file-download') return { message: '文件下载试运行（未点击按钮，未生成真实文件）', outputs: { [node.config.outputName || 'downloadedFile']: null } }
  if (node.config.type === 'open-page') {
    return { message: `打开 ${node.config.url || '（空 URL）'}（试运行）`, outputs: { url: node.config.url } }
  }
  if (node.config.type === 'type') {
    const text = walkPath(resolveBinding(outputs, node.config.text), node.config.path)
    return { message: `向元素输入 ${String(text).length} 字（内容不记录，试运行）` }
  }
  if (node.config.type === 'click') {
    return { message: `点击 ${selectorText(node.config.selector) || '（空选择器）'}（试运行）` }
  }
  if (node.config.type === 'wait') {
    const selector = selectorText(node.config.selector)
    const extra = selector.trim() === '' ? `${node.config.ms}ms` : `选择器 ${selector}`
    return { message: `等待 ${extra}（试运行）` }
  }
  if (node.config.type === 'condition') {
    if (node.config.mode === 'ai') return { message: 'AI 条件判断仅在真实运行时调用模型；试运行进入否则分支', branch: 'else' }
    if (node.config.clauses !== undefined && node.config.clauses.length > 0) {
      const results = node.config.clauses.map(clause => {
        const actual = walkJsonPath(resolveBinding(outputs, clause.binding), clause.path ?? '')
        const expected = clause.value ?? ''
        if (clause.operator === 'isEmpty') return actual === null || actual === '' || (Array.isArray(actual) && actual.length === 0)
        if (clause.operator === 'isNotEmpty') return !(actual === null || actual === '' || (Array.isArray(actual) && actual.length === 0))
        if (clause.operator === 'contains') return asText(actual).includes(String(expected))
        if (clause.operator === 'notEquals') return typeof expected === 'boolean' ? actual !== expected : actual !== expected && asText(actual) !== String(expected)
        if (clause.operator === 'greaterThan') return Number(asText(actual)) > Number(expected)
        if (clause.operator === 'lessThan') return Number(asText(actual)) < Number(expected)
        return typeof expected === 'boolean' ? actual === expected : actual === expected || asText(actual) === String(expected)
      })
      const matched = node.config.logic === 'or' ? results.some(Boolean) : results.every(Boolean)
      return { message: matched ? '多条件判断满足（试运行）' : '多条件判断不满足（试运行）', branch: matched ? 'matched' : 'else' }
    }
    const value = walkPath(resolveBinding(outputs, node.config.left), node.config.path)
    const matched = value === node.config.equals
    return {
      message: matched ? `走匹配分支（${value}）` : `走否则分支（${value}）`,
      branch: matched ? 'matched' : 'else',
    }
  }
  if (node.config.type === 'switch') {
    if (node.config.mode === 'ai') {
      const reasonOutputName = node.config.reasonOutputName?.trim() || 'reason'
      return { message: 'AI 场景判断仅在真实运行时调用模型；试运行进入否则分支', branch: 'else', outputs: { [reasonOutputName]: '试运行未调用 AI 模型' } }
    }
    const value = walkJsonPath(resolveBinding(outputs, node.config.left), node.config.path)
    const index = findSwitchCaseIndex(node.config, value)
    return { message: index >= 0 ? `走分支 ${index + 1}（${value}）（试运行）` : `走否则分支（${value}）（试运行）`, branch: index >= 0 ? `case-${index}` : 'else' }
  }
  return { message: `${NODE_CATALOG[node.type].title}（试运行）` }
}

/**
 * Walk the saved graph without a browser. Nodes emit fixed sample outputs.
 * @param graph - current editor graph.
 * @param handlers - UI progress hooks.
 */
export async function runDry(graph: WorkflowGraph, handlers: RunHandlers, subflows: readonly WorkflowGraph[] = []): Promise<RunState> {
  const expanded = expandSubflows(graph, subflows)
  if (workflowNeedsStartUrl([expanded])) {
    throw new Error('流程和子流程都没有配置开始 URL；请在开始节点填写一个初始地址')
  }
  const loops = new Map<string, { index: number; total: number }>()
  return walkGraph(expanded, handlers, async (node, outputs) => {
    if (node.config.type !== 'for-each' || !node.config.windowExecution) return dryStep(node, outputs, loops)
    const config = node.config
    const windows = node.config.windowExecution
    const error = windowLoopConfigError(config)
    if (error) throw new Error(error)
    const body = windowLoopBody(expanded, node.id)
    const variables = Object.assign(initialContextValues(expanded.context?.variables), ...Object.values(outputs))
    const binding = config.collection
    const value = binding.kind === 'variable' ? walkJsonPath(variables, binding.name)
      : binding.kind === 'workflow-input' ? initialContextValues(expanded.context?.inputs)[binding.name]
      : resolveBinding(outputs, binding)
    const items = Array.isArray(value) ? value.slice(0, config.maxItems) : []
    const results: JsonValue[] = []
    const logs: string[] = []
    let failed = 0
    for (const [index, item] of items.entries()) {
      const itemOutputs = { item, index, [config.itemVar || 'item']: item, [config.indexVar || 'index']: index, ...Object.fromEntries((config.declaredVariables ?? []).map(name => [name, walkJsonPath(item, name)])) }
      const initialOutputs = { ...outputs, [node.id]: itemOutputs }
      const state = await walkGraph(body, { wait: handlers.wait, onUpdate: () => undefined }, async (step, current) => dryStep(step, current, loops), { initialOutputs, finishIteration: true })
      const status = state.status === 'succeeded' ? 'succeeded' : 'failed'
      const iterationValues = Object.assign({}, variables, { currentItem: item, currentIndex: index }, ...Object.values(state.outputs))
      results.push({ index, status, attempts: 1, outputs: Object.fromEntries(windows.collectVariables.map(path => [path, walkJsonPath(iterationValues, path)])) })
      logs.push(...state.logs.map(line => `第 ${index + 1} 轮 / ${line.nodeName}：${line.message}`))
      if (status === 'failed') failed += 1
      if (status === 'failed' && config.onItemError === 'stop') break
    }
    const succeeded = results.length - failed
    for (let index = results.length; index < items.length; index += 1) results.push({ index, status: 'skipped', attempts: 0, outputs: {} })
    const outcome = failed > 0 && config.onItemError === 'stop' ? { halt: 'failed' as const } : { branch: 'done' }
    return { ...outcome, message: `多窗口循环试运行：模拟 ${items.length} 项，并发上限 ${windows.concurrency}`, logs,
      outputs: { [windows.outputName]: results, successCount: succeeded, failureCount: failed } }
  })
}

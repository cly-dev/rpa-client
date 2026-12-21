import { sharedSubflowGraphs } from './subflow-variables.ts'
import { nodeOutputDefinitions, nodeDeclaredVariables, nodeVariableNames } from '@graph/workflow-variables.ts'
import { useEffect, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { NODE_CATALOG } from '@graph/catalog.ts'
import type { JsonValue, NodeOutputs, WorkflowGraph, WorkflowNode } from '@graph/types.ts'
import { copyTextToClipboard } from './clipboard.ts'

export function serializeAllVariables(graph: WorkflowGraph, outputs?: Readonly<Record<string, NodeOutputs>>, runtimeInputs?: Readonly<Record<string, JsonValue>>, runtimeVariables?: Readonly<Record<string, JsonValue>>, page?: { readonly url: string; readonly title?: string }): string {
  const inputs = Object.fromEntries((graph.context?.inputs ?? []).map(input => [input.name, runtimeInputs?.[input.name] ?? input.defaultValue ?? null]))
  const configuredVariables = Object.fromEntries([...(graph.context?.variables ?? []).map(variable => [variable.name, runtimeVariables?.[variable.name] ?? variable.defaultValue ?? null]), ...graph.nodes.flatMap(node => nodeDeclaredVariables(node).map(item => [item.name, runtimeVariables?.[item.name] ?? outputs?.[node.id]?.[nodeOutputDefinitions(node).find(port => port.variableName === item.name)?.name ?? ''] ?? null]))])
  const nodeOutputs = graph.nodes
    .filter(node => outputs?.[node.id] !== undefined)
    .map(node => ({ nodeId: node.id, nodeName: node.name, values: outputs?.[node.id] ?? {} }))
  return JSON.stringify({
    inputs: { ...inputs, ...(runtimeInputs ?? {}) },
    variables: { ...configuredVariables, ...(runtimeVariables ?? {}) },
    nodeOutputs,
    page: { url: page?.url ?? '', title: page?.title ?? '' },
  }, (_key, value: unknown) => value === undefined ? null : value, 2)
}

export function VariablesPanel({ graph, extraVariables = [], subflows = [], outputs, inputs: runtimeInputs, variables: runtimeVariables, page }: { graph: WorkflowGraph; extraVariables?: readonly string[]; subflows?: readonly WorkflowGraph[]; outputs?: Readonly<Record<string, NodeOutputs>>; inputs?: Readonly<Record<string, JsonValue>>; variables?: Readonly<Record<string, JsonValue>>; page?: { readonly url: string; readonly title?: string } }): ReactNode {
  const [collapsed, setCollapsed] = useState(true)
  const [query, setQuery] = useState('')
  const [scope, setScope] = useState('全部')
  const [copyStatus, setCopyStatus] = useState<'idle' | 'copied' | 'failed'>('idle')
  const globalVariables = graph.context?.variables ?? []
  const declared = [...graph.nodes.flatMap(nodeDeclaredVariables),...extraVariables.map(name=>({name,type:'上游变量'}))]
  const globals = [...new Map([...globalVariables, ...declared].map(item => [item.name, { ...item, value: runtimeVariables?.[item.name] }])).values()]
  const inputs = graph.context?.inputs ?? []
  const grouped = groupNodeVariables(graph.nodes, outputs, runtimeVariables, globals.map(item => item.name))
  const special = graph.nodes.filter(node => node.type === 'for-each').flatMap(node => [
    { path: `failureCount_${node.id}`, type: `${node.name} · 失败轮数` },
    { path: `successCount_${node.id}`, type: `${node.name} · 成功轮数` },
  ])
  const knownRuntimeNames = new Set([
    ...globals.map(item => item.name),
    ...graph.nodes.flatMap(node => nodeOutputDefinitions(node).map(item => item.variableName ?? item.name)),
    ...special.map(item => item.path),
    'successCount', 'failureCount', 'currentItem', 'currentIndex',
  ])
  const subflowNames = new Set(sharedSubflowGraphs(graph, subflows).flatMap(subflow => [
    ...(subflow.context?.variables ?? []).map(item => item.name),
    ...subflow.nodes.flatMap(nodeVariableNames),
  ]).filter(Boolean))
  const subflowItems = [...subflowNames]
    .filter(name => !knownRuntimeNames.has(name))
    .map(name => ({ path: `variables.${name}`, type: '子流程变量', value: runtimeVariables?.[name] }))
  const runtimeOnly = Object.entries(runtimeVariables ?? {})
    .filter(([name]) => !knownRuntimeNames.has(name) && !subflowNames.has(name) && !/^(successCount|failureCount)(_|$)/.test(name))
    .map(([name, value]) => ({ path: `variables.${name}`, type: '运行时变量', value }))
  const groups = [{ title: '流程输入', items: inputs.map(item => ({ path: `inputs.${item.name}`, type: item.type, value: runtimeInputs?.[item.name] })) }, { title: '全局变量', items: globals.map(item => ({ path: `variables.${item.name}`, type: item.type, value: item.value })) }, ...grouped.map(group => ({ title: `${group.title}变量`, items: group.items })), ...(subflowItems.length ? [{ title: '子流程变量', items: subflowItems }] : []), ...(runtimeOnly.length ? [{ title: '运行时变量', items: runtimeOnly }] : []), ...(special.length ? [{ title: '循环计数', items: special.map(item => ({ ...item, value: runtimeVariables?.[item.path] })) }] : []), { title: '页面环境', items: [{ path: 'page.url', type: 'string（只读）', value: page?.url }, { path: 'page.title', type: 'string（只读）', value: page?.title }] }];
  const visibleGroups = groups.map(group => ({ ...group, items: group.items.filter(item => `${item.path} ${item.type}`.toLowerCase().includes(query.trim().toLowerCase()) && (scope === '全部' || group.title.includes(scope))) })).filter(group => group.items.length > 0);
  const updateQuery = (value: string): void => { setQuery(value) }
  const clearSearch = (): void => { setQuery(''); setScope('全部') }
  return <aside className={`variables-panel${collapsed ? ' is-collapsed' : ''}`}>{collapsed ? <button type="button" className="variables-toggle variables-icon-button" aria-label="展开变量面板" onClick={() => { setCollapsed(false) }}>ƒx</button> : <><button type="button" className="variables-toggle" aria-label="收起变量面板" onClick={() => { setCollapsed(true) }}>‹</button><div className="variables-panel-heading"><h2>变量</h2><div className="variables-panel-actions"><span>{visibleGroups.reduce((count, group) => count + group.items.length, 0)}</span><button type="button" onClick={() => { void copyTextToClipboard(serializeAllVariables(graph, outputs, runtimeInputs, runtimeVariables, page)).then(() => { setCopyStatus('copied') }).catch(() => { setCopyStatus('failed') }) }}>{copyStatus === 'copied' ? '已复制' : copyStatus === 'failed' ? '复制失败' : '复制全部变量'}</button></div></div><label className={`variables-search-wrap${query ? ' has-query' : ''}`}><span aria-hidden="true">⌕</span><input className="variables-search" aria-label="搜索变量" placeholder="搜索变量名或路径" value={query} onChange={event => { updateQuery(event.target.value) }} />{query ? <button type="button" aria-label="清空搜索" onClick={clearSearch}>×</button> : <kbd>⌘ K</kbd>}</label><div className="variables-filters">{['全部', '流程输入', '全局变量', '子流程', '运行时'].map(item => <button className={scope === item ? 'active' : ''} key={item} onClick={() => { setScope(item) }}>{item}</button>)}</div><p>点击变量查看完整值</p>{visibleGroups.length ? visibleGroups.map(group => <VariableGroup key={group.title} title={group.title} forceOpen={!!query} items={group.items} />) : <div className="variables-empty">没有匹配的变量</div>}</>}</aside>
}

export function groupNodeVariables(nodes: readonly WorkflowNode[], outputs?: Readonly<Record<string, NodeOutputs>>, runtimeVariables?: Readonly<Record<string, JsonValue>>, excludedNames: readonly string[] = []): { type: string; title: string; items: { path: string; type: string; value?: unknown }[] }[] {
  type Item = { path: string; type: string; value?: unknown }
  const groups = new Map<string, { title: string; items: Item[] }>()
  const shared = new Map<string, Item>()
  const excluded = new Set(excludedNames)
  for (const node of nodes) {
    const current = groups.get(node.id) ?? { title: node.name || NODE_CATALOG[node.type].title, items: [] }
    for (const output of nodeOutputDefinitions(node)) {
      const name = output.variableName
      if (name && excluded.has(name)) continue
      const hasRuntimeValue = !!name && runtimeVariables !== undefined && Object.prototype.hasOwnProperty.call(runtimeVariables, name)
      const snapshot = outputs?.[node.id]?.[output.name]
      const value = hasRuntimeValue ? runtimeVariables![name!] : snapshot
      const item: Item = { path: name ? `variables.${name}` : `nodes.${node.id}.${output.name}`, type: output.type, value }
      const existing = name ? shared.get(name) : undefined
      if (existing) {
        if (hasRuntimeValue || snapshot !== undefined) existing.value = value
        continue
      }
      current.items.push(item)
      if (name) shared.set(name, item)
    }
    groups.set(node.id, current)
  }
  return [...groups.entries()].map(([nodeId, group]) => ({ type: nodeId, ...group })).filter(group => group.items.length > 0)
}

function VariableGroup({ title, items, forceOpen = false, variant }: { title: string; items: { path: string; type: string; value?: unknown }[]; forceOpen?: boolean; variant?: 'special' }): ReactNode {
  const [open, setOpen] = useState(forceOpen)
  const [selected, setSelected] = useState<{ path: string; type: string; value?: unknown }>()
  useEffect(() => { if (forceOpen) setOpen(true) }, [forceOpen])
  return <><section className={`variables-group${open ? ' is-open' : ''}${variant === 'special' ? ' variables-group-special' : ''}`}><button type="button" className="variables-group-header" aria-expanded={open} onClick={() => { setOpen(value => !value) }}><span>{title}</span><small>{items.length}</small><b>{open ? '−' : '+'}</b></button>{open ? (items.length === 0 ? <span className="variables-empty">暂无变量</span> : items.map((item, index) => <button type="button" className="variable-item" key={`${item.path}-${index}`} onClick={() => { setSelected(item) }}><div className="variable-item-top"><span title={item.path}>{variableLabel(item.path)}</span><small>{item.type}</small></div><code title={preview(item.value)}>{item.value === undefined ? '等待运行值' : preview(item.value)}</code></button>)) : null}</section>{selected !== undefined ? createPortal(<div className="variable-modal-backdrop" role="presentation" onClick={() => { setSelected(undefined) }}><section className="variable-modal" role="dialog" aria-modal="true" aria-label={`变量 ${selected.path}`} onClick={event => { event.stopPropagation() }}><header><div><strong>{selected.path}</strong><small>{selected.type}</small></div><button type="button" onClick={() => { setSelected(undefined) }}>关闭</button></header><pre>{selected.value === undefined ? '暂无运行值' : JSON.stringify(selected.value, (_key, value: unknown) => typeof value === 'string' && value.length > 16000 ? `${value.slice(0, 200)}…（长文本/图片数据已省略）` : value, 2)}</pre></section></div>, document.body) : null}</>
}

function preview(value: unknown): string {
  if (typeof value === 'string') return value === '' ? '（空字符串）' : value.length > 58 ? `${value.slice(0, 55)}…` : value
  if (value === null) return 'null'
  if (value === undefined) return '等待运行值'
  const text = typeof value === 'object' ? JSON.stringify(value, (_key, item: unknown) => typeof item === 'string' && item.length > 16000 ? '[长文本/图片数据]' : item) : String(value)
  return text.length > 58 ? `${text.slice(0, 55)}…` : text
}

function variableLabel(path: string): string {
  const parts = path.split('.')
  return parts.at(-1) ?? path
}

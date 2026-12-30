import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import { Background, Controls, MarkerType, ReactFlow, ViewportPortal, type Edge, type NodeChange } from '@xyflow/react'
import { NODE_CATALOG } from '@graph/catalog.ts'
import type { WorkflowContextVariable, WorkflowGraph, WorkflowNode } from '@graph/types.ts'
import { getWorkflowRevision, RPA_SERVICE_URL } from '../workflow-api.ts'
import { copyTextToClipboard } from './clipboard.ts'
import { FlowNode } from './FlowNode.tsx'
import { recordNodeMeasurements, toFlowNodes, type NodeSize } from './flow-nodes.ts'
import { loopRegions } from './loop-regions.ts'

type PublishedSnapshot = { workflowId: string; version: number }
type Location = { source: PublishedSnapshot | WorkflowGraph; label: string }
type SnapshotState = { status: 'loading' } | { status: 'loaded'; graph: WorkflowGraph } | { status: 'error'; message: string }

const nodeTypes = { studio: FlowNode }

export function WorkflowRevisionPreview({ workflowId, version }: PublishedSnapshot): ReactNode {
  const [path, setPath] = useState<Location[]>([{ source: { workflowId, version }, label: `v${version}` }])
  const location = path[path.length - 1]!

  return <div className="workflow-revision-preview">
    {path.length > 1 ? <nav className="workflow-revision-path" aria-label="历史流程位置">
      <button type="button" onClick={() => setPath(current => current.slice(0, -1))}>← 返回上一级</button>
      <span>{path.map(item => item.label).join(' / ')}</span>
    </nav> : null}
    <SnapshotContent key={path.length} source={location.source} onOpen={next => setPath(current => [...current, next])} />
  </div>
}

function SnapshotContent({ source, onOpen }: { source: Location['source']; onOpen: (location: Location) => void }): ReactNode {
  const [snapshot, setSnapshot] = useState<SnapshotState>({ status: 'loading' })
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    if ('nodes' in source) return
    let active = true
    void getWorkflowRevision(RPA_SERVICE_URL, source.workflowId, source.version).then(result => {
      if (!active) return
      if (result.stage !== 'published' || result.version !== source.version || !Array.isArray(result.graph?.nodes) || !Array.isArray(result.graph?.edges)) {
        throw new Error(`v${source.version} 没有可查看的已发布流程`)
      }
      setSnapshot({ status: 'loaded', graph: result.graph })
    }).catch((error: unknown) => {
      if (active) setSnapshot({ status: 'error', message: error instanceof Error ? error.message : '读取历史流程失败' })
    })
    return () => { active = false }
  }, [source, attempt])

  if ('nodes' in source) return <RevisionCanvas graph={source} onOpen={onOpen} />
  if (snapshot.status === 'loaded') return <RevisionCanvas graph={snapshot.graph} onOpen={onOpen} />
  return <div className="execution-dialog-body">
    {snapshot.status === 'loading' ? <p role="status">正在读取 v{source.version} 的流程…</p> : <div>
      <p className="execution-error" role="alert">{snapshot.message}</p>
      <button type="button" className="workflow-version-retry" onClick={() => {
        setSnapshot({ status: 'loading' })
        setAttempt(current => current + 1)
      }}>重试</button>
    </div>}
  </div>
}

function RevisionCanvas({ graph, onOpen }: { graph: WorkflowGraph; onOpen: (location: Location) => void }): ReactNode {
  const [selectedId, setSelectedId] = useState<string>()
  const [measured, setMeasured] = useState(() => new Map<string, NodeSize>())
  const nodes = useMemo(() => toFlowNodes(graph, {}, selectedId, undefined, measured), [graph, selectedId, measured])
  const edges = useMemo<Edge[]>(() => graph.edges.map(edge => ({
    id: edge.id,
    source: edge.sourceNodeId,
    sourceHandle: edge.sourcePort,
    target: edge.targetNodeId,
    markerEnd: { type: MarkerType.ArrowClosed, color: '#94a3b8', width: 14, height: 14 },
  })), [graph])
  const regions = useMemo(() => loopRegions(graph, measured), [graph, measured])
  const selected = graph.nodes.find(node => node.id === selectedId)
  const measure = useCallback((changes: NodeChange[]): void => {
    setMeasured(current => {
      const next = new Map(current)
      return recordNodeMeasurements(changes, next) ? next : current
    })
  }, [])
  const inputs = graph.context?.inputs ?? []
  const variables = graph.context?.variables ?? []
  const maskDefault = (item: WorkflowContextVariable): WorkflowContextVariable => item.secret && item.defaultValue != null ? { ...item, defaultValue: '已隐藏' } : item

  return <div className="workflow-revision-content">
    <div className="canvas-shell" aria-label="历史流程画布">
      <ReactFlow nodes={nodes} edges={edges} nodeTypes={nodeTypes} fitView minZoom={0.04}
        nodesDraggable={false} nodesConnectable={false} edgesReconnectable={false} edgesFocusable={false}
        deleteKeyCode={null} onNodeClick={(_, node) => setSelectedId(node.id)} onPaneClick={() => setSelectedId(undefined)} onNodesChange={measure}>
        <Background gap={18} size={1} />
        <ViewportPortal>{regions.map(region => <div className="canvas-loop-region" key={region.id}
          style={{ left: region.x, top: region.y, width: region.width, height: region.height }}><span>循环体 · {region.name}</span></div>)}</ViewportPortal>
        <Controls showInteractive={false} />
      </ReactFlow>
    </div>
    <aside className="workflow-revision-inspector" aria-label="历史流程节点配置">
      <h3>{graph.name}</h3>
      <p>{graph.nodes.length} 个节点 · {graph.edges.length} 条连线</p>
      <label>查看节点 <select value={selectedId ?? ''} onChange={event => setSelectedId(event.target.value || undefined)}>
        <option value="">选择节点</option>
        {graph.nodes.map(node => <option value={node.id} key={node.id}>{node.name} · {NODE_CATALOG[node.type].title}</option>)}
      </select></label>
      {selected === undefined ? <p>选择节点后可查看发布时的配置并复制 JSON。</p> : <RevisionNodeDetails key={selected.id} node={selected} onOpen={onOpen} />}
      {inputs.length > 0 || variables.length > 0 ? <details>
        <summary>流程输入和变量</summary>
        <pre>{JSON.stringify({ inputs: inputs.map(maskDefault), variables: variables.map(maskDefault) }, null, 2)}</pre>
      </details> : null}
    </aside>
  </div>
}

function RevisionNodeDetails({ node, onOpen }: { node: WorkflowNode; onOpen: (location: Location) => void }): ReactNode {
  const [copyStatus, setCopyStatus] = useState<'copying' | 'copied' | 'failed'>()
  const { config } = node
  const tasks = config.type === 'parallel-tasks' ? config.tasks : []
  const params = config.type === 'parallel-tasks' ? { ...config, tasks: tasks.map(({ graph: _graph, ...task }) => task) } : config
  const pinned = config.type === 'call-subflow' && config.workflowId && config.workflowVersion !== undefined
    ? { workflowId: config.workflowId, version: config.workflowVersion } : undefined

  return <>
    <div className="workflow-revision-node-heading">
      <h4>{node.name}</h4>
      <button type="button" disabled={copyStatus === 'copying'} onClick={async () => {
        setCopyStatus('copying')
        try {
          await copyTextToClipboard(JSON.stringify(node, null, 2))
          setCopyStatus('copied')
        } catch {
          setCopyStatus('failed')
        }
      }}>复制 JSON</button>
    </div>
    <div className="workflow-revision-copy-status" role="status">
      {copyStatus === 'copied' ? '已复制到剪贴板' : copyStatus === 'failed' ? '复制失败，请重试' : null}
    </div>
    {pinned ? <button type="button" onClick={() => onOpen({ source: pinned, label: `${node.name} v${pinned.version}` })}>查看引用的子流程 v{pinned.version}</button> : null}
    {tasks.map(({ graph, ...task }) => {
      const name = task.name || '未命名任务'
      if (graph !== undefined) return <button key={task.id} type="button" onClick={() => onOpen({ source: graph, label: name })}>查看并行任务 · {name}</button>
      if (!task.workflowId || task.workflowVersion === undefined) return null
      const source = { workflowId: task.workflowId, version: task.workflowVersion }
      return <button key={task.id} type="button" onClick={() => onOpen({ source, label: `${name} v${source.version}` })}>查看并行任务 · {name} v{source.version}</button>
    })}
    <details open><summary>节点参数</summary><pre>{JSON.stringify(params, null, 2)}</pre></details>
    {Object.keys(node.inputBindings ?? {}).length > 0 ? <details><summary>输入绑定</summary><pre>{JSON.stringify(node.inputBindings, null, 2)}</pre></details> : null}
    <details><summary>执行策略与通知</summary><pre>{JSON.stringify({ execution: node.execution, notifications: node.notifications }, null, 2)}</pre></details>
  </>
}

import type { WorkflowGraph, WorkflowLlmConfig } from '@graph/types.ts'

export function WorkflowRecoverySettings({ graph, models, onChange, onClose }: {
  graph: WorkflowGraph
  models: readonly WorkflowLlmConfig[]
  onChange: (patch: Pick<WorkflowGraph, 'aiRecovery' | 'aiRecoveryModelId'>) => void
  onClose: () => void
}) {
  const id = graph.aiRecoveryModelId ?? ''
  const enabled = graph.aiRecovery === true
  const defaultModel = models.find(model => model.enabled)
  const legacy = graph.aiRecovery === undefined && graph.nodes.some(node => (node.config.type === 'wait' || node.config.type === 'page-action') && node.config.aiRecovery === true)
  const selected = models.find(model => model.id === id)
  return <div className="execution-dialog-backdrop" role="presentation" onClick={onClose}>
    <section className="execution-dialog" role="dialog" aria-modal="true" aria-label="流程 AI 修正" onClick={event => event.stopPropagation()} onKeyDown={event => { if (event.key === 'Escape') onClose() }}>
      <header><div><h2>流程 AI 修正</h2><p>等待、抽取、页面操作和列表行操作发生可恢复的错误时，AI 会在当前步骤介入。</p></div><button type="button" aria-label="关闭" onClick={onClose}>×</button></header>
      <div className="execution-dialog-body">
        <label className="llm-switch"><input autoFocus type="checkbox" role="switch" checked={enabled} onChange={event => onChange({ aiRecovery: event.target.checked })} />流程失败时启用 AI 修正</label>
        {legacy ? <div className="page-retry-setting"><p>此流程仍有旧版节点修正设置。启用流程开关可统一应用到支持的节点。</p><button type="button" onClick={() => onChange({ aiRecovery: false })}>关闭旧版修正</button></div> : null}
        {enabled ? <label className="execution-input-field"><span>修正模型</span><select value={id} onChange={event => onChange({ aiRecoveryModelId: event.target.value || undefined })}>
          <option value="">{defaultModel ? `使用当前默认模型 · ${defaultModel.name}` : '使用当前默认模型'}</option>
          {id && !selected ? <option value={id} disabled>原模型不可用（{id}）</option> : null}
          {models.map(model => <option key={model.id} value={model.id} disabled={!model.enabled}>{model.name}{model.enabled ? '' : '（未启用）'}</option>)}
        </select></label> : null}
        {enabled && (id ? !selected?.enabled : !defaultModel) ? <p className="properties-hint" role="status">请选择一个已启用的模型，或先在工作台的 AI 配置中启用模型。</p> : null}
        <p className="properties-hint">修正会继续当前步骤。已发出的点击、上传或列表写入由原失败策略收尾。修改自动保存到草稿，发布后应用到执行中心。</p>
      </div>
      <footer><button type="button" className="workbench-primary" onClick={onClose}>完成</button></footer>
    </section>
  </div>
}

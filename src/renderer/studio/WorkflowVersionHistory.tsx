import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { listWorkflowRevisions, RPA_SERVICE_URL, type WorkflowRevisionItem } from '../workflow-api.ts'
import { WorkflowRevisionPreview } from './WorkflowRevisionPreview.tsx'

type HistoryState =
  | { status: 'loading' }
  | { status: 'loaded'; revisions: readonly WorkflowRevisionItem[] }
  | { status: 'error'; message: string }

export function WorkflowVersionHistory({ workflowId, workflowName, onClose }: {
  workflowId: string
  workflowName: string
  onClose: () => void
}): ReactNode {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const titleId = useId()
  const [history, setHistory] = useState<HistoryState>({ status: 'loading' })
  const [attempt, setAttempt] = useState(0)
  const [selectedVersion, setSelectedVersion] = useState<number>()
  const revisions = history.status === 'loaded' ? history.revisions : []

  useEffect(() => {
    const dialog = dialogRef.current
    if (dialog !== null && !dialog.open) dialog.showModal()
  }, [])

  useEffect(() => {
    let active = true
    void listWorkflowRevisions(RPA_SERVICE_URL, workflowId).then(({ items }) => {
      if (active) setHistory({ status: 'loaded', revisions: [...items].sort((a, b) => b.version - a.version) })
    }).catch((error: unknown) => {
      if (active) setHistory({ status: 'error', message: error instanceof Error ? error.message : '读取版本历史失败' })
    })
    return () => { active = false }
  }, [workflowId, attempt])

  const close = (): void => {
    dialogRef.current?.close()
    onClose()
  }

  return (
    <dialog ref={dialogRef} className={`execution-dialog workflow-version-history${selectedVersion === undefined ? '' : ' is-preview'}`} aria-labelledby={titleId}
      onCancel={event => { event.preventDefault(); close() }}
    >
      <header>
        <div><h2 id={titleId}>版本历史</h2><p>{workflowName}</p></div>
        <button type="button" aria-label="关闭版本历史" onClick={close}>×</button>
      </header>
      {selectedVersion !== undefined ? <>
        <div className="workflow-revision-toolbar">
          <button type="button" autoFocus onClick={() => setSelectedVersion(undefined)}>← 返回版本列表</button>
          <label>已发布版本 <select value={selectedVersion} onChange={event => setSelectedVersion(Number(event.target.value))}>
            {revisions.map(revision => <option key={revision.id} value={revision.version}>v{revision.version}</option>)}
          </select></label>
          <span>只读</span>
        </div>
        <WorkflowRevisionPreview key={selectedVersion} workflowId={workflowId} version={selectedVersion} />
      </> : <div className="execution-dialog-body" aria-busy={history.status === 'loading'}>
        {history.status === 'loading' ? <p role="status">正在读取已发布版本…</p> : null}
        {history.status === 'error' ? <div>
          <p className="execution-error" role="alert">{history.message}</p>
          <button type="button" className="workflow-version-retry" onClick={() => {
            setHistory({ status: 'loading' })
            setAttempt(current => current + 1)
          }}>重试</button>
        </div> : null}
        {history.status === 'loaded' ? history.revisions.length === 0 ? <p role="status">暂无已发布版本</p> : (
          <table className="workflow-version-table">
            <thead><tr><th scope="col">版本号</th><th scope="col">发布时间</th><th scope="col">发布人</th></tr></thead>
            <tbody>
              {history.revisions.map((revision, index) => (
                <tr key={revision.id}>
                  <th scope="row"><button type="button" aria-label={`查看 v${revision.version} 流程`} onClick={() => setSelectedVersion(revision.version)}>v{revision.version}</button>{index === 0 ? <small>最新发布</small> : null}</th>
                  <td><time dateTime={revision.createdAt}>{new Date(revision.createdAt).toLocaleString()}</time></td>
                  <td>{revision.publishedByName?.trim() || '未记录'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : null}
      </div>}
    </dialog>
  )
}

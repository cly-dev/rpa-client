import type { ReactNode } from 'react'
import type { RunState } from '@runner/walk.ts'
const LABELS:Record<string,string>={pending:'等待启动',running:'执行中','waiting-approval':'等待审批',succeeded:'已完成',failed:'失败'}
function record(value:unknown):value is Record<string,unknown>{return value!==null&&typeof value==='object'&&!Array.isArray(value)}
export function parallelProgressRows(run:RunState|undefined) {
  return Object.entries(run?.outputs??{}).flatMap(([nodeId,outputs])=>Object.values(outputs).flatMap(value=>{
    if(!record(value)||value.kind!=='parallel-tasks'||typeof value.total!=='number'||!record(value.tasks))return []
    const tasks=Object.entries(value.tasks).flatMap(([id,task])=>record(task)&&typeof task.name==='string'&&typeof task.status==='string'?[{id,name:task.name,status:task.status,error:typeof task.error==='string'?task.error:''}]:[])
    return tasks.length?[{nodeId,total:value.total,completed:typeof value.completed==='number'?value.completed:0,tasks}]:[]
  }))
}
export function ParallelTaskProgress({run}:{run:RunState|undefined}):ReactNode {
  const results=parallelProgressRows(run)
  if(!results.length)return null
  return <div className="parallel-run-progress" aria-label="并行任务进度">{results.map(result=><section key={result.nodeId}><header>并行任务 · 已完成 {result.completed}/{result.total}</header><ul>{result.tasks.map(task=><li key={task.id} data-status={task.status}><span title={task.error||task.name}>{task.name}{task.error?`：${task.error}`:''}</span><strong>{LABELS[task.status]??task.status}</strong></li>)}</ul></section>)}</div>
}

export function WindowLoopProgress({ run }: { run: RunState | undefined }): ReactNode {
  const loops = Object.entries(run?.windowLoops ?? {})
  if (!loops.length) return null
  return <div className="parallel-run-progress" aria-label="多窗口循环进度">{loops.map(([id, loop]) => <section key={id}>
    <header>{loop.nodeName} · {loop.total} 项</header>
    <ul>
      <li><span>执行中</span><strong>{loop.running}</strong></li>
      <li><span>待执行</span><strong>{loop.pending}</strong></li>
      {loop.waitingApproval > 0 ? <li><span>待审批</span><strong>{loop.waitingApproval}</strong></li> : null}
      <li data-status="succeeded"><span>成功</span><strong>{loop.succeeded}</strong></li>
      <li data-status="failed"><span>失败</span><strong>{loop.failed}</strong></li>
      {loop.skipped > 0 ? <li><span>未执行</span><strong>{loop.skipped}</strong></li> : null}
    </ul>
  </section>)}</div>
}

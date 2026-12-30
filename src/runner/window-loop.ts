import type { ApprovalDecision, ApprovalPrompt, ForEachConfig, JsonValue, WorkflowNode, WindowLoopConfig } from '@graph/types.ts'
import type { BrowserDriver } from './browser-run.ts'
import { walkJsonPath } from './bindings.ts'
import { assignVariable, resolveBindingInContext, type WorkflowContext } from './context.ts'
import { safeErrorMessage } from './error-message.ts'
import type { RunHandlers, RunLogLine, RunState, StepResult, WindowLoopProgress } from './walk.ts'

type ItemStatus = 'pending' | 'running' | 'waitingApproval' | 'succeeded' | 'failed' | 'skipped'
type ItemResult = { index: number; status: ItemStatus; attempts: number; outputs: Record<string, JsonValue>; approvalDecision?: string; error?: string }

function applyLoopVariables(context: WorkflowContext, config: ForEachConfig, item: JsonValue, index: number): void {
  assignVariable(context, config.itemVar.trim() || 'item', item)
  assignVariable(context, config.indexVar.trim() || 'index', index)
  assignVariable(context, 'currentItem', item)
  assignVariable(context, 'currentIndex', index)
  for (const name of config.declaredVariables ?? []) if (name.trim() !== '') assignVariable(context, name, walkJsonPath(item, name))
}

function iterationScope(base: WorkflowContext, state?: RunState): WorkflowContext {
  return {
    ...base,
    variables: { ...(state?.variables ?? base.variables) },
    outputs: { ...base.outputs, ...(state?.outputs ?? {}) },
    page: { ...base.page, ...(state?.page ?? {}) },
  }
}

export interface WindowIteration {
  readonly item: JsonValue
  readonly index: number
  readonly context: WorkflowContext
  readonly driver: BrowserDriver
  readonly controller: AbortController
  readonly resume?: { readonly prompt: ApprovalPrompt; readonly decision: ApprovalDecision }
  onApprovalDecision(decision: ApprovalDecision['decision']): void
  onUpdate(state: RunState): void
}

function windowSlots(limit: number): (resuming: boolean) => Promise<() => void> {
  let available = limit
  const waiting: Array<() => void> = []
  const approvals: Array<() => void> = []
  return async resuming => {
    if (available > 0) available -= 1
    else await new Promise<void>(resolve => { (resuming ? approvals : waiting).push(resolve) })
    return () => {
      const next = approvals.shift() ?? waiting.shift()
      if (next) next()
      else available += 1
    }
  }
}

async function waitForDecision(decision: Promise<ApprovalDecision>, signal: AbortSignal | undefined): Promise<ApprovalDecision> {
  if (!signal) return decision
  signal.throwIfAborted()
  const itemSignal = AbortSignal.any([signal])
  let cancel: (() => void) | undefined
  const cancelled = new Promise<never>((_, reject) => {
    cancel = () => reject(itemSignal.reason)
    itemSignal.addEventListener('abort', cancel, { once: true })
  })
  try { return await Promise.race([decision, cancelled]) }
  finally { if (cancel) itemSignal.removeEventListener('abort', cancel) }
}

export async function executeWindowLoop(
  node: WorkflowNode & { config: ForEachConfig & { windowExecution: WindowLoopConfig } },
  items: readonly JsonValue[],
  context: WorkflowContext,
  driver: BrowserDriver,
  signal: AbortSignal | undefined,
  runIteration: (iteration: WindowIteration) => Promise<RunState>,
  onProgress: (progress: WindowLoopProgress, logs: readonly RunLogLine[]) => void,
  stopAfterNodeId?: string,
  registerApproval?: RunHandlers['registerWindowApproval'],
  notificationValuesFor?: (nodeId: string, event: NonNullable<RunLogLine['notificationEvent']>, scope: WorkflowContext) => Readonly<Record<string, JsonValue>>,
): Promise<StepResult> {
  const windows = node.config.windowExecution
  const snapshot = structuredClone(context)
  const results: ItemResult[] = items.map((_, index) => ({ index, status: 'pending', attempts: 0, outputs: {} }))
  const scopes = new Map<number, WorkflowContext>()
  let counts: WindowLoopProgress = { nodeName: node.name, total: items.length, pending: items.length, running: 0, waitingApproval: 0, succeeded: 0, failed: 0, skipped: 0 }
  let stopDispatch = false
  let reachedTarget = false

  const report = (logs: readonly RunLogLine[] = []): void => {
    signal?.throwIfAborted()
    onProgress(counts, logs)
  }
  const updateStatus = (result: ItemResult, status: ItemStatus): void => {
    if (result.status === status) return
    counts = { ...counts, [result.status]: counts[result.status] - 1, [status]: counts[status] + 1 }
    result.status = status
  }
  const log = (message: string, failed = false, scope?: WorkflowContext): RunLogLine => {
    const notificationEvent = failed && node.notifications?.enabled !== false && node.notifications?.onFailure ? 'node.failed' as const : undefined
    return {
      at: Date.now(), nodeId: node.id, nodeName: node.name, message,
      ...(notificationEvent ? { notificationEvent } : {}),
      ...(notificationEvent && scope && notificationValuesFor ? { notificationValues: notificationValuesFor(node.id, notificationEvent, scope) } : {}),
    }
  }

  report()
  if (items.length > 0) {
    if (!driver.prepareLoopWindows) throw new Error('当前浏览器驱动不支持多窗口循环')
    const open = await driver.prepareLoopWindows()
    signal?.throwIfAborted()
    const acquire = windowSlots(stopAfterNodeId ? 1 : windows.concurrency)
    const runItem = async (result: ItemResult): Promise<void> => {
      const prefix = `第 ${result.index + 1}/${items.length} 轮`
      let approvalReached = false
      let replayUnsafe = false
      for (let attempt = 1; attempt <= windows.retryCount + 1; attempt += 1) {
        const item = structuredClone(items[result.index] ?? null)
        const itemContext = structuredClone(snapshot)
        applyLoopVariables(itemContext, node.config, item, result.index)
        scopes.set(result.index, itemContext)
        let resume: WindowIteration['resume']
        try {
          while (true) {
            const release = await acquire(resume !== undefined)
            let close: (() => Promise<void>) | undefined
            const controller = new AbortController()
            const cancel = (): void => controller.abort(signal?.reason)
            signal?.addEventListener('abort', cancel, { once: true })
            let ticket: Awaited<ReturnType<NonNullable<RunHandlers['registerWindowApproval']>>> | undefined
            let prompt: ApprovalPrompt | undefined
            try {
              signal?.throwIfAborted()
              if (result.status === 'pending' && stopDispatch) {
                updateStatus(result, 'skipped')
                return
              }
              result.attempts = attempt
              updateStatus(result, 'running')
              report([log(resume ? `${prefix}审批${{ approved: '通过', rejected: '拒绝', timeout: '超时' }[resume.decision.decision]}，继续执行本轮` : `${prefix}开始（第 ${attempt} 次尝试）`)])
              const window = await open(controller.signal)
              let closing: Promise<void> | undefined
              close = () => { closing ??= window.close(); return closing }
              const closeOnAbort = close
              controller.signal.addEventListener('abort', () => { void closeOnAbort().catch(() => undefined) }, { once: true })
              controller.signal.throwIfAborted()
              let seenLogs = 0
              const state = await runIteration({
                item, index: result.index, context: itemContext, driver: window.driver, controller, resume,
                onApprovalDecision: decision => { result.approvalDecision = decision },
                onUpdate: state => {
                  scopes.set(result.index, iterationScope(itemContext, state))
                  if (state.status === 'waiting-approval') {
                    approvalReached = true
                    if (!state.suspendedApproval) updateStatus(result, 'waitingApproval')
                  } else if (state.status === 'running') {
                    updateStatus(result, 'running')
                  }
                  const logs = state.logs.slice(seenLogs).map(line => ({ ...line, nodeName: `${prefix} / 第 ${attempt} 次尝试 / ${line.nodeName}` }))
                  seenLogs = state.logs.length
                  if (logs.length) report(logs)
                },
              })
              signal?.throwIfAborted()
              scopes.set(result.index, iterationScope(itemContext, state))
              if (state.preventReplay) replayUnsafe = true
              if (state.suspendedApproval) {
                approvalReached = true
                prompt = state.suspendedApproval
                if (!registerApproval) throw new Error('当前执行环境无法挂起多窗口审批')
                ticket = await registerApproval(prompt)
                // A decision can arrive or be cancelled while Chromium is closing.
                void ticket.decision.catch(() => undefined)
                updateStatus(result, 'waitingApproval')
              } else {
                if (state.status !== 'succeeded') {
                  throw new Error([...state.logs].reverse().find(line => /执行失败|流程中断/.test(line.message))?.message ?? '循环体执行失败')
                }
                const finalContext = { ...itemContext, variables: { ...state.variables } }
                result.outputs = structuredClone(Object.fromEntries(windows.collectVariables.map(path => [
                  path, resolveBindingInContext({ kind: 'variable', name: path.replace(/\[(\d+)\]/g, '.$1') }, finalContext),
                ])))
                if (stopAfterNodeId && state.nodes[stopAfterNodeId] === 'succeeded') {
                  reachedTarget = true
                  stopDispatch = true
                }
              }
            } catch (error) {
              if (node.config.onItemError === 'stop' && (approvalReached || replayUnsafe || attempt > windows.retryCount)) stopDispatch = true
              throw error
            } finally {
              signal?.removeEventListener('abort', cancel)
              try { if (close) await close() }
              finally { release() }
            }
            if (!ticket || !prompt) {
              delete result.error
              updateStatus(result, 'succeeded')
              report([log(`${prefix}执行成功`)])
              return
            }
            report([log(`${prefix}审批已挂起，继续处理其他项`)])
            const decision = await waitForDecision(ticket.decision, signal)
            signal?.throwIfAborted()
            result.approvalDecision = decision.decision
            resume = { prompt, decision }
          }
        } catch (error) {
          signal?.throwIfAborted()
          result.error = safeErrorMessage(error)
          if (replayUnsafe) report([log(`${prefix}已尝试写入页面，停止整轮重试以防重复操作`)])
          if (approvalReached || replayUnsafe || attempt > windows.retryCount) break
          report([log(`${prefix}第 ${attempt} 次尝试失败：${result.error}`)])
        }
      }
      updateStatus(result, 'failed')
      if (node.config.onItemError === 'stop') stopDispatch = true
      report([log(`${prefix}执行失败：${result.error}`, true, scopes.get(result.index))])
    }

    const settled = await Promise.allSettled(results.map(runItem))
    signal?.throwIfAborted()
    const failedWorker = settled.find(result => result.status === 'rejected')
    if (failedWorker) throw failedWorker.reason
    report()
  }
  const outputs = {
    [windows.outputName]: results.map(({ index, status, attempts, outputs, approvalDecision, error }) => ({ index, status, attempts, outputs, ...(approvalDecision ? { approvalDecision } : {}), ...(error ? { error } : {}) })),
    successCount: counts.succeeded,
    failureCount: counts.failed,
  }
  const message = `多窗口循环结束：成功 ${counts.succeeded} 项，失败 ${counts.failed} 项，未执行 ${counts.skipped} 项`
  if (counts.failed && node.config.onItemError === 'stop') return { message, outputs, halt: 'failed', stopWorkflow: true }
  if (reachedTarget) return { message, outputs, halt: 'succeeded' }
  return { message, outputs, branch: 'done' }
}

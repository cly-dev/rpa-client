import { workflowFiles } from '@runner/workflow-files.ts'
import { join } from 'node:path'
import { open } from 'node:fs/promises'
import { constants } from 'node:fs'
import { isTimeoutScreenshotName } from '../shared/timeout-screenshot.ts'
import { createHash } from 'node:crypto'
import { hostname } from 'node:os'
import { app, BrowserWindow, ipcMain, type IpcMainInvokeEvent } from 'electron'
import { parseWorkflow } from '@graph/parse.ts'
import { RPA_SERVICE_URL, ServiceAuthExpiredError, clearServiceLlmConfigCache, loadServiceLlmConfigs, resolveReferencedServiceLlms, withServiceLlms } from '@graph/service-llms.ts'
import { approvalReviewResult, approvalReviewFromPrompt, readReviewResult } from '../graph/approval-review.ts'
import type { ApprovalDecision, ApprovalPrompt, JsonValue, WorkflowGraph, WorkflowNode } from '@graph/types.ts'
import { runBrowser, type BrowserRunOptions } from '@runner/browser-run.ts'
import { workflowNeedsExistingPage } from '@runner/page-requirement.ts'
import type { RunState } from '@runner/walk.ts'
import { createHttpOnlyDriver, openPlaywrightSession, type PlaywrightSession } from '@runner/playwright-driver.ts'
import { runWorkflowCode } from '@runner/code-runtime.ts'
import { BrowserOperationGate } from './browser-operation.ts'
import { createLazyBrowserDriver } from './lazy-browser-driver.ts'
import { shouldReuseBrowser } from './browser-reuse.ts'
import { failedAtPageAction } from './page-action-debug.ts'
import type { RecordedPageEvent } from '@runner/recording.ts'
import { mergePickerRunState, pendingPickerSteps } from './picker-progress.ts'
import { checkBrowserReadiness } from '@runner/browser-readiness.ts'
import { ClientScheduleClock, type ClientScheduleRule } from './schedule-clock.ts'
import { ServiceSession } from './service-session.ts'
import { secureSessionFile } from './secure-session-file.ts'
import { authenticatedDriver } from './authenticated-driver.ts'
import { currentAuthUser, logoutAuthSession, requestAuthRefresh, requestPmsLogin, revokeAuthRefresh } from '../shared/service-auth.ts'

function resolveLlmEndpoint(baseUrl?: string, chatPath?: string): string {
  const path = (chatPath?.trim() || '/v1/chat/completions')
  if (/^https?:\/\//i.test(path)) return path
  const base = (baseUrl?.trim() || 'http://localhost:3000').replace(/\/$/, '')
  return `${base}/${path.replace(/^\/+/, '')}`
}

function admit(raw: unknown): WorkflowGraph {
  const parsed = parseWorkflow(raw)
  if (!parsed.ok) throw new Error(parsed.error)
  return parsed.graph
}

function createWindow(): void {
  const window = new BrowserWindow({
    width: 1480,
    height: 920,
    minWidth: 1100,
    minHeight: 720,
    title: 'RPA 工作室',
    show: false,
    webPreferences: {
      preload: join(import.meta.dirname, '../preload/index.mjs'),
      sandbox: false,
      contextIsolation: true,
    },
  })
  window.webContents.on('did-fail-load', (_event, code, description, url) => {
    console.error(`窗口加载失败 ${code} ${description} ${url}`)
  })
  window.on('ready-to-show', () => {
    window.show()
    if (!app.isPackaged) window.webContents.openDevTools({ mode: 'detach' })
  })
  if (process.env['ELECTRON_RENDERER_URL'] !== undefined) {
    void window.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    void window.loadFile(join(import.meta.dirname, '../renderer/index.html'))
  }
}

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', () => {
    const window = BrowserWindow.getAllWindows().find(item => item.getTitle() === 'RPA 工作室')
    if (window?.isMinimized()) window.restore()
    window?.focus()
  })
  void app.whenReady().then(startApplication).catch(error => {
    console.error(error)
    app.quit()
  })
}

function startApplication(): void {
  void workflowFiles.prune().catch(() => undefined)
  const fileMaintenance = setInterval(() => { void workflowFiles.prune().catch(() => undefined) }, 60 * 60 * 1000)
  fileMaintenance.unref()
  app.once('before-quit', () => clearInterval(fileMaintenance))
  const serviceTokens = new WeakMap<object, string>()
  const serviceUrl = new URL(RPA_SERVICE_URL)
  const renewable = serviceUrl.protocol === 'https:' || ['localhost', '127.0.0.1', '[::1]'].includes(serviceUrl.hostname)
  const auth = new ServiceSession({
    ...secureSessionFile(join(app.getPath('userData'), 'rpa-login.enc'), RPA_SERVICE_URL),
    login: (username, password) => requestPmsLogin(username, password, renewable),
    refresh: requestAuthRefresh,
    validate: currentAuthUser,
    revoke: revokeAuthRefresh,
    logout: logoutAuthSession,
  })
  ipcMain.handle('auth:login', async (event, username: unknown, password: unknown) => {
    if (typeof username !== 'string' || typeof password !== 'string') throw new Error('账号或密码格式无效')
    const result = await auth.login(username, password)
    if (result.status === 'authenticated') {
      serviceTokens.delete(event.sender)
      clearServiceLlmConfigCache()
    }
    return result
  })
  ipcMain.handle('auth:ensure', (_event, rejectedToken: unknown) => {
    return auth.ensure(typeof rejectedToken === 'string' ? rejectedToken : undefined)
  })
  ipcMain.handle('auth:logout', async (event) => {
    const legacyToken = serviceTokens.get(event.sender)
    serviceTokens.delete(event.sender)
    clearServiceLlmConfigCache()
    await Promise.all([auth.logout(), legacyToken ? logoutAuthSession(legacyToken) : undefined])
  })
  ipcMain.handle('auth:set-token', (event, raw: unknown) => {
    if (raw === undefined) { serviceTokens.delete(event.sender); clearServiceLlmConfigCache(); return { ok: true } }
    if (typeof raw !== 'string' || !/^[^.]+\.[^.]+\.[^.]+$/.test(raw)) throw new Error('登录会话无效')
    serviceTokens.set(event.sender, raw)
    return { ok: true }
  })
  const loadMainServiceLlms = async (event: IpcMainInvokeEvent, graphs: readonly WorkflowGraph[], refresh = false) => {
    const result = await auth.ensure()
    if (result.status === 'unavailable') throw new Error(result.message)
    const token = result.status === 'authenticated' ? result.session.token : serviceTokens.get(event.sender)
    if (!token) {
      if (result.status === 'expired' && !event.sender.isDestroyed()) event.sender.send('auth:expired')
      throw new Error('请先登录')
    }
    const identity = auth.identity
    const currentToken = async (rejectedToken?: string): Promise<string> => {
      if (!identity) {
        if (!rejectedToken && token === serviceTokens.get(event.sender)) return token
      } else if (identity === auth.identity) {
        const next = await auth.ensure(rejectedToken)
        if (next.status === 'unavailable') throw new Error(next.message)
        if (next.status === 'authenticated' && identity === auth.identity) return next.session.token
      }
      if (!event.sender.isDestroyed()) event.sender.send('auth:expired', rejectedToken ?? token)
      throw new ServiceAuthExpiredError('登录已失效，请重新登录')
    }
    const load = async (accessToken: string) => {
      const catalog = await loadServiceLlmConfigs(RPA_SERVICE_URL, accessToken, { refresh })
      const { configs, lookup } = await resolveReferencedServiceLlms(RPA_SERVICE_URL, accessToken, catalog, graphs)
      return { configs, token: accessToken, lookup, currentToken }
    }
    try { return await load(token) }
    catch (error) {
      if (!(error instanceof ServiceAuthExpiredError)) throw error
      clearServiceLlmConfigCache()
      return load(await currentToken(token))
    }
  }
  let session: PlaywrightSession | undefined
  const browserGate = new BrowserOperationGate()
  let pickerProgress: { session: PlaywrightSession; workflowId: string; nodeId: string; stepIndex: number; fingerprint: string; pageUrl: string; state: RunState } | undefined
  let stopPageEnvironment: (() => void) | undefined
  let recordingSession: PlaywrightSession | undefined
  let recordingRelease: (() => void) | undefined
  let recordingSenderId: number | undefined
  const clearPageEnvironmentListener = (): void => {
    stopPageEnvironment?.()
    stopPageEnvironment = undefined
  }
  const closeCurrentSession = async (): Promise<void> => {
    const previous = session
    if (previous === undefined) return
    clearPageEnvironmentListener()
    session = undefined
    pickerProgress = undefined
    try {
      await previous.close()
    } catch (error) {
      if (!previous.isUsable()) return
      session = previous
      throw new Error(`清理上次浏览器会话失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }
  const discardClosedSession = async (): Promise<void> => {
    if (session === undefined || session.isUsable()) return
    clearPageEnvironmentListener()
    await session.close().catch(() => undefined)
    session = undefined
    pickerProgress = undefined
  }
  const deviceName = hostname() || '本机'
  const deviceId = createHash('sha256').update(deviceName).digest('hex').slice(0, 20)
  const scheduleClock = new ClientScheduleClock((id, scheduledAt) => {
    const window = BrowserWindow.getAllWindows().find(item => !item.isDestroyed())
    if (window && !window.webContents.isDestroyed()) window.webContents.send('scheduler:due', { id, scheduledAt })
  })
  const scheduleTimer = setInterval(() => scheduleClock.tick(), 15_000)
  app.on('before-quit', () => clearInterval(scheduleTimer))
  ipcMain.handle('scheduler:sync', (_event, raw: unknown) => {
    if (!Array.isArray(raw) || raw.length > 500) throw new Error('定时任务列表无效')
    const rules = raw as ClientScheduleRule[]
    if (rules.some(rule => !rule || typeof rule.id !== 'string' || !['interval', 'daily', 'weekly'].includes(rule.kind) || typeof rule.timezone !== 'string' || typeof rule.createdAt !== 'string')) throw new Error('定时任务配置无效')
    scheduleClock.sync(rules)
    return { count: rules.length }
  })
  ipcMain.handle('scheduler:clear', () => { scheduleClock.sync([]); return { ok: true } })
  ipcMain.handle('scheduler:ack', (_event, raw: unknown) => {
    const value = raw as { id?: unknown; scheduledAt?: unknown } | undefined
    if (typeof value?.id !== 'string' || typeof value.scheduledAt !== 'string') throw new Error('定时任务确认参数无效')
    scheduleClock.acknowledge(value.id, value.scheduledAt)
    return { ok: true }
  })
  ipcMain.handle('scheduler:state-changed', (_event, raw: unknown) => {
    const value = raw as { id?: unknown; enabled?: unknown } | undefined
    if (typeof value?.id !== 'string' || typeof value.enabled !== 'boolean') throw new Error('定时任务状态无效')
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed() && !window.webContents.isDestroyed()) window.webContents.send('scheduler:state-changed', value)
    }
    return { ok: true }
  })
  const activeRuns = new Map<string, { readonly controller: AbortController; readonly senderId: number }>()
  const pendingApprovals = new Map<string, { readonly prompt: ApprovalPrompt; readonly resolve: (decision: ApprovalDecision) => void; readonly reject: (error: Error) => void; readonly timer: ReturnType<typeof setTimeout>; readonly senderId: number; readonly runId?: string }>()
  const pendingApprovalQueues = new Map<string, { readonly resolve: () => void; readonly reject: (error: Error) => void; readonly timer: ReturnType<typeof setTimeout>; readonly senderId: number; readonly runId?: string }>()
  ipcMain.handle('workflow:approval-queued', (event, raw: unknown) => {
    const value = typeof raw === 'object' && raw !== null ? raw as { id?: unknown; error?: unknown } : {}
    if (typeof value.id !== 'string') throw new Error('审批标识无效')
    const pending = pendingApprovalQueues.get(value.id)
    if (!pending || pending.senderId !== event.sender.id) return { ok: false }
    clearTimeout(pending.timer)
    pendingApprovalQueues.delete(value.id)
    if (typeof value.error === 'string' && value.error) pending.reject(new Error(value.error))
    else pending.resolve()
    return { ok: true }
  })
  ipcMain.handle('workflow:continuation-ready', () => ({ ready: activeRuns.size === 0 && !browserGate.isBusy() }))
  ipcMain.handle('workflow:approval-active', (event, id: unknown) => ({
    active: typeof id === 'string' && pendingApprovals.get(id)?.senderId === event.sender.id,
  }))
  ipcMain.handle('workflow:approval-respond', (_event, raw: unknown) => {
    const value = typeof raw === 'object' && raw !== null ? raw as { id?: unknown; decision?: unknown; comment?: unknown; reviewResult?: unknown } : {}
    if (typeof value.id !== 'string' || (value.decision !== 'approved' && value.decision !== 'rejected')) throw new Error('审批结果无效')
    const pending = pendingApprovals.get(value.id)
    if (pending === undefined) throw new Error('审批已处理、已超时或执行已结束')
    const review = approvalReviewFromPrompt(pending.prompt)
    // Match server behavior: missing reviewResult falls back to the original review content
    // instead of leaving the local runner blocked after the service already accepted the decision.
    const reviewResult = approvalReviewResult(review, value.decision, value.reviewResult, typeof value.comment === 'string' ? value.comment : '')
    clearTimeout(pending.timer)
    pendingApprovals.delete(value.id)
    pending.resolve({ reviewResult, decision: value.decision, comment: typeof value.comment === 'string' ? value.comment : '', approverId: deviceId, approverName: deviceName, decidedAt: new Date().toISOString() })
    return { ok: true }
  })
  const screenshotDirectory = join(app.getPath('userData'), 'diagnostics', 'page-timeouts')
  ipcMain.handle('diagnostics:preview-screenshot', async (_event, name: unknown) => {
    if (!isTimeoutScreenshotName(name)) throw new Error('截图标识无效')
    const file = await open(join(screenshotDirectory, name), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    try {
      const stat = await file.stat()
      if (!stat.isFile() || stat.size > 32 * 1024 * 1024) throw new Error('截图无法预览')
      const png = await file.readFile()
      if (!png.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) throw new Error('截图格式无效')
      return `data:image/png;base64,${png.toString('base64')}`
    } finally { await file.close() }
  })
  ipcMain.handle('device:info', () => ({ deviceId, deviceName, clientVersion: app.getVersion() }))
  ipcMain.handle('system:browser-readiness', () => checkBrowserReadiness(app.isPackaged))
  ipcMain.handle('workflow:cancel-run', async (event, raw: unknown) => {
    const value = typeof raw === 'object' && raw !== null ? raw as { runId?: unknown; reason?: unknown } : {}
    const runId = typeof value.runId === 'string'
      ? value.runId
      : ''
    const active = activeRuns.get(runId)
    if (active === undefined || active.senderId !== event.sender.id) return { cancelled: false }
    const reason = new Error(value.reason === 'editor-exit' ? '流程已因退出编辑页而终止' : value.reason === 'schedule-paused' ? '定时任务已暂停，当前执行已停止' : '流程已由用户停止')
    active.controller.abort(reason)
    for (const [approvalId, approval] of pendingApprovals) {
      if (approval.runId !== runId) continue
      clearTimeout(approval.timer)
      pendingApprovals.delete(approvalId)
      approval.reject(reason)
    }
    for (const [approvalId, approval] of pendingApprovalQueues) {
      if (approval.runId !== runId) continue
      clearTimeout(approval.timer)
      pendingApprovalQueues.delete(approvalId)
      approval.reject(reason)
    }
    await closeCurrentSession().catch(() => undefined)
    return { cancelled: true }
  })
  ipcMain.handle('workflow:test-code', (_event, raw: unknown) => {
    const payload = typeof raw === 'object' && raw !== null ? raw as { code?: unknown; input?: unknown; variables?: unknown } : {}
    if (typeof payload.code !== 'string' || payload.code.trim() === '') return { ok: false, message: '请先编写代码' }
    const input = payload.input === undefined ? {} : payload.input as JsonValue
    const variables = typeof payload.variables === 'object' && payload.variables !== null && !Array.isArray(payload.variables) ? payload.variables as Record<string, JsonValue> : {}
    try { return { ok: true, result: runWorkflowCode(payload.code, input, variables, 1500) } }
    catch (error) { return { ok: false, message: error instanceof Error ? error.message : String(error) } }
  })
  ipcMain.handle('workflow:run', async (event, raw: unknown) => {
    const release = browserGate.begin('执行流程')
    let registeredRunId: string | undefined
    let runController: AbortController | undefined
    try {
    pickerProgress = undefined
    const payload = typeof raw === 'object' && raw !== null && 'graph' in raw
      ? raw as { graph: unknown; runId?: unknown; executionId?: unknown; inputs?: unknown; variables?: unknown; outputs?: unknown; headless?: unknown; subflows?: unknown; reuseCurrentPage?: unknown; requireCurrentPage?: unknown; stopAfterNodeId?: unknown; openDebugBrowserOnPageActionFailure?: unknown; resumeApproval?: unknown }
      : { graph: raw }
    const runId = typeof payload.runId === 'string' && payload.runId.trim() !== '' ? payload.runId : undefined
    if (runId !== undefined) {
      if (activeRuns.has(runId)) throw new Error('该流程运行标识已在使用')
      runController = new AbortController()
      registeredRunId = runId
      activeRuns.set(runId, { controller: runController, senderId: event.sender.id })
    }
    const throwIfCancelled = (): void => {
      if (runController?.signal.aborted !== true) return
      throw runController.signal.reason instanceof Error ? runController.signal.reason : new Error('流程已终止')
    }
    const wait = (ms: number): Promise<void> => new Promise((resolve, reject) => {
      try { throwIfCancelled() } catch (error) { reject(error); return }
      const timer = setTimeout(() => {
        runController?.signal.removeEventListener('abort', cancel)
        resolve()
      }, ms)
      const cancel = (): void => {
        clearTimeout(timer)
        reject(runController?.signal.reason instanceof Error ? runController.signal.reason : new Error('流程已终止'))
      }
      runController?.signal.addEventListener('abort', cancel, { once: true })
    })
    const headless = payload.headless === true
    // Execution Center runs must never inherit a browser or picker session,
    // even when validation fails before the workflow reaches a page node.
    if (headless && payload.requireCurrentPage === true) throw new Error('从当前节点执行到结束需要复用当前浏览器，不能使用无头运行')
    if (headless) await closeCurrentSession()
    const root = admit(payload.graph)
    const dependencies = Array.isArray(payload.subflows) ? payload.subflows.map(admit) : []
    const { configs: serviceLlms, token: serviceToken, lookup: listRowAiModelLookup, currentToken } = await loadMainServiceLlms(event, [root, ...dependencies], true)
    const graph = withServiceLlms(root, serviceLlms, serviceToken)
    const executionId = typeof payload.executionId === 'string' ? payload.executionId : undefined
    const resumeValue = typeof payload.resumeApproval === 'object' && payload.resumeApproval !== null ? payload.resumeApproval as { reviewResult?: unknown; nodeId?: unknown; decision?: unknown; comment?: unknown; approverId?: unknown; approverName?: unknown; decidedAt?: unknown } : undefined
    const resumeApproval: BrowserRunOptions['resumeApproval'] = resumeValue && typeof resumeValue.nodeId === 'string' && (resumeValue.decision === 'approved' || resumeValue.decision === 'rejected' || resumeValue.decision === 'timeout') && typeof resumeValue.decidedAt === 'string'
      ? { reviewResult: readReviewResult(resumeValue.reviewResult), nodeId: resumeValue.nodeId, decision: resumeValue.decision as 'approved' | 'rejected' | 'timeout', comment: typeof resumeValue.comment === 'string' ? resumeValue.comment : '', approverId: typeof resumeValue.approverId === 'string' ? resumeValue.approverId : undefined, approverName: typeof resumeValue.approverName === 'string' ? resumeValue.approverName : '当前执行人', decidedAt: resumeValue.decidedAt }
      : undefined
    const inputs = typeof payload.inputs === 'object' && payload.inputs !== null && !Array.isArray(payload.inputs)
      ? payload.inputs as Readonly<Record<string, JsonValue>>
      : undefined
    const variables = typeof payload.variables === 'object' && payload.variables !== null && !Array.isArray(payload.variables)
      ? payload.variables as Readonly<Record<string, JsonValue>>
      : undefined
    const outputs = typeof payload.outputs === 'object' && payload.outputs !== null && !Array.isArray(payload.outputs)
      ? payload.outputs as Readonly<Record<string, Readonly<Record<string, JsonValue>>>>
      : undefined
    const subflows = dependencies.map(flow => withServiceLlms(flow, serviceLlms, serviceToken))
    const graphs = [graph, ...subflows]
    const needsExistingPage = workflowNeedsExistingPage(graphs)
    await discardClosedSession()
    let currentUrl: string | undefined
    try { currentUrl = session?.driver.currentUrl?.() } catch { currentUrl = undefined }
    const entry = graph.nodes.find(node => node.id === graph.entryNodeId)
    const entryHasUrl = entry?.config.type === 'start' && entry.config.url.trim() !== ''
    const stopAtEmptyStart = !entryHasUrl && entry?.config.type === 'start' && payload.stopAfterNodeId === entry.id
    const reuseCurrentPage = shouldReuseBrowser({ required: payload.requireCurrentPage === true, requested: payload.reuseCurrentPage === true, headless, entryHasUrl, sessionAvailable: session !== undefined, currentUrl })
    if (!resumeApproval && needsExistingPage && !reuseCurrentPage && !stopAtEmptyStart) {
      throw new Error('当前节点没有可用页面。请先运行父流程打开目标页面，或在子流程开始节点填写初始 URL。')
    }
    if (!reuseCurrentPage && !stopAtEmptyStart && session !== undefined) {
      await closeCurrentSession()
    }
    const lazy = createLazyBrowserDriver(createHttpOnlyDriver(), async () => {
      const opened = await openPlaywrightSession({
        headless, packaged: app.isPackaged,
        diagnosticDirectory: headless ? screenshotDirectory : undefined,
      })
      if (runController?.signal.aborted) {
        await opened.close().catch(() => undefined)
        throwIfCancelled()
      }
      session = opened
      return opened
    }, reuseCurrentPage ? session : undefined, runController?.signal)
    const driver = authenticatedDriver(lazy.driver, serviceToken, `${RPA_SERVICE_URL}/llm-configs/`, currentToken)
    if (!headless) {
      clearPageEnvironmentListener()
      const sender = event.sender
      stopPageEnvironment = driver.onUrlChange?.(url => {
        void driver.currentTitle?.().then(title => {
          if (!sender.isDestroyed()) sender.send('browser:page-environment', { url, title })
        }).catch(() => {
          if (!sender.isDestroyed()) sender.send('browser:page-environment', { url, title: '' })
        })
      })
    }
    const sender = event.sender
    const assertApprovalAvailable = (): void => {
      throwIfCancelled()
      if (sender.isDestroyed()) throw new Error('审批窗口已关闭')
    }
    const waitForDecision = (prompt: ApprovalPrompt): Promise<ApprovalDecision> => new Promise((resolve, reject) => {
      assertApprovalAvailable()
      const timeoutMs = prompt.timeoutAt === undefined ? 30 * 60_000 : Math.max(1, new Date(prompt.timeoutAt).getTime() - Date.now())
      const timer = setTimeout(() => {
        pendingApprovals.delete(prompt.id)
        resolve({ decision: 'timeout', comment: '', approverId: deviceId, approverName: deviceName, decidedAt: new Date().toISOString() })
      }, timeoutMs)
      pendingApprovals.set(prompt.id, { prompt, resolve, reject, timer, senderId: sender.id, runId })
    })
    const waitForApprovalSaved = (id: string): Promise<void> => new Promise((resolve, reject) => {
      assertApprovalAvailable()
      const timer = setTimeout(() => { pendingApprovalQueues.delete(id); reject(new Error('创建审批单超时')) }, 30_000)
      pendingApprovalQueues.set(id, { resolve, reject, timer, senderId: sender.id, runId })
    })
    const registerWindowApproval = async (prompt: ApprovalPrompt): Promise<{ decision: Promise<ApprovalDecision> }> => {
      assertApprovalAvailable()
      const decision = waitForDecision(prompt)
      void decision.catch(() => undefined)
      const saved = executionId === undefined ? undefined : waitForApprovalSaved(prompt.id)
      const windowIteration = prompt.windowIteration
      sender.send('workflow:approval-request', windowIteration === undefined ? prompt : {
        ...prompt, windowIteration: { ...windowIteration, persisted: executionId !== undefined },
      })
      try { await saved }
      catch (error) {
        const pending = pendingApprovals.get(prompt.id)
        if (pending) {
          clearTimeout(pending.timer)
          pendingApprovals.delete(prompt.id)
          pending.reject(error instanceof Error ? error : new Error(String(error)))
        }
        throw error
      }
      return { decision }
    }
    try {
      const result = await runBrowser(graph, driver, {
        onUpdate: state => {
          throwIfCancelled()
          if (!sender.isDestroyed()) sender.send('workflow:run-update', { runId, state })
        },
        wait,
        requestApproval: async prompt => {
          if (prompt.windowIteration) return (await registerWindowApproval(prompt)).decision
          assertApprovalAvailable()
          const decision = waitForDecision(prompt)
          sender.send('workflow:approval-request', prompt)
          return decision
        },
        registerWindowApproval,
        queueApproval: async prompt => {
          assertApprovalAvailable()
          const saved = waitForApprovalSaved(prompt.id)
          sender.send('workflow:approval-request', prompt)
          await saved
        },
      }, { executionId, inputs, variables, outputs, subflows, listRowAiModelLookup, signal: runController?.signal, allowExistingPage: reuseCurrentPage, stopAfterNodeId: typeof payload.stopAfterNodeId === 'string' ? payload.stopAfterNodeId : undefined, resumeApproval })
      const runSession = lazy.getSession()
      if (headless && payload.openDebugBrowserOnPageActionFailure === true && failedAtPageAction(result)) {
        if (runSession === undefined || !runSession.isUsable()) {
          return { ...result, debugBrowser: { opened: false, message: '失败时浏览器页面已关闭，无法恢复调试窗口' } }
        }
        try {
          const debugSession = await runSession.openDebugCopy()
          session = debugSession
          return { ...result, debugBrowser: { opened: true } }
        } catch (error) {
          return { ...result, debugBrowser: { opened: false, message: error instanceof Error ? error.message : String(error) } }
        }
      }
      return result
    } finally {
      const runSession = lazy.getSession()
      if (headless && runSession !== undefined) {
        clearPageEnvironmentListener()
        await runSession.close().catch(() => undefined)
        if (session === runSession) session = undefined
      }
    }
    } finally {
      if (registeredRunId !== undefined && activeRuns.get(registeredRunId)?.controller === runController) activeRuns.delete(registeredRunId)
      release()
    }
  })
  ipcMain.handle('llm:test', async (_event, raw: unknown) => {
    const config = raw as { enabled?: boolean; baseUrl?: string; chatPath?: string; model?: string; apiKey?: string } | undefined
    if (config?.model?.trim() === '') return { ok: false, message: '请先填写模型' }
    const endpoint = resolveLlmEndpoint(config?.baseUrl, (config as { chatPath?: string } | undefined)?.chatPath)
    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' }
      if (config?.apiKey?.trim()) headers.Authorization = `Bearer ${config.apiKey}`
      const response = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify({ model: config?.model, max_tokens: 8, messages: [{ role: 'system', content: 'Reply with OK only.' }] }),
      })
      if (!response.ok) return { ok: false, message: `服务返回 HTTP ${response.status}` }
      return { ok: true, message: 'AI 服务联通成功' }
    } catch (error) {
      return { ok: false, message: `无法连接 AI 服务：${error instanceof Error ? error.message : String(error)}` }
    }
  })
  ipcMain.handle('browser:record-start', async (event, raw: unknown) => {
    const payload = typeof raw === 'object' && raw !== null ? raw as { url?: unknown } : {}
    const url = typeof payload.url === 'string' ? payload.url.trim() : ''
    if (!/^https?:\/\//i.test(url)) throw new Error('请输入 http 或 https 开头的网页地址')
    const release = browserGate.begin('页面录制')
    try {
      await closeCurrentSession()
      const recorder = await openPlaywrightSession({ packaged: app.isPackaged })
      session = recorder
      recordingSession = recorder
      recordingSenderId = event.sender.id
      recordingRelease = release
      const cleanupIfRendererLost = (): void => {
        if (recordingSenderId !== event.sender.id) return
        const lost = recordingSession
        recordingSession = undefined
        recordingSenderId = undefined
        recordingRelease?.()
        recordingRelease = undefined
        if (session === lost) session = undefined
        if (lost !== undefined) void lost.stopRecording().finally(() => lost.close().catch(() => undefined))
      }
      event.sender.once('destroyed', cleanupIfRendererLost)
      event.sender.once('render-process-gone', cleanupIfRendererLost)
      const initialUrl = await recorder.startRecording(url, (recorded: RecordedPageEvent) => {
        if (!event.sender.isDestroyed()) event.sender.send('browser:record-event', recorded)
      }, count => {
        if (!event.sender.isDestroyed()) event.sender.send('browser:record-count', count)
      }, () => {
        if (!event.sender.isDestroyed()) event.sender.send('browser:record-finish-request')
      })
      return { initialUrl }
    } catch (error) {
      recordingSession = undefined
      recordingSenderId = undefined
      recordingRelease = undefined
      release()
      await closeCurrentSession()
      throw error
    }
  })
  ipcMain.handle('browser:record-stop', async (event) => {
    if (recordingSession === undefined || recordingSenderId !== event.sender.id) throw new Error('当前没有属于此工作台窗口的录制会话')
    const recorder = recordingSession
    recordingSession = undefined
    recordingSenderId = undefined
    try { return await recorder.stopRecording() }
    finally {
      recordingRelease?.()
      recordingRelease = undefined
    }
  })
  ipcMain.handle('browser:pick-element', async (_event, url?: unknown) => {
    const release = browserGate.begin('拾取元素')
    try {
    pickerProgress = undefined
    const payload = typeof url === 'object' && url !== null ? url as { url?: unknown; mode?: unknown; scopeSelector?: unknown; rowSelectorMode?: unknown; rowSelector?: unknown; rowOffset?: unknown } : { url }
    const targetUrl = typeof payload.url === 'string' ? payload.url : undefined
    const mode = payload.mode === 'container' || payload.mode === 'text' || payload.mode === 'list' || payload.mode === 'list-container' || payload.mode === 'list-row' || payload.mode === 'row-element' ? payload.mode : 'element'
    const pickOptions = {
      scopeSelector: typeof payload.scopeSelector === 'string' ? payload.scopeSelector : undefined,
      rowSelectorMode: payload.rowSelectorMode === 'class-contains' ? 'class-contains' as const : 'css' as const,
      rowSelector: typeof payload.rowSelector === 'string' ? payload.rowSelector : undefined,
      rowOffset: payload.rowOffset === -1 || payload.rowOffset === 1 ? payload.rowOffset : 0,
    }
    await discardClosedSession()
    if (session === undefined) session = await openPlaywrightSession({ packaged: app.isPackaged })
    const picker = session
    try {
      return await picker.pickElement(targetUrl, mode, pickOptions)
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      if (!/closed|Target page|browser has been closed/i.test(detail)) throw error
      clearPageEnvironmentListener()
      await picker.close().catch(() => undefined)
      if (session === picker) session = undefined
      // Closing the picker browser cancels this request. Reopening it here
      // would silently start another pick and keep the operation gate held.
      throw error
    }
    } finally { release() }
  })
  ipcMain.handle('browser:prepare-and-pick', async (event, raw: unknown) => {
    const release = browserGate.begin('准备并拾取元素')
    try {
    const payload = typeof raw === 'object' && raw !== null ? raw as { preparedGraph?: unknown; subflows?: unknown; url?: unknown; mode?: unknown; scopeSelector?: unknown; rowSelectorMode?: unknown; rowSelector?: unknown; rowOffset?: unknown; inputs?: unknown; pickerContext?: unknown; runId?: unknown } : {}
    const root = payload.preparedGraph === undefined ? undefined : admit(payload.preparedGraph)
    const dependencies = root && Array.isArray(payload.subflows) ? payload.subflows.map(admit) : []
    const serviceLlms = root === undefined ? undefined : await loadMainServiceLlms(event, [root, ...dependencies])
    const preparedGraph = root && serviceLlms ? withServiceLlms(root, serviceLlms.configs, serviceLlms.token) : undefined
    const subflows = serviceLlms ? dependencies.map(flow => withServiceLlms(flow, serviceLlms.configs, serviceLlms.token)) : []
    const targetUrl = typeof payload.url === 'string' ? payload.url : undefined
    const mode = payload.mode === 'container' || payload.mode === 'text' || payload.mode === 'list' || payload.mode === 'list-container' || payload.mode === 'list-row' || payload.mode === 'row-element' ? payload.mode : 'element'
    const pickOptions = {
      scopeSelector: typeof payload.scopeSelector === 'string' ? payload.scopeSelector : undefined,
      rowSelectorMode: payload.rowSelectorMode === 'class-contains' ? 'class-contains' as const : 'css' as const,
      rowSelector: typeof payload.rowSelector === 'string' ? payload.rowSelector : undefined,
      rowOffset: payload.rowOffset === -1 || payload.rowOffset === 1 ? payload.rowOffset : 0,
    }
    const inputs = typeof payload.inputs === 'object' && payload.inputs !== null && !Array.isArray(payload.inputs)
      ? payload.inputs as Readonly<Record<string, JsonValue>>
      : undefined
    const rawPickerContext = typeof payload.pickerContext === 'object' && payload.pickerContext !== null
      ? payload.pickerContext as { workflowId?: unknown; nodeId?: unknown; stepIndex?: unknown }
      : undefined
    const pickerContext = typeof rawPickerContext?.workflowId === 'string' && typeof rawPickerContext.nodeId === 'string' && Number.isInteger(rawPickerContext.stepIndex) && Number(rawPickerContext.stepIndex) >= 0
      ? { workflowId: rawPickerContext.workflowId, nodeId: rawPickerContext.nodeId, stepIndex: Number(rawPickerContext.stepIndex) }
      : undefined
    const pickerRunId = typeof payload.runId === 'string' && payload.runId.trim() !== '' ? payload.runId : undefined
    const sender = event.sender
    const emitPickerState = (state: RunState): void => {
      if (!sender.isDestroyed()) sender.send('workflow:run-update', { runId: pickerRunId, state })
    }
    const pickerPhase = (state: RunState, status: RunState['status'], message: string): RunState => ({
      ...state,
      status,
      currentNodeId: undefined,
      logs: [...state.logs, { at: Date.now(), nodeId: '__rpa_picker__', nodeName: '元素拾取', message }],
    })
    // Keep the browser alive across picks. A pre-existing window already has
    // page context, so only page-action steps before the picked step are run.
    // A newly opened window still needs the complete node prefix.
    await discardClosedSession()
    const reuseExistingBrowser = session !== undefined
    if (session === undefined) session = await openPlaywrightSession({ packaged: app.isPackaged })
    const picker = session
    const pickerDriver = serviceLlms
      ? authenticatedDriver(picker.driver, serviceLlms.token, `${RPA_SERVICE_URL}/llm-configs/`, serviceLlms.currentToken)
      : picker.driver
    let preservePickerProgressOnError = false
    try {
      if (preparedGraph !== undefined && preparedGraph.nodes.length > 0) {
        const targetAction = pickerContext === undefined ? undefined : preparedGraph.nodes.find(node => node.id === pickerContext.nodeId && node.config.type === 'page-action')
        const fingerprintAt = (stepIndex: number): string => JSON.stringify({
          graph: { ...preparedGraph, nodes: preparedGraph.nodes.map(node => node.id === pickerContext?.nodeId && node.config.type === 'page-action' ? { ...node, config: { ...node.config, steps: node.config.steps.slice(0, stepIndex) } } : node) },
          inputs,
          subflows: subflows.map(flow => [flow.workflowId, flow.version]),
        })
        const previous = pickerProgress
        const canContinue = pickerContext !== undefined && targetAction?.config.type === 'page-action' && previous !== undefined
          && previous.session === picker && previous.workflowId === pickerContext.workflowId && previous.nodeId === pickerContext.nodeId
          && pickerContext.stepIndex >= previous.stepIndex && previous.fingerprint === fingerprintAt(previous.stepIndex)
          && previous.pageUrl === (picker.driver.currentUrl?.() ?? previous.pageUrl)
        // The prefix intentionally stops before the target node. Add a terminal
        // node so the runner can complete without trying to continue into it.
        const terminalId = '__rpa_picker_terminal__'
        const lastNode = preparedGraph.nodes[preparedGraph.nodes.length - 1]
        const nodeIds = new Set(preparedGraph.nodes.map(item => item.id))
        const terminal: WorkflowNode = {
          id: terminalId,
          type: 'end',
          name: '拾取准备完成',
          position: { x: (lastNode?.position.x ?? 0) + 260, y: lastNode?.position.y ?? 0 },
          inputBindings: {},
          config: { type: 'end' },
          execution: { timeoutMs: 30_000, maxAttempts: 1, onError: 'fail-run' },
        }
        const fullRunnable: WorkflowGraph = {
          ...preparedGraph,
          nodes: [...preparedGraph.nodes, terminal],
          edges: [
            ...preparedGraph.edges.map(edge => nodeIds.has(edge.targetNodeId) ? edge : { ...edge, targetNodeId: terminalId }),
            ...(lastNode !== undefined && !preparedGraph.edges.some(edge => edge.sourceNodeId === lastNode.id)
              ? [{ id: '__rpa_picker_terminal_edge__', sourceNodeId: lastNode.id, sourcePort: 'default', targetNodeId: terminalId }]
              : []),
          ],
        }
        let state: RunState
        if (reuseExistingBrowser && targetAction === undefined) {
          state = {
            status: 'succeeded',
            nodes: {},
            outputs: previous?.state.outputs ?? {},
            inputs,
            variables: previous?.state.variables,
            page: { url: picker.driver.currentUrl?.() ?? '' },
            logs: [{ at: Date.now(), nodeId: '__rpa_picker__', nodeName: '元素拾取', message: '检测到已有浏览器窗口，已跳过目标节点之前的流程节点' }],
          }
        } else if (reuseExistingBrowser && targetAction?.config.type === 'page-action' && pickerContext !== undefined) {
          state = canContinue ? previous.state : {
            status: 'succeeded',
            nodes: {},
            outputs: {},
            inputs,
            page: { url: picker.driver.currentUrl?.() ?? '' },
            logs: [{ at: Date.now(), nodeId: '__rpa_picker__', nodeName: '元素拾取', message: '检测到已有浏览器窗口，已跳过目标节点之前的流程节点' }],
          }
          const completedStepCount = canContinue ? previous.stepIndex : 0
          for (const stepIndex of pendingPickerSteps(targetAction.config.steps.length, completedStepCount)) {
            const step = targetAction.config.steps[stepIndex]
            if (step === undefined) continue
            const resumeStart: WorkflowNode = {
              ...terminal, id: '__rpa_picker_resume_start__', type: 'start', name: '沿用当前页面',
              config: { type: 'start', url: '' },
            }
            const currentAction: WorkflowNode = {
              ...targetAction,
              name: `${targetAction.name}（拾取前置步骤 ${stepIndex + 1}）`,
              config: { ...targetAction.config, steps: [step] },
            }
            const runnable: WorkflowGraph = {
              ...preparedGraph,
              entryNodeId: resumeStart.id,
              nodes: [resumeStart, currentAction, terminal],
              edges: [
                { id: '__rpa_picker_resume_in__', sourceNodeId: resumeStart.id, sourcePort: 'default', targetNodeId: currentAction.id },
                { id: '__rpa_picker_resume_out__', sourceNodeId: currentAction.id, sourcePort: 'default', targetNodeId: terminal.id },
              ],
            }
            const beforeStep = state
            emitPickerState(pickerPhase(state, 'running', `正在执行节点内前置步骤 ${stepIndex + 1}/${pickerContext.stepIndex}`))
            const next = await runBrowser(runnable, pickerDriver, {
              onUpdate: next => { emitPickerState(mergePickerRunState(beforeStep, next)) },
              wait: ms => new Promise(resolve => { setTimeout(resolve, ms) }),
            }, { inputs, variables: state.variables, outputs: state.outputs, allowExistingPage: true })
            const merged = mergePickerRunState(beforeStep, next)
            if (merged.status === 'failed') {
              // Keep the cursor immediately before the failed step. Picking that
              // step again must not execute its stale selector first.
              pickerProgress = {
                session: picker,
                workflowId: pickerContext.workflowId,
                nodeId: pickerContext.nodeId,
                stepIndex,
                fingerprint: fingerprintAt(stepIndex),
                pageUrl: picker.driver.currentUrl?.() ?? '',
                state: beforeStep,
              }
              preservePickerProgressOnError = true
              state = merged
              break
            }
            state = pickerPhase(merged, 'succeeded', `节点内前置步骤 ${stepIndex + 1} 执行完成`)
            pickerProgress = {
              session: picker,
              workflowId: pickerContext.workflowId,
              nodeId: pickerContext.nodeId,
              stepIndex: stepIndex + 1,
              fingerprint: fingerprintAt(stepIndex + 1),
              pageUrl: picker.driver.currentUrl?.() ?? '',
              state,
            }
          }
          if (targetAction.config.steps.length === 0) state = pickerPhase(state, 'succeeded', '目标步骤之前没有节点内步骤，直接进入拾取')
        } else {
          const next = await runBrowser(fullRunnable, pickerDriver, {
            onUpdate: next => {
              emitPickerState(next)
            },
            wait: ms => new Promise(resolve => { setTimeout(resolve, ms) }),
          }, { subflows, inputs, listRowAiModelLookup: serviceLlms?.lookup })
          state = next
        }
        if (state.status === 'failed') {
          if (!preservePickerProgressOnError) pickerProgress = undefined
          const detail = state.logs.at(-1)?.message ?? '未知错误'
          throw new Error(`执行前置流程失败，无法拾取元素：${detail}`)
        }
        emitPickerState(pickerPhase(state, 'running', reuseExistingBrowser
          ? '已复用现有浏览器，仅执行节点内前置步骤；正在等待页面稳定…'
          : '前置流程执行完成，正在等待页面稳定…'))
        const pageSettled = await picker.driver.waitForPageSettled?.(8_000) ?? true
        state = pickerPhase(state, 'succeeded', pageSettled ? '页面已稳定，已进入元素拾取模式' : '页面稳定等待达到上限，已进入元素拾取模式')
        emitPickerState(state)
        pickerProgress = pageSettled && pickerContext !== undefined && targetAction?.config.type === 'page-action'
          ? { session: picker, workflowId: pickerContext.workflowId, nodeId: pickerContext.nodeId, stepIndex: pickerContext.stepIndex, fingerprint: fingerprintAt(pickerContext.stepIndex), pageUrl: picker.driver.currentUrl?.() ?? '', state }
          : undefined
      } else {
        pickerProgress = undefined
        emitPickerState({
          status: 'succeeded',
          nodes: {},
          outputs: {},
          inputs,
          logs: [{ at: Date.now(), nodeId: '__rpa_picker__', nodeName: '元素拾取', message: '无需执行前置节点，已进入元素拾取模式' }],
        })
      }
      const picked = await picker.pickElement(targetUrl, mode, pickOptions)
      return picked
    } catch (error) {
      if (!preservePickerProgressOnError) pickerProgress = undefined
      const detail = error instanceof Error ? error.message : String(error)
      if (/closed|Target page|browser has been closed/i.test(detail)) {
        clearPageEnvironmentListener()
        await picker.close().catch(() => undefined)
        if (session === picker) session = undefined
      }
      throw error
    }
    } finally { release() }
  })
  app.on('before-quit', () => {
    clearPageEnvironmentListener()
    recordingRelease?.()
    recordingRelease = undefined
    void session?.close()
  })

  createWindow()
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

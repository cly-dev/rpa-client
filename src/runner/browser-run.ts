import { orderedAiFillValues, type AiFillInput, type AiFillRow } from './list-row-ai-fill.ts'
import { aiElementExtractFieldsError, isAiElementExtractMode, type AiElementExtractMode } from '@graph/element-extraction.ts'
import { isWorkflowFile } from '@graph/workflow-file.ts'
import { executeParallelTasks } from './parallel-tasks.ts'
import { NODE_CATALOG, newId } from '@graph/catalog.ts'
import { approvalOutputName } from '../graph/approval-outputs.ts'
import { FileDownloadError } from './file-download.ts'
import { redactLogUrl } from './log-url.ts'
import { safeErrorMessage } from './error-message.ts'
import { reviewOutputs, approvalReviewFromPrompt } from '../graph/approval-review.ts'
import type { ListRowAiModelLookup } from '@graph/service-llms.ts'
import type { AgentOutputField, ElementLocator, JsonValue, ListRowMatchedAction, LoopConditionClause, NodeOutputs, WorkflowGraph, WorkflowNode, WorkflowLlmConfig, WorkflowFileReference } from '@graph/types.ts'
import { listRowAiFillAttempts } from '@graph/types.ts'
import { asText, walkJsonPath, walkPath } from './bindings.ts'
import { walkGraph, type RunHandlers, type RunLogLine, type RunState, type StepResult, type WindowLoopProgress } from './walk.ts'
import { assignVariable, initialContextValues, resolveBindingInContext, resolveExpression, resolveRequestBody, resolveRequestBodyPreview, runtimeInputValues, type WorkflowContext } from './context.ts'
import { convertSetVariableValue } from './set-variable-type.ts'
import { setVariableTarget } from '@graph/output-saving.ts'
import { nodeOutputDefinitions } from '@graph/workflow-variables.ts'
import { expandSubflows } from '@graph/expand-subflows.ts'
import { notificationContentReferences } from '@graph/webhook-body-template.ts'
import { usablePageUrl, workflowNeedsExistingPage } from './page-requirement.ts'
import { runWorkflowCode } from './code-runtime.ts'
import { decodeImageCollectionValue, normalizeImageSources } from './image-source.ts'
import { findSwitchCaseIndex } from '@graph/switch-cases.ts'
import { loopIterationTotal } from './loop.ts'
import { executeWindowLoop } from './window-loop.ts'
import { approvalsRequiringCurrentPage, windowLoopBody, windowLoopConfigError } from '@graph/window-loop.ts'
import { ApiResponseError } from './api-response-error.ts'
import { isPickedDropdownOption, pickedSelectorsTargetSameElement } from '@graph/picked-selector.ts'
import { normalizeImageRecognitionMaxImages } from '@graph/image-recognition-limits.ts'

export interface VisionImageInput {
  readonly dataUrl: string
  readonly label: string
  readonly role: 'input' | 'reference'
}

export interface VisionDifference {
  readonly location: string
  readonly description: string
  readonly evidence: string
}

export interface VisionComparison {
  readonly inputImageIndex: number
  readonly referenceImageIndex: number | null
  readonly comparable: boolean
  readonly reason: string
  readonly differences: readonly VisionDifference[]
}

export interface VisionCaseEvaluation {
  readonly branch: string
  readonly matched: boolean
  readonly confidence: number
  readonly evidence: string
}

export interface VisionImageCaseEvaluation extends VisionCaseEvaluation {
  readonly inputImageIndex: number
  readonly contradicts: boolean
}

export interface VisionRecognitionDecision {
  readonly preparationLogs?: readonly string[]
  readonly comparisonStatus: 'completed' | 'partially_comparable' | 'not_comparable'
  readonly comparisonSummary: string
  readonly comparisons: readonly VisionComparison[]
  readonly imageCaseEvaluations: readonly VisionImageCaseEvaluation[]
  readonly caseEvaluations: readonly VisionCaseEvaluation[]
}

type ListRowInputOperation = {
  readonly type: 'type'
  readonly selector: string
  readonly inputMode: 'replace' | 'append'
  readonly applyTo?: 'all' | 'first' | 'remaining'
  readonly remainingValue?: string
  readonly aiFill?: { readonly includeRowText?: boolean; readonly includeCurrentValue?: boolean }
}

type ListRowAiFill = (
  step: number, rows: readonly AiFillRow[], signal: AbortSignal,
  validateValues?: (values: readonly string[]) => Promise<string | undefined>,
) => Promise<readonly string[]>

export interface ListRowOperationRequest {
  readonly containerSelector: string
  readonly rowSelectorMode: 'css' | 'class-contains'
  readonly rowSelector: string
  readonly actionRowOffset?: -1 | 0 | 1
  readonly matchFields: readonly { readonly selector: string; readonly matchMode: 'exact' | 'contains'; readonly readMode: 'text' | 'value' | 'attribute'; readonly attribute?: string; readonly trim: boolean; readonly ignoreCase: boolean }[]
  readonly items: readonly { readonly index: number; readonly matchValues: readonly string[]; readonly actionValues: readonly string[]; readonly firstActionValues?: readonly string[]; readonly remainingActionValues?: readonly string[]; readonly fillWithAi?: ListRowAiFill }[]
  readonly actions: readonly (ListRowInputOperation | { readonly type: 'click'; readonly selector: string; readonly applyTo?: 'all' | 'first' | 'remaining' } | { readonly type: 'select'; readonly selector: string; readonly applyTo?: 'all' | 'first' | 'remaining'; readonly remainingValue?: string } | { readonly type: 'upload'; readonly selector: string; readonly triggerSelector?: string; readonly applyTo?: 'all' | 'first' | 'remaining' })[]
  readonly unmatchedMode: 'keep' | 'delete'
  readonly deleteSelector: string
  readonly confirmSelector: string
  readonly waitAfterDeleteMs: number
  readonly maxDeleteCount: number
  readonly missingMatchAction: 'skip' | 'stop'
  readonly duplicateMatchAction: 'first' | 'all'
  readonly emptySourceAction: 'keep' | 'delete-all' | 'stop'
  readonly timeoutMs: number
  readonly aiFillSignal?: AbortSignal
  readonly recoverScan?: (selector: string, error: unknown) => Promise<void>
  readonly recoverySignal?: AbortSignal
  readonly onActionDispatched?: () => void
  readonly trace?: (message: string) => void
}

export interface ListRowOperationResult {
  readonly totalPageRows: number
  readonly targetDataCount: number
  readonly matchedCount: number
  readonly updatedCount: number
  readonly deletedCount: number
  readonly finalPageRows: number
  readonly missingItems: readonly number[]
  readonly duplicateItems: readonly number[]
  readonly deletedKeys: readonly string[]
}

export type ResolvedApiFormField = { readonly name: string; readonly type: 'text'; readonly value: string } | { readonly name: string; readonly type: 'file'; readonly file: WorkflowFileReference }

export type OpenLoopWindow = (signal: AbortSignal) => Promise<{ readonly driver: BrowserDriver; close(): Promise<void> }>

export interface AiElementExtractRequest {
  readonly mode: AiElementExtractMode
  readonly selector: string
  readonly fields: readonly string[]
  readonly prompt: string
  readonly timeoutMs: number
}

/** The driver calls beforeDispatch immediately before sending the click. */
export type PreparedPageClick = (beforeDispatch: () => void, signal?: AbortSignal) => Promise<void>
type PageRecoveryResult = PreparedPageClick | { readonly selector: string } | void
export interface PageRecoveryRequest {
  readonly selector: string
  readonly target: 'visible' | 'hidden' | 'click' | 'read' | 'list'
  readonly pageUrl: string
  readonly failure: 'timeout' | 'missing' | 'ambiguous'
}

export interface BrowserDriver {
  reloadPage?(timeoutMs: number): Promise<void>
  captureTimeoutScreenshot?(): Promise<string>
  prepareLoopWindows?(): Promise<OpenLoopWindow>
  downloadFile?(selector: string, timeoutMs: number, maxBytes: number, signal?: AbortSignal): Promise<WorkflowFileReference>
  openPage(url: string, timeoutMs?: number): Promise<void>
  hover?(selector: string, timeoutMs?: number): Promise<void>
  click(selector: string, timeoutMs?: number, reportLocator?: (locator: string) => void): Promise<void>
  preparePageClick?(selector: string, timeoutMs: number, signal?: AbortSignal): Promise<PreparedPageClick>
  recoverPageTarget?(request: PageRecoveryRequest, llm: WorkflowLlmConfig, signal: AbortSignal, report: (message: string) => void): Promise<PageRecoveryResult>
  waitUntilEnabled?(selector: string, timeoutMs?: number): Promise<void>
  selectOption?(selector: string, value: string, timeoutMs?: number): Promise<void>
  type(selector: string, text: string, timeoutMs?: number, inputMode?: 'replace' | 'append', inputFormat?: 'text' | 'html'): Promise<void>
  uploadFileFromUrl?(selector: string, url: string, timeoutMs?: number, triggerSelector?: string): Promise<{ fileName: string; mimeType: string; size: number }>
  extract(selector: string, timeoutMs?: number): Promise<string>
  extractList?(rowSelector: string, fields: readonly { name: string; selector: string; attribute?: string }[]): Promise<readonly Record<string, import('@graph/types.ts').JsonValue>[]>
  extractListAuto?(containerSelector: string): Promise<readonly Record<string, import('@graph/types.ts').JsonValue>[]>
  extractListAi?(containerSelector: string, fields: readonly string[], prompt: string, llm: WorkflowLlmConfig): Promise<readonly Record<string, import('@graph/types.ts').JsonValue>[]>
  extractElementAi?(request: AiElementExtractRequest, llm: WorkflowLlmConfig): Promise<Readonly<Record<string, JsonValue>>>
  generateListAiFill?(input: AiFillInput, llm: WorkflowLlmConfig, signal: AbortSignal): Promise<unknown>
  generateText?(prompt: string, llm: WorkflowLlmConfig, systemPrompt?: string): Promise<string>
  generateAgent?(task: string, systemPrompt: string, outputs: readonly AgentOutputField[], llm: WorkflowLlmConfig): Promise<Readonly<Record<string, JsonValue>>>
  generateCondition?(content: string, requirement: string, llm: WorkflowLlmConfig): Promise<{ matched: boolean; reason: string }>
  generateSwitch?(content: string, cases: readonly { id: string; name: string; prompt: string }[], systemPrompt: string, llm: WorkflowLlmConfig, supplementalContext?: string): Promise<{ branch: string; reason: string }>
  recognizeImage?(images: readonly VisionImageInput[], instruction: string, cases: readonly { id: string; name: string; prompt: string }[], llm: WorkflowLlmConfig, comparisonPrompt?: string): Promise<VisionRecognitionDecision>
  operateListRows?(request: ListRowOperationRequest): Promise<ListRowOperationResult>
  waitFor(ms: number, selector: string, state?: 'visible' | 'hidden'): Promise<void>
  /** Strict replay for standalone wait nodes; page-action steps keep waitFor. */
  waitForCondition?(ms: number, selector: string, state: 'visible' | 'hidden'): Promise<void>
  waitForLoading?(selector: string, timeoutMs?: number): Promise<boolean>
  waitForUrl?(pattern: string, timeoutMs: number): Promise<void>
  elementState?(selector: string): Promise<{ exists: boolean; visible: boolean; text: string }>
  waitForPageSettled?(timeoutMs?: number): Promise<boolean>
  currentUrl?(): string
  onUrlChange?(listener: (url: string) => void): () => void
  currentTitle?(): Promise<string>
  waitForResponse?(config: { urlPattern: string; matchMode: 'contains' | 'equals' | 'regex'; method: string; responseType: 'json' | 'text'; requestParams?: readonly { name: string; value: string }[]; timeoutMs: number }): Promise<{ data: import('@graph/types.ts').JsonValue; url: string; method: string; status: number }>
  requestApi?(config: { url: string; method: string; queryParams?: readonly { name: string; value: string }[]; headers?: readonly { name: string; value: string }[]; body: string; bodyType?: 'raw' | 'multipart' | 'binary'; formFields?: readonly ResolvedApiFormField[]; file?: WorkflowFileReference; signal?: AbortSignal; responseType: 'json' | 'text'; timeoutMs: number }): Promise<{ data: import('@graph/types.ts').JsonValue; url: string; status: number }>
}

export interface BrowserRunOptions {
  readonly signal?: AbortSignal
  readonly listRowAiModelLookup?: ListRowAiModelLookup
  /** Parallel tasks must join their approvals before committing outputs. */
  readonly blockingApprovals?: boolean
  readonly executionId?: string
  readonly inputs?: Readonly<Record<string, JsonValue>>
  readonly variables?: Readonly<Record<string, JsonValue>>
  readonly outputs?: Readonly<Record<string, NodeOutputs>>
  readonly allowExistingPage?: boolean
  readonly subflows?: readonly WorkflowGraph[]
  readonly stopAfterNodeId?: string
  readonly resumeApproval?: { readonly reviewResult?: import('../graph/approval-review.ts').ApprovalReviewResult; readonly nodeId: string; readonly decision: 'approved' | 'rejected' | 'timeout'; readonly comment: string; readonly approverId?: string; readonly approverName: string; readonly decidedAt: string }
}

const SENSITIVE_LOG_KEY = /password|passwd|pwd|secret|token|authorization|cookie|api[-_]?key|access[-_]?key|session|sign(?:ature)?|auth[_-]?key|x-amz-(?:credential|signature)|密码|令牌|密钥|口令|凭证/i

function redactLogValue(value: JsonValue): JsonValue {
  if (Array.isArray(value)) return value.map(redactLogValue)
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, SENSITIVE_LOG_KEY.test(key) ? '******' : redactLogValue(item)]))
  }
  if (typeof value === 'string' && /^https?:\/\//i.test(value)) return redactLogUrl(value)
  return value
}

function formatLogValue(value: JsonValue | string, limit = 3_600): string {
  let formatted: string
  if (typeof value === 'string') {
    try { formatted = JSON.stringify(redactLogValue(JSON.parse(value) as JsonValue), null, 2) }
    catch {
      formatted = /^https?:\/\//i.test(value) ? redactLogUrl(value) : value
        .replace(/("(?:password|passwd|pwd|secret|token|authorization|cookie|api[-_]?key|access[-_]?key|session|密码|令牌|密钥|口令|凭证)"\s*:\s*)"[^"]*"/gi, '$1"******"')
        .replace(/((?:password|passwd|pwd|secret|token|api[-_]?key|密码|令牌|密钥|口令|凭证)\s*[:=]\s*)[^\s&,}]+/gi, '$1******')
    }
  } else formatted = JSON.stringify(redactLogValue(value), null, 2)
  formatted = formatted.replace(/data:image\/[^\s"']+;base64,[A-Za-z0-9+/=]+/gi, '[图片内容已隐藏]')
  return formatted.length > limit ? `${formatted.slice(0, limit)}\n…（日志已截断，原始内容共 ${formatted.length} 字符）` : formatted
}

function selectorText(selector: string | ElementLocator): string {
  return typeof selector === 'string' ? selector : selector.value
}

function rowTemplateText(value: JsonValue): string {
  if (typeof value === 'string') return value
  if (value === null) return ''
  if (typeof value === 'object') return JSON.stringify(value)
  return String(value)
}

function resolveRowTemplate(template: string, item: JsonValue, index: number, context: WorkflowContext): string {
  const local = template
    .replace(/\{\{\s*item(?:\.([^{}]+))?\s*\}\}/g, (_match, path: string | undefined) => rowTemplateText(path === undefined ? item : walkJsonPath(item, path.trim())))
    .replace(/\{\{\s*(?:rowIndex|itemIndex)\s*\}\}/g, String(index))
  return rowTemplateText(resolveExpression(local, context))
}

function resolveMatchedActionValue(action: ListRowMatchedAction, item: JsonValue, index: number, context: WorkflowContext): string {
  if (action.type === 'type' && action.aiFill?.enabled) return ''
  if (action.type === 'click' || action.type === 'upload' && !action.dataPath?.trim()) return ''
  const dataPath = action.dataPath?.trim() ?? ''
  if (dataPath !== '') return rowTemplateText(walkJsonPath(item, dataPath))
  return resolveRowTemplate(action.value, item, index, context)
}

function mergeVisionComparisons(comparisons: readonly VisionComparison[]): VisionComparison[] {
  const merged: VisionComparison[] = []
  const indexByKey = new Map<string, number>()
  for (const item of comparisons) {
    const key = `${item.inputImageIndex}:${item.referenceImageIndex ?? 'none'}`
    const existingIndex = indexByKey.get(key)
    if (existingIndex === undefined) {
      indexByKey.set(key, merged.length)
      merged.push(item)
      continue
    }
    const existing = merged[existingIndex]
    if (existing === undefined) continue
    merged[existingIndex] = {
      inputImageIndex: existing.inputImageIndex,
      referenceImageIndex: existing.referenceImageIndex,
      comparable: existing.comparable || item.comparable,
      reason: existing.reason.trim() !== '' ? existing.reason : item.reason,
      differences: [...existing.differences, ...item.differences].slice(0, 20),
    }
  }
  return merged
}

function displaySelector(selector: string): string {
  const scopedTextPrefix = 'text-exact:rpa-context:'
  const encoded = selector.startsWith(scopedTextPrefix)
    ? selector.slice(scopedTextPrefix.length)
    : selector.startsWith('rpa-fingerprint:')
      ? selector.slice('rpa-fingerprint:'.length)
      : undefined
  if (encoded === undefined) return selector
  try {
    const fingerprint = JSON.parse(decodeURIComponent(encoded)) as { css?: unknown; text?: unknown }
    if (selector.startsWith(scopedTextPrefix) && typeof fingerprint.text === 'string') return `text-exact:${fingerprint.text}`
    return typeof fingerprint.css === 'string' ? fingerprint.css : '已拾取元素'
  } catch { return '已拾取元素' }
}

function resolveImageBindingValue(binding: import('@graph/types.ts').ValueBinding, path: string, context: WorkflowContext, label: string): JsonValue {
  const bound = resolveBindingInContext(binding, context)
  const resolved = typeof bound === 'string' ? resolveExpression(bound, context) : bound
  const decoded = decodeImageCollectionValue(resolved)
  if (decoded === null || (typeof decoded === 'string' && decoded.trim() === '')) throw new Error(`${label}为空；请确认运行时输入或来源变量已经传值`)
  const value = walkJsonPath(decoded, path)
  if (value === null && path.trim() !== '') throw new Error(`${label}字段路径「${path}」未读取到值；数组本身不需要填写字段路径`)
  return value
}

export function isEmptyValue(value: import('@graph/types.ts').JsonValue | undefined): boolean {
  if (value === null || value === undefined) return true
  if (typeof value === 'string') return value.trim() === ''
  if (Array.isArray(value)) return value.length === 0
  if (typeof value === 'object') return Object.keys(value).length === 0
  return false
}

function isJsonValue(value: unknown): value is import('@graph/types.ts').JsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return true
  if (Array.isArray(value)) return value.every(isJsonValue)
  return typeof value === 'object' && value !== null && Object.values(value).every(isJsonValue)
}

function transformExtractValue(value: import('@graph/types.ts').JsonValue, transform: NonNullable<Extract<WorkflowNode['config'], { type: 'extract' }>['transform']>): import('@graph/types.ts').JsonValue {
  const apply = (input: import('@graph/types.ts').JsonValue): import('@graph/types.ts').JsonValue => {
    if (typeof input !== 'string') return input
    if (transform.operation === 'trim') return input.trim()
    if (transform.operation === 'uppercase') return input.toUpperCase()
    if (transform.operation === 'lowercase') return input.toLowerCase()
    if (transform.operation === 'regex') {
      const match = new RegExp(transform.pattern ?? '').exec(input)
      return match?.[1] ?? match?.[0] ?? ''
    }
    if (transform.operation === 'replace') return input.replaceAll(transform.pattern ?? '', transform.replacement ?? '')
    if (transform.operation === 'json-parse') return JSON.parse(input) as import('@graph/types.ts').JsonValue
    return JSON.stringify(input)
  }
  if (Array.isArray(value)) return value.map(item => transformExtractValue(item, transform))
  if (typeof value === 'object' && value !== null) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, transformExtractValue(item, transform)]))
  return apply(value)
}

async function withTimeout<T>(work: () => Promise<T>, ms: number, iteration?: AbortController): Promise<T> {
  iteration?.signal.throwIfAborted()
  let timer: ReturnType<typeof setTimeout> | undefined
  let cancel: (() => void) | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error(`超时 ${ms}ms`)
      iteration?.abort(error)
      reject(error)
    }, ms)
    if (iteration) {
      cancel = () => reject(iteration.signal.reason)
      iteration.signal.addEventListener('abort', cancel, { once: true })
    }
  })
  try {
    return await Promise.race([work(), timeout])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    if (cancel) iteration?.signal.removeEventListener('abort', cancel)
  }
}

class RecoverablePageError extends Error {}
const PAGE_RECOVERY_MS = 20_000

function isTransientPageError(error: unknown): boolean {
  return error instanceof Error && /timeout|timed out|超时|未等到|net::ERR_(?:CONNECTION_RESET|CONNECTION_TIMED_OUT|NETWORK_CHANGED)|execution context was destroyed/i.test(error.message)
}

async function attempt(
  node: WorkflowNode,
  work: (trace: (message: string) => void) => Promise<StepResult>,
  driver: BrowserDriver,
  context: WorkflowContext,
  timeoutMs = node.execution.timeoutMs,
  iteration?: AbortController,
  allowRetry = true,
  publishProgress?: (messages: readonly string[]) => void,
): Promise<StepResult> {
  if (driver.currentUrl !== undefined) context.page.url = driver.currentUrl()
  const tries = allowRetry ? Math.max(1, node.execution.maxAttempts) : 1
  let last = '执行失败'
  const refreshOnRetry = allowRetry && node.config.type === 'page-action' && node.config.refreshOnRetry === true
  const attemptLogs: string[] = []
  for (let index = 0; index < tries; index += 1) {
    const progress: string[] = []
    let active = true
    const trace = (message: string): void => {
      if (!active) return
      if (publishProgress) publishProgress([message])
      else progress.push(message)
    }
    try {
      if (refreshOnRetry && index > 0) {
        iteration?.signal.throwIfAborted()
        if (!driver.reloadPage) throw new Error('当前驱动不支持刷新页面')
        trace(`第 ${index + 1}/${tries} 次尝试：刷新当前页面`)
        try { await driver.reloadPage(node.execution.timeoutMs) }
        catch (error) {
          if (isTransientPageError(error)) throw new RecoverablePageError(`刷新失败：${safeErrorMessage(error)}`)
          throw error
        }
        iteration?.signal.throwIfAborted()
      }
      // A start may lazily launch Chromium. Its navigation timeout starts once
      // a page exists; let goto settle before capturing evidence or retrying.
      const result = node.config.type === 'start' && !iteration
        ? await work(trace)
        : await withTimeout(() => work(trace), timeoutMs, iteration)
      active = false
      return { ...result, logs: [...attemptLogs, ...progress, ...(result.logs ?? [])] }
    } catch (error) {
      active = false
      last = safeErrorMessage(error)
      if (node.config.type === 'page-action') last = `页面操作步骤执行失败（${node.config.steps.map((step, stepIndex) => `${stepIndex + 1}.${step.type}`).join(' → ')}）：${last}`
      attemptLogs.push(...progress, `第 ${index + 1}/${tries} 次尝试失败：${last}`)
      const navigation = node.config.type === 'start' || node.config.type === 'open-page'
      const timedOut = /timeout|timed out|超时|未等到/i.test(last)
      if (node.config.type === 'wait' || (timedOut && (navigation || (node.config.type === 'page-action' && driver.captureTimeoutScreenshot)))) {
        const url = driver.currentUrl?.()
        const location = url ? redactLogUrl(url) : '(页面已关闭或地址未知)'
        const locationPreview = location.length > 2_000 ? `${location.slice(0, 2_000)}…` : location
        let screenshot: string
        try {
          screenshot = driver.captureTimeoutScreenshot ? await driver.captureTimeoutScreenshot() : '当前会话无可用截图'
        } catch (captureError) {
          screenshot = `保存失败（${safeErrorMessage(captureError)}）`
        }
        const diagnostic = timedOut ? '超时诊断' : '等待失败诊断'
        attemptLogs.push(`第 ${index + 1} 次${diagnostic}：当前 URL：${locationPreview}；页面截图：${screenshot}`)
      }
      const count = Number(context.failures[node.id] ?? 0) + 1
      context.failures[node.id] = count
      context.variables.failureCount = count
      context.variables[`failureCount_${node.id}`] = count
      if (error instanceof FileDownloadError || iteration?.signal.aborted || (refreshOnRetry && !(error instanceof RecoverablePageError))) break
    }
  }
  const waiting = node.execution.onError === 'human-handoff'
  return {
    message: waiting ? `失败，已停下来等人：${last}` : `失败：${last}`,
    logs: attemptLogs,
    halt: 'failed',
    status: waiting ? 'waiting-user' : 'failed',
  }
}

function requireText(value: string, label: string): string {
  const trimmed = value.trim()
  if (trimmed === '') throw new Error(`${label}不能为空`)
  return trimmed
}

function loopConditionMatches(expression: string, context: WorkflowContext): boolean {
  const source = expression.trim()
  if (source === '') return true
  const evaluate = (part: string): boolean => {
    const match = /^(.+?)\s*(===|!==|==|!=|>=|<=|>|<)\s*(.+)$/.exec(part.trim())
    if (match === null) return Boolean(resolveExpression(part.trim(), context))
    const read = (raw: string): import('@graph/types.ts').JsonValue => {
      const value = raw.trim().replace(/^['"]|['"]$/g, '')
      if (/^\{\{.*\}\}$/.test(raw.trim())) return resolveExpression(raw.trim(), context)
      if (/^(true|false)$/i.test(value)) return value.toLowerCase() === 'true'
      if (/^-?\d+(\.\d+)?$/.test(value)) return Number(value)
      return resolveExpression(`{{${value}}}`, context)
    }
    const left = read(match[1]); const right = read(match[3])
    if (match[2] === '>' || match[2] === '<' || match[2] === '>=' || match[2] === '<=') {
      const a = Number(left); const b = Number(right)
      return match[2] === '>' ? a > b : match[2] === '<' ? a < b : match[2] === '>=' ? a >= b : a <= b
    }
    return match[2] === '===' || match[2] === '==' ? left === right : left !== right
  }
  return source.split(/\s+(?:&&|and)\s+/i).every(group => group.split(/\s+(?:\|\||or)\s+/i).some(evaluate))
}

function loopClausesMatch(clauses: readonly LoopConditionClause[], logic: 'and' | 'or', context: WorkflowContext): boolean {
  const results = clauses.map(clause => {
    const raw = resolveBindingInContext(clause.binding, context)
    let actual: import('@graph/types.ts').JsonValue = clause.path?.trim() === '' || clause.path === undefined ? raw : walkJsonPath(raw, clause.path)
    if (clause.transform) {
      const left = Number(actual)
      const right = Number(resolveExpression(clause.transform.value, context))
      if (Number.isFinite(left) && Number.isFinite(right)) {
        actual = clause.transform.operation === 'add' ? left + right
          : clause.transform.operation === 'subtract' ? left - right
            : clause.transform.operation === 'multiply' ? left * right
              : right === 0 ? Number.NaN : left / right
      } else actual = Number.NaN
    }
    const configuredExpected = clause.value ?? ''
    const expected = typeof configuredExpected === 'string' ? resolveExpression(configuredExpected, context) : configuredExpected
    const text = asText(actual)
    if (clause.operator === 'isEmpty') return isEmptyValue(actual)
    if (clause.operator === 'isNotEmpty') return !isEmptyValue(actual)
    if (clause.operator === 'contains') return text.includes(String(expected))
    if (clause.operator === 'greaterThan') return Number(actual) > Number(expected)
    if (clause.operator === 'greaterThanOrEqual') return Number(actual) >= Number(expected)
    if (clause.operator === 'lessThan') return Number(actual) < Number(expected)
    if (clause.operator === 'lessThanOrEqual') return Number(actual) <= Number(expected)
    if (clause.operator === 'notEquals') return actual !== expected && text !== String(expected)
    return actual === expected || text === String(expected)
  })
  return logic === 'or' ? results.some(Boolean) : results.every(Boolean)
}

function loopValues(config: Extract<WorkflowNode['config'], { type: 'for-each' }>, item: import('@graph/types.ts').JsonValue, index: number): Record<string, import('@graph/types.ts').JsonValue> {
  const values: Record<string, import('@graph/types.ts').JsonValue> = {
    item,
    index,
    [config.itemVar.trim() || 'item']: item,
    [config.indexVar.trim() || 'index']: index,
  }
  for (const name of config.declaredVariables ?? []) if (name.trim() !== '') values[name] = walkJsonPath(item, name)
  return values
}

function setLoopVariables(context: WorkflowContext, config: Extract<WorkflowNode['config'], { type: 'for-each' }>, item: import('@graph/types.ts').JsonValue, index: number): void {
  assignVariable(context, config.itemVar.trim() || 'item', item)
  assignVariable(context, config.indexVar.trim() || 'index', index)
  assignVariable(context, 'currentItem', item)
  assignVariable(context, 'currentIndex', index)
  for (const name of config.declaredVariables ?? []) if (name.trim() !== '') assignVariable(context, name, walkJsonPath(item, name))
}

interface LoopProgress {
  index: number
  total: number
  successCount: number
  failureCount: number
  itemActive: boolean
  itemFailed: boolean
}

function setLoopCounts(context: WorkflowContext, nodeId: string, successCount: number, failureCount: number): void {
  context.variables.successCount = successCount
  context.variables.failureCount = failureCount
  context.variables[`successCount_${nodeId}`] = successCount
  context.variables[`failureCount_${nodeId}`] = failureCount
}

async function liveStep(
  node: WorkflowNode,
  driver: BrowserDriver,
  context: WorkflowContext,
  loops: Map<string, LoopProgress>,
  logProgress: (messages: readonly string[]) => void,
  iteration?: AbortController,
  afterWindowApproval = false,
  options: Pick<BrowserRunOptions, 'signal' | 'listRowAiModelLookup'> & Pick<WorkflowGraph, 'aiRecovery' | 'aiRecoveryModelId'> & { onRecoveryMutation?: () => void } = {},
): Promise<StepResult> {
  iteration?.signal.throwIfAborted()
  // A transport error after a POST/PATCH may occur after the business write succeeds.
  const allowRetry = !afterWindowApproval || node.config.type !== 'api-request' || !/^(POST|PATCH)$/i.test(node.config.method)
  const legacyRecovery = (node.config.type === 'page-action' || node.config.type === 'wait') && node.config.aiRecovery === true
  const supportsRecovery = node.config.type === 'page-action' || node.config.type === 'wait' && node.config.mode !== 'duration' || node.config.type === 'extract' || node.config.type === 'list-row-action'
  const recoveryEnabled = supportsRecovery && (options.aiRecovery ?? legacyRecovery)
  const markRecoveryMutation = (): void => { if (recoveryEnabled) options.onRecoveryMutation?.() }
  const recoveryController = recoveryEnabled ? new AbortController() : undefined
  const runAttempt = (work: Parameters<typeof attempt>[1], timeoutMs?: number, retry = allowRetry) =>
    attempt(node, work, driver, context, timeoutMs, recoveryController ?? iteration, retry, recoveryEnabled ? logProgress : undefined)
  const recoveredSteps = new Set<number>()
  const operationSignal = recoveryController
    ? AbortSignal.any([recoveryController.signal, ...[options.signal, iteration?.signal].filter((item): item is AbortSignal => item !== undefined)])
    : undefined
  const recoverFailure = async (
    selector: string, target: PageRecoveryRequest['target'], error: unknown, pageUrl: string, step = 0,
  ): Promise<PageRecoveryResult> => {
    if (!recoveryEnabled || !selector.trim()) throw error
    operationSignal?.throwIfAborted()
    const reason = safeErrorMessage(error)
    const failure = /歧义|strict mode violation|匹配到 \d+ 个/i.test(reason) ? 'ambiguous'
      : /超时|timeout|timed out|未等到/i.test(reason) ? 'timeout'
        : /未找到|找不到|未匹配到页面行|已确认的点击目标发生变化|not found/i.test(reason) ? 'missing' : undefined
    if (failure === undefined || recoveredSteps.has(step)) throw error
    recoveredSteps.add(step)
    const label = step > 0 ? `页面步骤 ${step}` : node.type === 'wait' ? '等待节点' : NODE_CATALOG[node.type].title
    const id = options.aiRecoveryModelId?.trim()
    const llm = id ? (Object.hasOwn(context.llms ?? {}, id) ? context.llms?.[id] : undefined) ?? (context.llm?.id === id ? context.llm : undefined)
      : context.llm?.enabled ? context.llm : Object.values(context.llms ?? {}).find(model => model.enabled)
    if (!llm?.enabled) {
      logProgress([`${label}未能启动 AI 修正，${id ? `配置的模型（ID：${id}）不存在或未启用` : '找不到已启用的默认模型'}`])
      throw error
    }
    if (!driver.recoverPageTarget || !pageUrl || driver.currentUrl?.() !== pageUrl) {
      logProgress([`${label}未能启动 AI 修正，当前页面已变化或运行器无法恢复该页面`])
      throw error
    }
    const controller = new AbortController()
    const abort = () => controller.abort(operationSignal?.reason)
    operationSignal?.addEventListener('abort', abort, { once: true })
    logProgress([
      `${label}失败，AI 正在修正（${llm.name}，ID：${llm.id}）：${reason.slice(0, 900)}`,
      `${label}：原选择器：${formatLogValue(selector)}`,
    ])
    try {
      const prepared = await withTimeout(async () => {
        if (driver.captureTimeoutScreenshot) {
          try {
            const path = await driver.captureTimeoutScreenshot()
            controller.signal.throwIfAborted()
            logProgress([`第 1 次 AI 修正诊断：当前 URL：${redactLogUrl(pageUrl).slice(0, 2_000)}；页面截图：${path}`])
          } catch { /* A screenshot failure must not prevent checking the live page. */ }
        }
        controller.signal.throwIfAborted()
        return driver.recoverPageTarget!({ selector, target, pageUrl, failure }, llm, controller.signal, message => {
          if (!controller.signal.aborted) logProgress([`${label}：${formatLogValue(message)}`])
        })
      }, PAGE_RECOVERY_MS, controller)
      if (target === 'visible' || target === 'hidden') logProgress([`${label}已通过修正后的等待条件，继续执行`])
      return prepared
    } catch (recoveryError) {
      operationSignal?.throwIfAborted()
      throw new Error(`${reason}；AI 修正失败：${safeErrorMessage(recoveryError)}`, { cause: error })
    } finally {
      operationSignal?.removeEventListener('abort', abort)
    }
  }
  const waitWithRecovery = async (selector: string, target: 'visible' | 'hidden', work: () => Promise<void>, step = 0): Promise<void> => {
    operationSignal?.throwIfAborted()
    const pageUrl = recoveryEnabled ? driver.currentUrl?.() ?? '' : ''
    try { return await work() }
    catch (error) {
      await recoverFailure(selector, target, error, pageUrl, step)
    }
  }
  const readWithRecovery = async <T>(selector: string, target: 'read' | 'list', read: (selector: string) => Promise<T>, step = 0): Promise<T> => {
    operationSignal?.throwIfAborted()
    const pageUrl = recoveryEnabled ? driver.currentUrl?.() ?? '' : ''
    try { return await read(selector) }
    catch (error) {
      const recovered = await recoverFailure(selector, target, error, pageUrl, step)
      operationSignal?.throwIfAborted()
      if (driver.currentUrl?.() !== pageUrl) throw error
      const result = await read(recovered && typeof recovered !== 'function' ? recovered.selector : selector)
      logProgress([`${step > 0 ? `页面步骤 ${step}` : NODE_CATALOG[node.type].title}已重新读取数据，继续执行`])
      return result
    }
  }
  // 页面可能在上一个点击、提交或脚本执行后发生了重定向。
  // 条件节点和变量绑定都应该读取当前页面，而不是上一个节点留下的快照。
  if (driver.currentUrl !== undefined) context.page.url = driver.currentUrl()
  if (node.config.type === 'start') {
    const url = String(resolveExpression(node.config.url, context)).trim()
    if (url === '') return { message: context.page.url ? `沿用当前页面 ${redactLogUrl(context.page.url)}` : '未配置初始 URL，跳过打开浏览器', outputs: { url: context.page.url } }
    return runAttempt(async trace => {
      trace(`准备打开初始页面：${redactLogUrl(url)}`)
      await driver.openPage(url, node.execution.timeoutMs)
      context.page.url = driver.currentUrl?.() || url
      return { message: `已打开初始页面 ${redactLogUrl(url)}`, outputs: { url } }
    })
  }
  if (node.config.type === 'call-subflow') {
    const name = /^调用 (.+) v\d+$/.exec(node.name)?.[1] ?? node.config.workflowId
    return { message: `进入子流程「${name}」（ID：${node.config.workflowId}，版本：${node.config.workflowVersion === undefined ? '未指定' : `v${node.config.workflowVersion}`}）` }
  }
  if (node.config.type === 'for-each') {
    const collection = resolveBindingInContext(node.config.collection, context)
    const items = Array.isArray(collection) ? collection : []
    const state = loops.get(node.id) ?? { index: 0, total: loopIterationTotal(node.config, items.length), successCount: 0, failureCount: 0, itemActive: false, itemFailed: false }
    if (state.itemActive) {
      if (state.itemFailed) state.failureCount += 1
      else state.successCount += 1
      state.itemActive = false
      state.itemFailed = false
    }
    setLoopCounts(context, node.id, state.successCount, state.failureCount)
    if (state.index >= state.total) {
      loops.delete(node.id)
      const completedCount = Math.min(state.index, state.total)
      const lastIndex = completedCount > 0 ? completedCount - 1 : 0
      const lastItem = completedCount > 0 ? items[lastIndex] ?? null : null
      setLoopVariables(context, node.config, lastItem, lastIndex)
      const reason = items.length === 0 ? '列表为空' : state.total < items.length ? '达到最大条数' : '列表已处理完'
      return { message: `循环${reason}，共处理 ${completedCount} 项`, branch: 'done', outputs: loopValues(node.config, lastItem, lastIndex) }
    }
    const item = items[state.index] ?? null
    const index = state.index
    // 空名称不应阻断循环执行；使用稳定的默认变量名兜底。
    // 页面操作统一使用 currentItem/currentIndex 引用当前循环上下文。
    setLoopVariables(context, node.config, item, index)
    const condition = node.config.conditionClauses !== undefined && node.config.conditionClauses.length > 0
      ? loopClausesMatch(node.config.conditionClauses, node.config.conditionLogic ?? 'and', context)
      : loopConditionMatches(node.config.condition ?? '', context)
    if (!condition) {
      loops.delete(node.id)
      const completedCount = Math.min(state.index, state.total)
      const lastIndex = completedCount > 0 ? completedCount - 1 : 0
      const lastItem = completedCount > 0 ? items[lastIndex] ?? null : null
      setLoopVariables(context, node.config, lastItem, lastIndex)
      return { message: `循环条件不满足，共处理 ${completedCount} 项`, branch: 'done', outputs: loopValues(node.config, lastItem, lastIndex) }
    }
    loops.set(node.id, { ...state, index: index + 1, itemActive: true })
    return { message: `开始处理第 ${index + 1}/${state.total} 项`, branch: 'body', outputs: loopValues(node.config, item, index) }
  }
  if (node.config.type === 'end') {
    return { message: `${NODE_CATALOG[node.type].title}` }
  }
  if (node.config.type === 'approval') {
    const timeoutMinutes = Math.max(1, node.config.timeoutMinutes)
    const fields = node.config.fields.map(field => ({ label: field.label, value: field.path?.trim() ? walkJsonPath(resolveBindingInContext(field.value, context), field.path) : resolveBindingInContext(field.value, context) }))
    const description = String(resolveExpression(node.config.description, context))
    const review = node.config.content === undefined ? { ...approvalReviewFromPrompt({ fields, description }), editable: node.config.editable !== false } : { content: resolveBindingInContext(node.config.content, context), format: node.config.contentFormat ?? 'text', editable: node.config.editable !== false }
    return {
      message: `等待当前执行人审批：${String(resolveExpression(node.config.title, context))}`,
      approval: {
        id: newId('approval'),
        executionId: context.runtime.executionId,
        workflowId: context.runtime.workflowId,
        nodeId: node.id,
        nodeName: node.name,
        title: String(resolveExpression(node.config.title, context)),
        description,
        fields,
        review,
        requireCommentOnReject: node.config.requireCommentOnReject,
        timeoutAt: new Date(Date.now() + timeoutMinutes * 60_000).toISOString(),
        notifications: node.notifications,
      },
    }
  }
  if (node.config.type === 'api-listen') {
    if (driver.waitForResponse === undefined) throw new Error('当前浏览器驱动不支持接口监听')
    const config = node.config
    return runAttempt(async (trace): Promise<StepResult> => {
      trace(`等待接口响应：${config.method}；${config.matchMode} 匹配；超时 ${config.timeoutMs}ms`)
      const response = await driver.waitForResponse!({ urlPattern: String(resolveExpression(config.urlPattern, context)), matchMode: config.matchMode, method: config.method, responseType: config.responseType, requestParams: (config.requestParams ?? []).filter(item => item.name.trim() !== '').map(item => ({ name: item.name, value: String(resolveExpression(item.value, context)) })), timeoutMs: config.timeoutMs })
      const value = config.jsonPath.trim() === '' ? response.data : walkJsonPath(response.data, config.jsonPath)
      const outputName = config.outputName || 'tableData'
      const outputs: Record<string, import('@graph/types.ts').JsonValue> = { [outputName]: value }
      if ((config.rawOutputName ?? 'responseData').trim() !== '') outputs[config.rawOutputName ?? 'responseData'] = response.data
      for (const field of config.fields ?? []) if (field.name.trim() !== '') outputs[field.name] = walkJsonPath(response.data, field.path)
      return { message: `已捕获接口响应并写入 ${outputName}`, logs: [`接口请求：${response.method} ${redactLogUrl(response.url)}`, `接口响应：HTTP ${response.status}`, `接口原始返回：\n${formatLogValue(response.data)}`, config.jsonPath.trim() === '' ? '未配置主 JSON 路径，主变量保留完整响应' : `主变量路径：${config.jsonPath}`, ...(config.fields ?? []).filter(field => field.name.trim() !== '').map(field => `字段变量：${field.name} ← ${field.path}`)], outputs }
    }, config.timeoutMs + 1_000)
  }
  if (node.config.type === 'file-download') {
    const config = node.config
    if (!driver.downloadFile) throw new Error('当前浏览器驱动不支持页面文件下载')
    return runAttempt(async (): Promise<StepResult> => {
      const selector = String(resolveExpression(config.selector, context))
      if (!selector.trim()) throw new Error('请配置文件下载按钮')
      if (!Number.isFinite(config.timeoutMs) || config.timeoutMs <= 0 || !Number.isFinite(config.maxSizeMb) || config.maxSizeMb < 1 || config.maxSizeMb > 1024) throw new Error('下载超时或文件大小上限无效')
      const file = await driver.downloadFile!(selector, config.timeoutMs, config.maxSizeMb * 1024 * 1024)
      return { message: `已下载文件「${file.fileName}」`, logs: [`文件大小：${file.size} 字节；类型：${file.mimeType}`, `文件暂存至 ${file.expiresAt}，仅在当前设备可用`], outputs: { [config.outputName || 'downloadedFile']: file } }
    }, config.timeoutMs + 1000)
  }
  if (node.config.type === 'api-request') {
    if (driver.requestApi === undefined) throw new Error('当前浏览器驱动不支持接口请求')
    const config = node.config
    return runAttempt(async (trace): Promise<StepResult> => {
      const resolvePairs = (items: readonly { name: string; value: string }[] | undefined) => (items ?? []).filter(item => item.name.trim() !== '').map(item => ({ name: item.name, value: String(resolveExpression(item.value, context)) }))
      const url = String(resolveExpression(config.url, context))
      const queryParams = resolvePairs(config.queryParams)
      const visibleQuery = queryParams.map(item => ({ name: item.name, value: SENSITIVE_LOG_KEY.test(item.name) ? '******' : item.value }))
      const multipart = config.bodyType === 'multipart'
      const binary = config.bodyType === 'binary'
      const formFields: ResolvedApiFormField[] | undefined = multipart ? (config.formFields ?? []).map(field => {
        const bound = resolveBindingInContext(field.value, context)
        const value = typeof bound === 'string' ? resolveExpression(bound, context) : bound
        if (!field.name.trim()) throw new Error('上传表单字段名称不能为空')
        if (field.type === 'file') {
          if (!isWorkflowFile(value)) throw new Error(`文件字段「${field.name}」需要选择完整的下载文件变量`)
          return { name: field.name, type: 'file', file: value }
        }
        return { name: field.name, type: 'text', value: asText(value) }
      }) : undefined
      let binaryFile: WorkflowFileReference | undefined
      if (binary) {
        const resolved = resolveBindingInContext(config.file ?? { kind: 'literal', value: '' }, context)
        if (!isWorkflowFile(resolved)) throw new Error('二进制请求体需要选择完整的文件变量')
        binaryFile = resolved
        if (['GET', 'HEAD'].includes(config.method.toUpperCase())) throw new Error('文件二进制请求体不支持 GET 或 HEAD')
      }
      if (multipart && (['GET', 'HEAD'].includes(config.method.toUpperCase()) || !formFields?.length)) throw new Error('文件表单需要 POST、PUT、PATCH 等方法并配置表单字段')
      const bodyPreview = multipart || binary ? '' : resolveRequestBodyPreview(config.body, context)
      const sentBody = binary || (!['GET', 'HEAD'].includes(config.method.toUpperCase()) && bodyPreview.trim() !== '')
      trace(`请求接口：${config.method} ${redactLogUrl(url)}`)
      trace(`请求参数（Query）：${visibleQuery.length === 0 ? '（无）' : formatLogValue(JSON.stringify(visibleQuery))}`)
      if (binary) trace(`请求体：文件二进制「${binaryFile!.fileName}」· ${binaryFile!.size} 字节 · ${binaryFile!.mimeType}`)
      else if (multipart) trace(`请求参数（文件表单）：${formFields?.map(field => `${field.name}（${field.type === 'file' ? `文件：${field.file.fileName}` : '文本'}）`).join('、')}`)
      else trace(`请求参数（Body）：${sentBody ? `\n${formatLogValue(bodyPreview, 12_000)}` : '（未发送）'}`)
      const request = { url, method: config.method, queryParams, headers: resolvePairs(config.headers), body: multipart || binary ? '' : resolveRequestBody(config.body, context), ...(multipart ? { bodyType: 'multipart' as const, formFields } : {}), ...(binaryFile === undefined ? {} : { bodyType: 'binary' as const, file: binaryFile }), responseType: config.responseType, timeoutMs: config.timeoutMs }
      let response: Awaited<ReturnType<NonNullable<BrowserDriver['requestApi']>>>
      try { response = await driver.requestApi!(request) }
      catch (error) {
        if (error instanceof ApiResponseError) trace(`响应结果：HTTP ${error.status} ${redactLogUrl(error.url)}\n${formatLogValue(error.data, 12_000)}`)
        else trace('响应结果：（未收到接口响应）')
        throw error
      }
      trace(`响应结果：HTTP ${response.status} ${redactLogUrl(response.url)}\n${formatLogValue(response.data, 12_000)}`)
      if (response.status < 200 || response.status >= 300) throw new Error(`接口返回 HTTP ${response.status}`)
      const value = config.jsonPath.trim() === '' ? response.data : walkJsonPath(response.data, config.jsonPath)
      const outputName = config.outputName || 'responseData'
      const result: Record<string, import('@graph/types.ts').JsonValue> = { [outputName]: value }
      const rawOutputName = config.rawOutputName ?? 'rawResponseData'
      if (rawOutputName.trim() !== '') result[rawOutputName] = response.data
      for (const field of config.fields ?? []) if (field.name.trim() !== '') result[field.name] = walkJsonPath(response.data, field.path)
      return { message: `已请求接口并产出 ${Object.keys(result).length} 个变量`, logs: [
        config.jsonPath.trim() === '' ? '主变量保留完整响应' : `主变量路径：${config.jsonPath}`,
        ...(rawOutputName.trim() === '' ? [] : [`原始响应变量：${rawOutputName}`]),
        ...(config.fields ?? []).filter(field => field.name.trim() !== '').map(field => `字段变量：${field.name} ← ${field.path}`),
      ], outputs: result }
    }, config.timeoutMs)
  }
  if (node.config.type === 'agent') {
    const outputs = node.config.outputs ?? []
    if (!(node.config.task ?? '').trim() || outputs.length === 0) throw new Error('Agent 结构化配置不完整，请配置任务内容和输出字段')
    const llm = (node.config.llmId !== undefined ? context.llms?.[node.config.llmId] : undefined)
      ?? context.llm
      ?? (context.llms === undefined ? undefined : Object.values(context.llms)[0])
    if (llm === undefined) throw new Error('Agent 节点未找到可用的 AI 配置')
    if (driver.generateAgent === undefined) throw new Error('当前运行器不支持 Agent 结构化模型调用')
    const task = String(resolveExpression(node.config.task, context))
    const systemPrompt = String(resolveExpression(node.config.systemPrompt, context))
    const result = await driver.generateAgent(task, systemPrompt, outputs, llm)
    if (!isJsonValue(result)) throw new Error('Agent 返回了不支持的结构化结果')
    const expected = new Set(outputs.map(field => field.name))
    const missing = outputs.filter(field => !Object.hasOwn(result, field.name)).map(field => field.name)
    const unexpected = Object.keys(result).filter(name => !expected.has(name))
    if (missing.length > 0 || unexpected.length > 0) throw new Error(`Agent 返回字段与配置不一致${missing.length > 0 ? `；缺少：${missing.join('、')}` : ''}${unexpected.length > 0 ? `；多出：${unexpected.join('、')}` : ''}`)
    const structured = Object.fromEntries(outputs.map(field => [field.name, result[field.name]]))
    return { message: `Agent 已生成 ${outputs.length} 个结构化字段`, outputs: structured }
  }
  if (node.config.type === 'image-recognition') {
    const config = node.config
    const llm = (config.llmId !== undefined ? context.llms?.[config.llmId] : undefined)
      ?? context.llm
      ?? (context.llms === undefined ? undefined : Object.values(context.llms)[0])
    if (llm === undefined) throw new Error('图片识别节点未找到可用的视觉 AI 配置')
    if (driver.recognizeImage === undefined) throw new Error('当前运行器不支持图片识别')
    if (config.cases.length === 0 || config.cases.some(item => !item.id.trim() || !item.name.trim() || !item.prompt.trim())) throw new Error('图片识别的每个分支都需要名称和判断要求')
    const maxImages = normalizeImageRecognitionMaxImages(config.maxImages)
    const value = resolveImageBindingValue(config.image, config.path, context, '待识别图片来源')
    const imageSources = await normalizeImageSources(value, { maxCount: maxImages, truncate: true })
    let comparisonSources: Awaited<ReturnType<typeof normalizeImageSources>> = []
    let comparisonNames: readonly string[] = []
    if (config.comparisonEnabled === true) {
      let comparisonValue: JsonValue
      if (config.comparisonSourceMode === 'variable') {
        if (config.comparisonImageSource === undefined) throw new Error('已启用图片对比，请先选择对比图片来源变量')
        comparisonValue = resolveImageBindingValue(config.comparisonImageSource, config.comparisonImagePath ?? '', context, '对比图片来源变量')
      } else {
        const uploaded = config.comparisonImages?.filter(item => item.dataUrl.trim()) ?? []
        const legacy = config.comparisonImage?.trim() ? [{ dataUrl: config.comparisonImage, name: config.comparisonImageName ?? '' }] : []
        const selected = uploaded.length > 0 ? uploaded : legacy
        if (selected.length === 0) throw new Error('已启用图片对比，请先上传至少一张对比图片')
        comparisonValue = selected.map(item => item.dataUrl)
        comparisonNames = selected.map(item => item.name)
      }
      try { comparisonSources = await normalizeImageSources(comparisonValue) }
      catch (error) { throw new Error(`对比图片处理失败：${error instanceof Error ? error.message : String(error)}`) }
    }
    const cases = config.cases.map(item => ({ ...item, prompt: String(resolveExpression(item.prompt, context)) }))
    const images: VisionImageInput[] = [
      ...comparisonSources.map((source, index) => ({ dataUrl: source.dataUrl, label: config.comparisonSourceMode === 'variable' ? `变量参考图 ${index + 1}` : comparisonNames[index]?.trim() || `对比参考图 ${index + 1}`, role: 'reference' as const })),
      ...imageSources.map((source, index) => ({ dataUrl: source.dataUrl, label: `待识别图片 ${index + 1}`, role: 'input' as const })),
    ]
    const comparisonPrompt = config.comparisonEnabled === true
      ? String(resolveExpression(config.comparisonPrompt ?? '', context))
      : undefined
    logProgress(images.flatMap(image => /^https?:\/\//i.test(image.dataUrl)
      ? [`${image.label} 地址：${formatLogValue(image.dataUrl.replace(/#.*$/, ''))}`]
      : []))
    const decision = await driver.recognizeImage(images, String(resolveExpression(config.instruction, context)), cases, llm, comparisonPrompt)
    const expectedBranches = cases.map(item => `case-${item.id}`)
    const expectedBranchSet = new Set(expectedBranches)
    const evaluationBranches = decision.caseEvaluations.map(item => item.branch)
    const unknownBranch = evaluationBranches.find(branch => !expectedBranchSet.has(branch))
    if (unknownBranch !== undefined) throw new Error(`视觉模型返回了未知场景「${unknownBranch}」`)
    if (new Set(evaluationBranches).size !== evaluationBranches.length) throw new Error('视觉模型重复返回了同一个场景判断')
    const missingBranch = expectedBranches.find(branch => !evaluationBranches.includes(branch))
    if (missingBranch !== undefined) throw new Error(`视觉模型没有判断场景「${missingBranch}」`)
    if (decision.caseEvaluations.length !== cases.length) throw new Error('视觉模型返回的场景判断数量与节点配置不一致')
    const comparisons = mergeVisionComparisons(decision.comparisons)
    const invalidComparison = comparisons.find(item => item.inputImageIndex < 1 || item.inputImageIndex > imageSources.length || item.referenceImageIndex !== null && (item.referenceImageIndex < 1 || item.referenceImageIndex > comparisonSources.length))
    if (invalidComparison !== undefined) throw new Error('视觉模型返回了超出图片数量范围的对比序号')
    if (comparisonSources.length > 0) {
      const comparedInputIndexes = comparisons.map(item => item.inputImageIndex)
      const missingInputIndex = imageSources.findIndex((_source, index) => !comparedInputIndexes.includes(index + 1))
      if (missingInputIndex >= 0) throw new Error(`视觉模型没有返回待识别图片 ${missingInputIndex + 1} 的对比结果`)
      if (comparisons.some(item => item.comparable && item.referenceImageIndex === null)) throw new Error('视觉模型将图片标记为可比较，但没有指定参考图片')
    }
    const expectedImageEvaluationCount = imageSources.length * cases.length
    if (decision.imageCaseEvaluations.length !== expectedImageEvaluationCount) throw new Error(`视觉模型返回的逐图场景判断数量不完整，预期 ${expectedImageEvaluationCount} 条，实际 ${decision.imageCaseEvaluations.length} 条`)
    const imageEvaluationKeys = decision.imageCaseEvaluations.map(item => `${item.inputImageIndex}:${item.branch}`)
    if (new Set(imageEvaluationKeys).size !== imageEvaluationKeys.length) throw new Error('视觉模型重复返回了同一张图片的场景判断')
    const invalidImageEvaluation = decision.imageCaseEvaluations.find(item => item.inputImageIndex < 1 || item.inputImageIndex > imageSources.length || !expectedBranchSet.has(item.branch))
    if (invalidImageEvaluation !== undefined) throw new Error('视觉模型返回了无效的逐图场景判断')
    const missingImageEvaluation = imageSources.flatMap((_source, index) => expectedBranches.map(branchId => `${index + 1}:${branchId}`)).find(key => !imageEvaluationKeys.includes(key))
    if (missingImageEvaluation !== undefined) throw new Error(`视觉模型缺少逐图场景判断「${missingImageEvaluation}」`)
    const inconsistentEvaluation = decision.caseEvaluations.find(item => {
      const related = decision.imageCaseEvaluations.filter(imageEvaluation => imageEvaluation.branch === item.branch)
      return item.matched !== (related.some(imageEvaluation => imageEvaluation.matched) && !related.some(imageEvaluation => imageEvaluation.contradicts))
    })
    if (inconsistentEvaluation !== undefined) throw new Error(`视觉模型的综合判断与逐图判断不一致：「${inconsistentEvaluation.branch}」`)
    const chosen = cases.find(item => decision.caseEvaluations.find(evaluation => evaluation.branch === `case-${item.id}`)?.matched === true)
    const chosenEvaluation = chosen === undefined ? undefined : decision.caseEvaluations.find(item => item.branch === `case-${chosen.id}`)
    const branch = chosen === undefined ? 'else' : `case-${chosen.id}`
    const label = chosen?.name ?? '否则'
    const reason = (chosenEvaluation?.evidence || decision.comparisonSummary).trim().slice(0, 500)
    const outputName = config.outputName.trim() || 'imageResult'
    const result = { branch, label, reason, imageCount: imageSources.length, comparisonEnabled: comparisonSources.length > 0, comparisonImageCount: comparisonSources.length, comparisonStatus: decision.comparisonStatus, comparisonSummary: decision.comparisonSummary, comparisons, imageCaseEvaluations: decision.imageCaseEvaluations, caseEvaluations: decision.caseEvaluations, confidence: chosenEvaluation?.confidence ?? 0 }
    const evaluationLogs = cases.map(item => {
      const evaluation = decision.caseEvaluations.find(candidate => candidate.branch === `case-${item.id}`)
      const matchedImages = decision.imageCaseEvaluations.filter(candidate => candidate.branch === `case-${item.id}` && candidate.matched).map(candidate => candidate.inputImageIndex)
      return `场景判断「${item.name}」：${evaluation?.matched === true ? `命中（图片 ${matchedImages.join('、')}）` : '不命中'}（置信度 ${Math.round((evaluation?.confidence ?? 0) * 100)}%）`
    })
    return { message: `已综合识别 ${imageSources.length} 张图片，进入「${label}」${reason ? `：${reason}` : ''}`, branch, outputs: { [outputName]: result }, logs: [`本节点最多识别 ${maxImages} 张待识别图片`, ...(decision.preparationLogs ?? []), ...evaluationLogs, `图片识别实际分支：${branch}`] }
  }
  if (node.config.type === 'condition') {
    const check = async (): Promise<{ matched: boolean; message: string }> => {
      if (driver.currentUrl !== undefined) context.page.url = driver.currentUrl()
      if (node.config.mode === 'ai') {
        const llm = (node.config.llmId !== undefined ? context.llms?.[node.config.llmId] : undefined)
          ?? context.llm
          ?? (context.llms === undefined ? undefined : Object.values(context.llms)[0])
        if (llm === undefined) throw new Error('AI 条件节点未找到可用的 AI 配置')
        if (driver.generateCondition === undefined) throw new Error('当前运行器不支持 AI 条件结构化判断')
        const value = walkJsonPath(resolveBindingInContext(node.config.left, context), node.config.path)
        const content = typeof value === 'string' ? value : JSON.stringify(value)
        const prompt = String(resolveExpression(node.config.aiPrompt ?? '', context))
        if (prompt.trim() === '') throw new Error('AI 条件节点需要填写判断提示词')
        const decision = await driver.generateCondition(content, prompt, llm)
        const reason = decision.reason.trim()
        return {
          matched: decision.matched,
          message: `AI 判断${decision.matched ? '满足' : '不满足'}条件${reason === '' ? '' : `：${reason}`}`,
        }
      }
      if (node.config.clauses !== undefined && node.config.clauses.length > 0 && node.config.mode !== 'url' && node.config.mode !== 'element') {
        const results = node.config.clauses.map(clause => {
          const actual = walkJsonPath(resolveBindingInContext(clause.binding, context), clause.path ?? '')
          const expected = clause.value ?? ''
          if (clause.operator === 'isEmpty') return isEmptyValue(actual)
          if (clause.operator === 'isNotEmpty') return !isEmptyValue(actual)
          if (clause.operator === 'contains') return asText(actual).includes(String(expected))
          if (clause.operator === 'notEquals') return typeof expected === 'boolean' ? actual !== expected : actual !== expected && asText(actual) !== String(expected)
          if (clause.operator === 'greaterThan') return Number(asText(actual)) > Number(expected)
          if (clause.operator === 'lessThan') return Number(asText(actual)) < Number(expected)
          return typeof expected === 'boolean' ? actual === expected : actual === expected || asText(actual) === String(expected)
        })
        const matched = node.config.logic === 'or' ? results.some(Boolean) : results.every(Boolean)
        return { matched, message: matched ? '多条件判断满足' : '多条件判断不满足' }
      }
      if (node.config.mode === 'url') {
        const url = driver.currentUrl?.() ?? context.page.url
        const matched = node.config.operator === 'contains' ? url.includes(node.config.equals) : url === node.config.equals
        return { matched, message: matched ? `URL 条件满足：${url}` : `URL 条件不满足：${url}` }
      }
      if (node.config.mode === 'element') {
        if (driver.elementState === undefined) throw new Error('当前浏览器驱动不支持元素判断')
        const state = await driver.elementState(String(resolveExpression(selectorText(node.config.selector ?? ''), context)))
        const matched = node.config.operator === 'visible' ? state.visible : state.exists
        return { matched, message: matched ? '页面元素条件满足' : '页面元素条件不满足' }
      }
      const value = walkPath(resolveBindingInContext(node.config.left, context), node.config.path)
      const matched = value === node.config.equals
      return { matched, message: matched ? `条件满足（${value}）` : `条件不满足（${value}）` }
    }
    let result = await check()
    if (!result.matched && node.config.waitForCondition === true) {
      const timeout = Math.max(0, node.config.waitTimeoutMs ?? 10000)
      const interval = Math.max(50, node.config.pollIntervalMs ?? 500)
      const deadline = Date.now() + timeout
      while (Date.now() < deadline) {
        await new Promise(resolve => { setTimeout(resolve, Math.min(interval, Math.max(0, deadline - Date.now()))) })
        result = await check()
        if (result.matched) break
      }
      if (!result.matched) result = { ...result, message: `${result.message}（等待 ${timeout}ms 后超时）` }
    }
    const branch = result.matched ? 'matched' : 'else'
    return { message: `${result.message}，将进入「${branch}」分支`, branch, logs: [`条件节点实际分支：${branch}`] }
  }
  if (node.config.type === 'switch') {
    const config = node.config
    const value = walkJsonPath(resolveBindingInContext(config.left, context), config.path)
    if (config.mode === 'ai') {
      const llm = (config.llmId !== undefined ? context.llms?.[config.llmId] : undefined)
        ?? context.llm
        ?? (context.llms === undefined ? undefined : Object.values(context.llms)[0])
      if (llm === undefined) throw new Error('多路判断未找到可用的 AI 配置')
      if (driver.generateSwitch === undefined) throw new Error('当前运行器不支持 AI 场景结构化判断')
      const cases = config.cases.map((name, index) => ({ id: `case-${index}`, name, prompt: String(resolveExpression(config.casePrompts?.[index] ?? '', context)) }))
      if (cases.length === 0 || cases.some(item => item.prompt.trim() === '')) throw new Error('AI 多路判断的每个分支都需要填写场景提示词')
      const data = typeof value === 'string' ? value : JSON.stringify(value)
      const resolvedSupplementalContext = resolveExpression(config.aiContext ?? '', context)
      const supplementalContext = typeof resolvedSupplementalContext === 'string'
        ? resolvedSupplementalContext
        : JSON.stringify(resolvedSupplementalContext, null, 2)
      const decision = await driver.generateSwitch(data, cases, String(resolveExpression(config.aiSystemPrompt ?? '', context)), llm, supplementalContext)
      const chosen = cases.find(item => item.id === decision.branch)
      if (chosen === undefined && decision.branch !== 'else') throw new Error(`AI 多路判断返回了未知分支「${decision.branch}」`)
      const reason = decision.reason.trim().slice(0, 500)
      const reasonOutputName = config.reasonOutputName?.trim() || 'reason'
      return { message: chosen === undefined ? `AI 判断进入「否则」${reason ? `：${reason}` : ''}` : `AI 判断进入「${chosen.name}」${reason ? `：${reason}` : ''}`, branch: chosen?.id ?? 'else', outputs: { [reasonOutputName]: reason }, logs: [`AI 场景判断结果：${chosen?.name ?? '否则'}`, `判断依据已写入变量：${reasonOutputName}`] }
    }
    const index = findSwitchCaseIndex(config, value)
    return { message: index >= 0 ? `走分支 ${index + 1}（${value}）` : `走否则分支（${value}）`, branch: index >= 0 ? `case-${index}` : 'else' }
  }
  if (node.config.type === 'list-row-action') {
    const config = node.config
    const bound = resolveBindingInContext(config.source, context)
    const source = config.sourcePath.trim() === '' ? bound : walkJsonPath(bound, config.sourcePath)
    // Replaying a failed AI operation could repeat writes or clicks from earlier groups.
    const aiAttemptsPerGroup = config.matchedActions.reduce((total, action) => (
      total + (action.type === 'type' && action.aiFill?.enabled ? listRowAiFillAttempts(action.aiFill.maxAttempts) : 0)
    ), 0)
    const hasAiFill = aiAttemptsPerGroup > 0
    const pageActionBudget = Math.max(1, config.matchedActions.length + config.maxDeleteCount)
    const aiBudget = Array.isArray(source) ? source.length * aiAttemptsPerGroup : 0
    const timeout = Math.min(2_147_483_647, node.execution.timeoutMs * (pageActionBudget + aiBudget) + (recoveryEnabled ? PAGE_RECOVERY_MS + node.execution.timeoutMs : 0))
    return runAttempt(async (trace): Promise<StepResult> => {
      if (driver.operateListRows === undefined) throw new Error('当前浏览器驱动不支持列表行操作')
      if (!Array.isArray(source)) throw new Error('目标数据必须是数组；请检查数据源和字段路径')
      const generate = driver.generateListAiFill?.bind(driver)
      const aiModels = config.matchedActions.map((action, index) => {
        if (action.type !== 'type' || !action.aiFill?.enabled) return undefined
        if (!generate) throw new Error('当前运行器不支持列表行 AI 填值')
        const id = action.aiFill.llmId?.trim()
        const models = Object.values(context.llms ?? {})
        const llm = id
          ? models.find(model => model.id === id) ?? (context.llm?.id === id ? context.llm : undefined)
          : context.llm?.enabled ? context.llm : models.find(model => model.enabled)
        const label = `操作 ${index + 1} 的 AI 填值`
        if (!llm) {
          if (id) {
            const lookup = options.listRowAiModelLookup
            if (lookup?.notFoundIds.includes(id)) {
              throw new Error(`${label}无法加载模型（ID：${id}）。RPA 服务 ${lookup.serviceHost} 按 ID 查询返回 HTTP 404（40411）`)
            }
            throw new Error(`${label}在本次运行加载的配置中找不到模型（ID：${id}）`)
          }
          throw new Error(`${label}找不到已启用的默认模型，请在工作台的 AI 配置中启用模型`)
        }
        if (!llm.enabled) throw new Error(`${label}选择的模型「${llm.name}」未启用，请在工作台的 AI 配置中启用它，或选择其他已启用模型`)
        trace(`${label}使用模型「${llm.name}」（ID：${llm.id.split('::llm::').at(-1)}）`)
        return { llm, prompt: action.aiFill.prompt, maxAttempts: listRowAiFillAttempts(action.aiFill.maxAttempts) }
      })
      const aiFillSignal = hasAiFill
        ? AbortSignal.any([AbortSignal.timeout(Math.max(1, timeout - 50)), ...(iteration ? [iteration.signal] : [])])
        : undefined
      const matchFieldNames = config.matchFields.map(field => field.dataPath)
      const items: ListRowOperationRequest['items'] = source.map((item, index) => ({
        index,
        matchValues: config.matchFields.map(field => rowTemplateText(walkJsonPath(item, field.dataPath))),
        actionValues: config.matchedActions.map(action => resolveMatchedActionValue(action, item, index, context)),
        firstActionValues: config.matchedActions.map(action => action.type === 'type' || action.type === 'select' ? resolveRowTemplate(action.firstValue ?? '', item, index, context) : ''),
        remainingActionValues: config.matchedActions.map(action => action.type === 'type' || action.type === 'select' ? resolveRowTemplate(action.remainingValue ?? '', item, index, context) : ''),
        ...(hasAiFill ? { fillWithAi: (async (step, rows, signal, validateValues) => {
          const model = aiModels[step]
          if (!model || !generate) throw new Error('AI 填值配置缺失')
          const prompt = requireText(resolveRowTemplate(model.prompt, item, index, context), `操作 ${step + 1} 的 AI 提示词`)
          const input = { prompt, item: redactLogValue(item), matchFields: matchFieldNames, rows }
          const label = `目标数据第 ${index + 1} 条，操作 ${step + 1}：AI 填值`
          let failure = ''
          for (let attempt = 1; attempt <= model.maxAttempts; attempt += 1) {
            signal.throwIfAborted()
            const requestController = new AbortController()
            const cancel = () => requestController.abort(signal.reason)
            signal.addEventListener('abort', cancel, { once: true })
            let values: readonly string[] | undefined
            try {
              const output = await withTimeout(() => generate(input, model.llm, requestController.signal), node.execution.timeoutMs, requestController)
              values = orderedAiFillValues(output, rows.length)
            } catch (error) {
              signal.throwIfAborted()
              failure = safeErrorMessage(error)
            } finally {
              signal.removeEventListener('abort', cancel)
            }
            if (values !== undefined) {
              const invalid = await validateValues?.(values)
              signal.throwIfAborted()
              if (invalid === undefined) return values
              failure = invalid
            }
            if (attempt < model.maxAttempts) trace(`${label}第 ${attempt}/${model.maxAttempts} 次失败，将重试：${failure}`)
          }
          throw new Error(`${label}尝试 ${model.maxAttempts} 次后失败：${failure}`)
        }) satisfies ListRowAiFill } : {}),
      }))
      const classContainsSelector = (value: string): string => {
        const normalized = value.trim()
        const selectorMatch = normalized.match(/^\[class\*=(["'])(.*?)\1\]$/)
        const classValue = selectorMatch?.[2] ?? normalized
        const boundaryValue = classValue.includes('__') && !classValue.includes('--') ? `${classValue}--` : classValue
        return `[class*=${JSON.stringify(boundaryValue)}]`
      }
      trace(`准备同步列表：目标数据 ${items.length} 条；匹配字段 ${config.matchFields.length} 个；匹配后操作 ${config.matchedActions.length} 个`)
      trace(`列表作用域：容器=${config.containerSelector?.trim() || '整个页面'}；行规则=${config.rowSelectorMode === 'class-contains' ? `class 包含「${config.rowSelector}」` : config.rowSelector}`)
      trace(`关联操作行：${config.actionRowOffset === 1 ? '主行的下一条同级行' : config.actionRowOffset === -1 ? '主行的上一条同级行' : '主行'}`)
      config.matchFields.forEach((field, index) => { trace(`匹配字段 ${index + 1}：页面=${field.selectorMode === 'class-contains' ? `class 包含「${field.rowSelector}」` : field.rowSelector}；数据路径=${field.dataPath}；匹配=${field.matchMode === 'contains' ? '包含' : '完全匹配'}；读取=${field.readMode}`) })
      config.matchedActions.forEach((action, index) => { trace(`匹配后操作 ${index + 1}：${action.type}；行内目标=${action.selector}${action.type !== 'click' && action.dataPath?.trim() ? `；数据字段=${action.dataPath.trim()}` : ''}`) })
      trace(`异常策略：缺失=${config.missingMatchAction}；重复=${config.duplicateMatchAction}；空数据=${config.emptySourceAction}；未匹配页面行=${config.unmatchedMode}`)
      const listPage = recoveryEnabled ? driver.currentUrl?.() ?? '' : ''
      const result = await driver.operateListRows({
        containerSelector: String(resolveExpression(config.containerSelector ?? '', context)),
        rowSelectorMode: config.rowSelectorMode === 'class-contains' ? 'class-contains' : 'css',
        rowSelector: requireText(String(resolveExpression(config.rowSelector, context)), '行选择器'),
        actionRowOffset: config.actionRowOffset === -1 || config.actionRowOffset === 1 ? config.actionRowOffset : 0,
        matchFields: config.matchFields.map(field => {
          const selectorValue = String(resolveExpression(field.rowSelector, context))
          return { selector: field.selectorMode === 'class-contains' ? classContainsSelector(selectorValue) : selectorValue, matchMode: field.matchMode === 'contains' ? 'contains' : 'exact', readMode: field.readMode, attribute: field.attribute, trim: field.trim !== false, ignoreCase: field.ignoreCase === true }
        }),
        items,
        actions: config.matchedActions.map(action => {
          const selector = String(resolveExpression(action.selector, context))
          const applyTo = action.applyTo ?? 'all'
          if (action.type === 'type') {
            const ai = action.aiFill
            return ai?.enabled ? {
              type: 'type', selector: requireText(selector, 'AI 填值的行内目标选择器'), inputMode: 'replace',
              aiFill: { includeRowText: ai.includeRowText, includeCurrentValue: ai.includeCurrentValue },
            } : { type: 'type', selector, inputMode: action.inputMode ?? 'replace', applyTo, remainingValue: action.remainingValue }
          }
          if (action.type === 'select') return { type: 'select', selector, applyTo, remainingValue: action.remainingValue }
          if (action.type === 'upload') return { type: 'upload', selector, applyTo, triggerSelector: String(resolveExpression(action.triggerSelector ?? '', context)) }
          return { type: 'click', selector, applyTo }
        }),
        unmatchedMode: config.unmatchedMode,
        deleteSelector: String(resolveExpression(config.deleteSelector, context)),
        confirmSelector: String(resolveExpression(config.confirmSelector ?? '', context)),
        waitAfterDeleteMs: config.waitAfterDeleteMs,
        maxDeleteCount: config.maxDeleteCount,
        missingMatchAction: config.missingMatchAction,
        duplicateMatchAction: config.duplicateMatchAction === 'first' ? 'first' : 'all',
        emptySourceAction: config.emptySourceAction,
        timeoutMs: node.execution.timeoutMs,
        aiFillSignal,
        ...(recoveryEnabled ? {
          recoverySignal: operationSignal,
          onActionDispatched: markRecoveryMutation,
          recoverScan: async (selector: string, error: unknown) => {
            await recoverFailure(selector, 'list', error, listPage)
            operationSignal?.throwIfAborted()
            if (driver.currentUrl?.() !== listPage) throw error
          },
        } : {}),
        trace,
      })
      trace(`列表行操作完成：匹配 ${result.matchedCount} 行，更新 ${result.updatedCount} 行，删除 ${result.deletedCount} 行，剩余 ${result.finalPageRows} 行`)
      return { message: `列表行操作完成：更新 ${result.updatedCount} 行，删除 ${result.deletedCount} 行`, outputs: { [config.outputName || 'listOperationResult']: result as unknown as JsonValue } }
    }, timeout, allowRetry && !hasAiFill && !recoveryEnabled)
  }
  if (node.config.type === 'page-action') {
    const config = node.config
    const dropdownWaitTimeoutMs = Math.max(node.execution.timeoutMs, 15_000)
    const dropdownWaitCount = config.steps.reduce((count, step, index) => {
      const next = config.steps[index + 1]
      return count + (step.type === 'click' && next?.type === 'click' && isPickedDropdownOption(selectorText(next.selector)) ? 1 : 0)
    }, 0)
    // Each enabled wait is sequential. Include all stage budgets and explicit
    // delays, leaving a small margin so the driver's specific error wins over
    // the outer guard instead of being replaced by a generic node timeout.
    const pageActionTimeoutMs = config.steps.reduce((total, step) => {
      const stages = step.type === 'click' ? 1 + Number(Boolean(step.beforeHover)) + Number(Boolean(step.waitForVisible)) + Number(step.waitUntilEnabled === true) + Number(step.waitForLoading === true) + Number(recoveryEnabled) : 1
      const operationMs = step.type === 'wait' ? Math.max(node.execution.timeoutMs, step.ms) : stages * node.execution.timeoutMs
      const recoveryMs = recoveryEnabled && (step.type === 'click' || step.type === 'wait' || step.type === 'extract') ? PAGE_RECOVERY_MS + node.execution.timeoutMs : 0
      return total + operationMs + recoveryMs + Math.max(0, step.waitAfterMs ?? 0)
    }, 1_000) + dropdownWaitCount * dropdownWaitTimeoutMs
    return runAttempt(async (trace): Promise<StepResult> => {
      const result: Record<string, import('@graph/types.ts').JsonValue> = {}
      let lastOpenedUrl = ''
      let dispatchedAction = false
      for (const [stepIndex, step] of config.steps.entries()) {
        iteration?.signal.throwIfAborted()
        if (recoveryEnabled) operationSignal?.throwIfAborted()
        const waitForVisible = (ms: number, selector: string) => waitWithRecovery(selector, 'visible', () => driver.waitFor(ms, selector), stepIndex + 1)
        trace(`页面步骤 ${stepIndex + 1}/${config.steps.length} 开始：${step.type}`)
        try {
          const previousStep = config.steps[stepIndex - 1]
          const nextStep = config.steps[stepIndex + 1]
          const duplicatedDropdownTrigger = step.type === 'click'
            && previousStep?.type === 'click'
            && nextStep?.type === 'click'
            && pickedSelectorsTargetSameElement(selectorText(previousStep.selector), selectorText(step.selector))
            && isPickedDropdownOption(selectorText(nextStep.selector))
          if (duplicatedDropdownTrigger) {
            const optionSelector = String(resolveExpression(selectorText(nextStep.selector), context))
            trace(`页面步骤 ${stepIndex + 1}/${config.steps.length} 跳过重复触发器，自动等待下拉选项出现：${displaySelector(optionSelector)}`)
            try {
              await waitForVisible(dropdownWaitTimeoutMs, optionSelector)
            } catch (error) {
              const detail = error instanceof Error ? error.message : String(error)
              throw new Error(`点击下拉框后未等到选项「${displaySelector(optionSelector)}」出现（${dropdownWaitTimeoutMs}ms）；请检查触发器是否打开下拉框，或选项是否仍在异步加载：${detail}`, { cause: error })
            }
            trace(`下拉选项已出现：${displaySelector(optionSelector)}`)
            continue
          }
          if (step.type === 'open') {
            lastOpenedUrl = String(resolveExpression(step.url, context)).trim()
            if (lastOpenedUrl === '') throw new Error('打开网址为空；请检查 URL 字段和其中引用的变量')
            await driver.openPage(lastOpenedUrl, node.execution.timeoutMs)
          }
          if (step.type === 'hover') await driver.hover?.(String(resolveExpression(selectorText(step.selector), context)), node.execution.timeoutMs)
          if (step.type === 'wait') await waitForVisible(step.ms, String(resolveExpression(selectorText(step.selector ?? ''), context)))
          if (step.type === 'click') {
            if (step.beforeHover) await driver.hover?.(String(resolveExpression(selectorText(step.beforeHover), context)), node.execution.timeoutMs)
            if (step.waitForVisible) await waitForVisible(node.execution.timeoutMs, String(resolveExpression(selectorText(step.waitForVisible), context)))
            const target = requireText(String(resolveExpression(selectorText(step.selector), context)), '点击目标选择器')
            if (step.optionValue !== undefined && driver.selectOption !== undefined) {
              operationSignal?.throwIfAborted()
              dispatchedAction = true
              markRecoveryMutation()
              await driver.selectOption(target, String(resolveExpression(step.optionValue, context)), node.execution.timeoutMs)
            }
            else {
              const waitUntilEnabled = async (): Promise<void> => {
                if (step.waitUntilEnabled !== true) return
                if (driver.waitUntilEnabled === undefined) throw new Error('当前浏览器驱动不支持等待按钮可点击')
                trace(`等待目标可点击：${displaySelector(target)}`)
                await driver.waitUntilEnabled(target, node.execution.timeoutMs)
                trace('目标已可点击')
              }
              let currentClickDispatched = false
              const beforeDispatch = (): void => {
                operationSignal?.throwIfAborted()
                currentClickDispatched = true
                dispatchedAction = true
                markRecoveryMutation()
              }
              const runPreparedClick = async (click: PreparedPageClick): Promise<void> => {
                try { await click(beforeDispatch, operationSignal) }
                catch (error) {
                  if (currentClickDispatched) trace('点击已发出，跳过 AI 点击修正以避免重复操作')
                  throw error
                }
              }
              if (recoveryEnabled && driver.preparePageClick) {
                operationSignal?.throwIfAborted()
                const pageUrl = driver.currentUrl?.() ?? ''
                try {
                  await waitUntilEnabled()
                  const prepared = await driver.preparePageClick(target, node.execution.timeoutMs, operationSignal)
                  trace(`核对点击目标：${displaySelector(target)}`)
                  await runPreparedClick(prepared)
                } catch (error) {
                  if (currentClickDispatched) throw error
                  const recovered = await recoverFailure(target, 'click', error, pageUrl, stepIndex + 1)
                  if (typeof recovered !== 'function') throw new Error('AI 修正未能确认点击目标')
                  trace('使用 AI 修正后的定位进行点击')
                  await runPreparedClick(recovered)
                }
              } else {
                await waitUntilEnabled()
                trace(`定位并点击目标：${displaySelector(target)}`)
                beforeDispatch()
                await driver.click(target, node.execution.timeoutMs, locator => trace(`实际定位：${locator}`))
              }
              trace('点击动作完成')
            }
            if (nextStep?.type === 'click' && isPickedDropdownOption(selectorText(nextStep.selector))) {
              const optionSelector = String(resolveExpression(selectorText(nextStep.selector), context))
              trace(`点击后自动等待下拉选项出现：${displaySelector(optionSelector)}`)
              try {
                await waitForVisible(dropdownWaitTimeoutMs, optionSelector)
              } catch (error) {
                const detail = error instanceof Error ? error.message : String(error)
                throw new Error(`点击下拉框后未等到选项「${displaySelector(optionSelector)}」出现（${dropdownWaitTimeoutMs}ms）；请检查触发器是否打开下拉框，或选项是否仍在异步加载：${detail}`, { cause: error })
              }
              trace(`下拉选项已出现：${displaySelector(optionSelector)}`)
            }
            if (step.waitForLoading === true) {
              if (driver.waitForLoading === undefined) throw new Error('当前浏览器驱动不支持等待加载遮罩')
              const loadingSelector = String(resolveExpression(selectorText(step.loadingSelector ?? ''), context)).trim()
              trace('正在检查点击后的加载状态')
              let detected = true
              await waitWithRecovery(loadingSelector, 'hidden', async () => {
                detected = await driver.waitForLoading!(loadingSelector, node.execution.timeoutMs)
              }, stepIndex + 1)
              trace(detected ? `点击后检测到加载状态并已等待完成${loadingSelector ? `：${loadingSelector}` : ''}` : '点击后未检测到加载遮罩，继续执行')
            }
          }
          if (step.type === 'type') {
            let text: string
            if (step.ai?.enabled === true) {
              const llm = (step.ai.llmId !== undefined ? context.llms?.[step.ai.llmId] : undefined)
                ?? context.llm
                ?? (context.llms === undefined ? undefined : Object.values(context.llms)[0])
              if (step.ai.prompt.trim() === '') throw new Error('AI 生成内容的提示词不能为空')
              if (llm === undefined) throw new Error('AI 生成内容未找到可用的 AI 配置')
              if (driver.generateText === undefined) throw new Error('当前浏览器驱动不支持 AI 文本生成')
              text = await driver.generateText(String(resolveExpression(step.ai.prompt, context)), llm)
            } else {
              const bound = resolveBindingInContext(step.value, context)
              text = asText(resolveExpression(asText(bound), context))
            }
            const inputMode = step.inputMode ?? 'replace'
            operationSignal?.throwIfAborted()
            markRecoveryMutation()
            trace(`页面步骤 ${stepIndex + 1}/${config.steps.length} 输入方式：${inputMode === 'append' ? '拼接到原内容后面' : '替换原内容'}`)
            if (step.inputFormat === 'html') await driver.type(String(resolveExpression(selectorText(step.selector), context)), text, node.execution.timeoutMs, inputMode, 'html')
            else await driver.type(String(resolveExpression(selectorText(step.selector), context)), text, node.execution.timeoutMs, inputMode)
          }
          if (step.type === 'upload') {
            if (driver.uploadFileFromUrl === undefined) throw new Error('当前浏览器驱动不支持从链接上传文件')
            const source = resolveBindingInContext(step.file, context)
            const url = requireText(typeof source === 'string' ? source : String(source), '文件链接')
            const selector = String(resolveExpression(selectorText(step.selector), context)).trim()
            const triggerSelector = String(resolveExpression(selectorText(step.triggerSelector ?? ''), context)).trim()
            if (selector === '' && triggerSelector === '') throw new Error('请填写隐藏文件控件选择器，或选择页面上的上传按钮')
            operationSignal?.throwIfAborted()
            trace(`正在从所选链接下载文件：${redactLogUrl(url)}，并交给浏览器上传控件`)
            dispatchedAction = true
            markRecoveryMutation()
            const uploaded = await driver.uploadFileFromUrl(selector, url, node.execution.timeoutMs, triggerSelector || undefined)
            trace(`文件已上传：${uploaded.fileName} · ${uploaded.mimeType} · ${uploaded.size} 字节`)
          }
          if (step.type === 'extract') {
            const selector = String(resolveExpression(selectorText(step.selector), context))
            const selectedLlm = step.ai?.llmId !== undefined ? context.llms?.[step.ai.llmId] : context.llm
            if (step.ai?.enabled === true) {
              if (step.ai.fields.length === 0) throw new Error(`页面操作抽取「${step.outputName}」未配置 AI 字段`)
              if (driver.extractListAi === undefined || selectedLlm === undefined) throw new Error(`页面操作抽取「${step.outputName}」未找到 AI 配置`)
              const fields = step.ai.fields
              const prompt = step.ai.prompt ?? ''
              result[step.outputName] = await readWithRecovery(selector, 'list', current => driver.extractListAi!(current, fields, prompt, selectedLlm), stepIndex + 1)
            } else result[step.outputName] = await readWithRecovery(selector, 'read', current => driver.extract(current, node.execution.timeoutMs), stepIndex + 1)
          }
          if ((step.waitAfterMs ?? 0) > 0) await driver.waitFor(step.waitAfterMs ?? 0, '')
          if (driver.currentUrl !== undefined) context.page.url = driver.currentUrl()
          trace(`页面步骤 ${stepIndex + 1}/${config.steps.length} 完成：${step.type}`)
        } catch (error) {
          const reason = safeErrorMessage(error)
          const pageUrl = driver.currentUrl?.() ?? ''
          const navigation = (lastOpenedUrl ? `；请求打开：${redactLogUrl(lastOpenedUrl)}` : '')
            + (driver.currentUrl ? `；浏览器当前地址：${pageUrl ? redactLogUrl(pageUrl) : '(空)'}` : '')
          const message = `第 ${stepIndex + 1} 步 ${step.type} 失败：${reason}${navigation}`
          if (error instanceof FileDownloadError) throw new FileDownloadError(message)
          if (recoveryEnabled && dispatchedAction) throw new Error(`${message}；本节点已进入点击或上传的执行阶段，停止重试`)
          if (config.refreshOnRetry && isTransientPageError(error)) {
            if (dispatchedAction) throw new Error(`${message}；已尝试点击或上传，停止重试以避免重复提交`)
            if (!('ai' in step && step.ai?.enabled)) throw new RecoverablePageError(message)
          }
          throw new Error(message)
        }
      }
      return { message: `已完成 ${config.steps.length} 个页面操作`, outputs: Object.keys(result).length > 0 ? result : undefined }
    }, pageActionTimeoutMs, allowRetry && !recoveryEnabled)
  }
  if (node.config.type === 'wait') {
    const config = node.config
    const configuredTimeout = recoveryEnabled ? Math.max(node.execution.timeoutMs, config.ms + 1_000) + PAGE_RECOVERY_MS : undefined
    return runAttempt(async () => {
      const selector = String(resolveExpression(selectorText(config.selector), context))
      const mode = config.mode ?? (selector.trim() ? 'visible' : 'duration')
      const startedAt = Date.now()
      if (mode === 'duration') {
        await driver.waitFor(config.ms, '')
        return { message: `已等待 ${config.ms}ms` }
      }
      const target = requireText(selector, '等待元素选择器')
      await waitWithRecovery(target, mode, () => driver.waitForCondition?.(config.ms, target, mode) ?? driver.waitFor(config.ms, target, mode))
      return { message: `元素已${mode === 'visible' ? '出现' : '消失'}：${displaySelector(selector)}（等待 ${Date.now() - startedAt}ms）` }
    }, configuredTimeout, allowRetry && !recoveryEnabled)
  }
  return runAttempt(async (trace): Promise<StepResult> => {
    const config = node.config
    if (config.type === 'open-page') {
      const url = requireText(String(resolveExpression(config.url, context)), 'URL')
      trace(`准备打开页面：${redactLogUrl(url)}`)
      await driver.openPage(url, node.execution.timeoutMs)
      return { message: `已打开 ${redactLogUrl(url)}`, outputs: { url } satisfies NodeOutputs }
    }
    if (config.type === 'click') {
      const selector = requireText(String(resolveExpression(selectorText(config.selector), context)), '选择器')
      trace(`准备点击元素：选择器已解析（${selector.length} 字）`)
      const hover = String(resolveExpression(selectorText(config.beforeHover ?? ''), context))
      if (hover.trim() !== '') {
        if (driver.hover === undefined) throw new Error('当前浏览器驱动不支持 Hover')
        await driver.hover(hover)
      }
      const waitVisible = String(resolveExpression(selectorText(config.waitForVisible ?? ''), context))
      if (waitVisible.trim() !== '') await driver.waitFor(node.execution.timeoutMs, waitVisible)
      if (config.waitUntilEnabled === true) {
        if (driver.waitUntilEnabled === undefined) throw new Error('当前浏览器驱动不支持等待按钮可点击')
        await driver.waitUntilEnabled(selector, node.execution.timeoutMs)
      }
      await driver.click(selector)
      return { message: `已点击 ${displaySelector(selector)}` }
    }
    if (config.type === 'type') {
      const selector = requireText(String(resolveExpression(selectorText(config.selector), context)), '选择器')
      const text = walkPath(resolveExpression(String(resolveBindingInContext(config.text, context)), context), config.path)
      trace(`准备输入：选择器已解析（${selector.length} 字）；内容 ${String(text).length} 字（内容不记录）`)
      await driver.type(selector, text)
      return { message: `已向元素输入 ${String(text).length} 字（内容不记录）` }
    }
    if (config.type === 'set-variable') {
      const bound = resolveBindingInContext(config.value, context)
      const raw = typeof bound === 'string' && (config.value.kind === 'literal' || config.interpolate === true) ? resolveExpression(bound, context) : bound
      let value = config.path.trim() === '' ? raw : walkPath(raw, config.path)
      if (config.requiredInput !== undefined) {
        const empty = isEmptyValue(value)
        const type = config.requiredInput.type
        // Account identifiers are often entered or produced as numbers even
        // when a subflow declares them as strings. Normalize them at the
        // boundary so downstream nodes consistently receive a string.
        if (type === 'string' && typeof value === 'number' && Number.isFinite(value)) value = String(value)
        // Conversely, runtime text inputs may contain only digits while the
        // subflow declares the input as numeric. Coerce only valid finite
        // numeric text; arbitrary strings still fail the declared type check.
        if (type === 'number' && typeof value === 'string' && value.trim() !== '') {
          const numericValue = Number(value)
          if (Number.isFinite(numericValue)) value = numericValue
        }
        const typeMatches = type === 'array' ? Array.isArray(value)
          : type === 'object' ? typeof value === 'object' && value !== null && !Array.isArray(value)
            : typeof value === type
        if ((empty && type === 'string') || (value === null && type !== 'object') || !typeMatches) {
          throw new Error(`子流程必填输入「${config.requiredInput.name}」需要${type}类型的值`)
        }
      }
      const target = setVariableTarget(config)
      if (!target) throw new Error(config.outputMode === 'update' ? '覆盖已有变量时，请选择要覆盖的变量' : '请填写变量名')
      value = convertSetVariableValue(value, config.valueType, target)
      assignVariable(context, target, value)
      return { message: `已${config.outputMode === 'update' ? '覆盖' : '设置'}变量 ${target}`, logs: [`变量值概要：${target} = ${value === null ? 'null' : Array.isArray(value) ? `数组(${value.length}项)` : typeof value === 'object' ? `对象(${Object.keys(value).length}字段)` : typeof value === 'string' ? `文本(${value.length}字)` : typeof value}（具体值不记录）`] }
    }
    if (config.type === 'transform') {
      const input = resolveBindingInContext(config.input, context)
      const text = typeof input === 'string' ? input : JSON.stringify(input)
      const pattern = String(resolveExpression(config.pattern, context))
      const replacement = String(resolveExpression(config.replacement, context))
      let result: unknown = text
      if (config.operation === 'trim') result = text.trim()
      if (config.operation === 'uppercase') result = text.toUpperCase()
      if (config.operation === 'lowercase') result = text.toLowerCase()
      if (config.operation === 'regex') {
        const match = new RegExp(pattern).exec(text)
        result = match?.[1] ?? match?.[0] ?? ''
      }
      if (config.operation === 'replace') result = text.replaceAll(pattern, replacement)
      if (config.operation === 'json-parse') result = JSON.parse(text) as unknown
      if (config.operation === 'json-stringify') result = JSON.stringify(input)
      if (!isJsonValue(result)) throw new Error('转换结果不是有效 JSON 值')
      return { message: `已完成${config.operation}转换`, outputs: { [config.outputName || 'result']: result } }
    }
    if (config.type === 'code') {
      const input: Record<string, import('@graph/types.ts').JsonValue> = {}
      for (const item of config.inputs ?? []) if (item.name.trim() !== '') input[item.name] = resolveBindingInContext(item.binding, context)
      if ((config.inputs ?? []).length === 0) input.value = resolveBindingInContext(config.input, context)
      const raw = runWorkflowCode(config.code, input, context.variables, node.execution.timeoutMs)
      const declared = config.outputs ?? []
      const rawObject = typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? raw as Readonly<Record<string, import('@graph/types.ts').JsonValue>> : undefined
      const result: Readonly<Record<string, import('@graph/types.ts').JsonValue>> = declared.length === 0 && config.outputs === undefined
        ? { [config.outputName || 'result']: raw }
        : (rawObject === undefined ? (() => { throw new Error('代码必须返回对象，并包含已声明的输出字段') })() : declared.length === 0 ? rawObject : Object.fromEntries(declared.map(item => {
          if (!item.name.trim()) throw new Error('请为代码输出填写变量名')
          if (!(item.name in rawObject)) throw new Error(`代码未返回已声明变量「${item.name}」`)
          const value = rawObject[item.name]
          const matches = item.valueType === undefined || item.valueType === 'any' || (item.valueType === 'array' ? Array.isArray(value) : item.valueType === 'object' ? typeof value === 'object' && value !== null && !Array.isArray(value) : typeof value === item.valueType)
          if (!matches) throw new Error(`代码输出「${item.name}」不是声明的${item.valueType}类型`)
          return [item.name, value]
        })))
      return { message: '代码执行完成', outputs: result }
    }
    if (config.type === 'extract') {
      if (isAiElementExtractMode(config.mode)) {
        const fields = (config.ai?.fields ?? []).map(field => field.trim())
        const fieldError = aiElementExtractFieldsError(fields)
        if (fieldError) throw new Error(fieldError)
        const llmId = config.ai?.llmId?.trim()
        const llm = llmId ? context.llms?.[llmId] ?? (context.llm?.id === llmId ? context.llm : undefined)
          : context.llm ?? Object.values(context.llms ?? {}).find(item => item.enabled)
        if (!llm) throw new Error('AI 元素提取未找到所选模型，请在 AI 配置中选择可用模型')
        if (!llm.enabled) throw new Error(`AI 配置「${llm.name}」未启用`)
        if (!driver.extractElementAi) throw new Error('当前浏览器驱动不支持 AI 元素提取')
        const configuredSelector = selectorText(config.selector).trim()
        const resolvedSelector = resolveExpression(configuredSelector, context)
        if (resolvedSelector !== null && typeof resolvedSelector !== 'string') throw new Error('目标区域选择器必须是文本')
        const selector = configuredSelector ? requireText(resolvedSelector ?? '', '目标区域选择器') : ''
        const mode = config.mode
        const result = await readWithRecovery(selector, 'read', current => driver.extractElementAi!({
          mode,
          selector: current,
          fields,
          prompt: asText(resolveExpression(config.ai?.prompt ?? '', context)),
          timeoutMs: node.execution.timeoutMs,
        }, llm))
        const value = config.transform === undefined ? result : transformExtractValue(result, config.transform)
        return { message: `${config.mode === 'ai-dom' ? 'AI DOM 提取' : 'AI 截图提取'}完成，共 ${fields.length} 个字段`, outputs: { [config.outputName || 'text']: value } }
      }
      if (config.mode === 'list') {
        const container = requireText(String(resolveExpression(config.rowSelector ?? '', context)), '列表容器')
        const selectedLlm = (config.ai?.llmId !== undefined ? context.llms?.[config.ai.llmId] : undefined)
          ?? context.llm
          ?? (context.llms === undefined ? undefined : Object.values(context.llms)[0])
        let rows: readonly Record<string, import('@graph/types.ts').JsonValue>[]
        if (config.ai?.enabled) {
          if (config.ai.fields.length === 0) throw new Error('AI 抽取至少需要配置一个输出字段')
          if (driver.extractListAi === undefined || selectedLlm === undefined) throw new Error('AI 抽取未找到可用的 AI 配置，请先在 AI 配置面板中添加配置')
          if (!selectedLlm.enabled) throw new Error(`AI 配置「${selectedLlm.name}」未启用，请先打开“启用全局 AI”`)
          const fields = config.ai.fields
          const prompt = config.ai.prompt ?? ''
          rows = await readWithRecovery(container, 'list', current => driver.extractListAi!(current, fields, prompt, selectedLlm))
        } else {
          const resolvedFields = (config.fields ?? []).map(field => ({ ...field, selector: String(resolveExpression(field.selector, context)), attribute: field.attribute === undefined ? undefined : String(resolveExpression(field.attribute, context)) }))
          rows = resolvedFields.length > 0 && driver.extractList !== undefined
            ? await readWithRecovery(container, 'list', current => driver.extractList!(current, resolvedFields))
            : driver.extractListAuto !== undefined ? await readWithRecovery(container, 'list', current => driver.extractListAuto!(current)) : []
        }
        const result = config.transform === undefined ? rows : transformExtractValue(rows, config.transform)
        return { message: `已抽取 ${rows.length} 条列表数据${config.ai?.enabled ? '（AI）' : ''}${config.transform === undefined ? '' : '并完成转换'}`, outputs: { [config.outputName || 'items']: result } satisfies NodeOutputs }
      }
      const selector = requireText(String(resolveExpression(selectorText(config.selector), context)), '选择器')
      const text = await readWithRecovery(selector, 'read', current => driver.extract(current, node.execution.timeoutMs))
      const result = config.transform === undefined ? text : transformExtractValue(text, config.transform)
      return { message: `抽取 ${displaySelector(selector)}${config.transform === undefined ? '' : '并完成转换'}`, outputs: { [config.outputName || 'text']: result } satisfies NodeOutputs }
    }
    if (config.type === 'handoff') return { message: '通知节点已执行；Webhook 由服务端异步投递' }
    return { message: `${NODE_CATALOG[node.type].title}` }
  }, recoveryEnabled && node.config.type === 'extract' ? node.execution.timeoutMs * 2 + PAGE_RECOVERY_MS + 1_000 : undefined, allowRetry && !recoveryEnabled)
}

/**
 * Walk the graph and drive a real browser through the injected driver.
 * @param graph - current editor graph.
 * @param driver - page actions.
 * @param handlers - UI progress hooks.
 */
export async function runBrowser(
  graph: WorkflowGraph,
  driver: BrowserDriver,
  handlers: RunHandlers,
  options: BrowserRunOptions = {},
): Promise<RunState> {
  const expandedGraph = expandSubflows(graph, options.subflows ?? [])
  return runBrowserGraph(graph, expandedGraph, driver, handlers, options)
}

async function runBrowserGraph(
  graph: WorkflowGraph,
  expandedGraph: WorkflowGraph,
  driver: BrowserDriver,
  handlers: RunHandlers,
  options: BrowserRunOptions,
  iteration?: { readonly context: WorkflowContext; readonly controller: AbortController; readonly keepPageForApprovals: ReadonlySet<string> },
): Promise<RunState> {
  options.signal?.throwIfAborted()
  const runnableGraph = options.blockingApprovals ? {...expandedGraph,nodes:expandedGraph.nodes.map(node=>node.config.type==='approval'?{...node,config:{...node.config,executionMode:'blocking' as const}}:node)} : expandedGraph
  const resumeEdge = options.resumeApproval === undefined ? undefined : runnableGraph.edges.find(edge => edge.sourceNodeId === options.resumeApproval!.nodeId && edge.sourcePort === options.resumeApproval!.decision)
  if (options.resumeApproval && !resumeEdge) throw new Error(`审批节点的「${options.resumeApproval.decision}」出口没有后续连线`)
  const resumedConfig = runnableGraph.nodes.find(node => node.id === options.resumeApproval?.nodeId)?.config
  const resumedOutputName = approvalOutputName(resumedConfig?.type === 'approval' ? resumedConfig : {})
  const approvalOutputs = options.resumeApproval === undefined ? {} : {
    [options.resumeApproval.nodeId]: { ...reviewOutputs(options.resumeApproval.reviewResult, resumedOutputName), approved: options.resumeApproval.decision === 'approved', decision: options.resumeApproval.decision, comment: options.resumeApproval.comment, approverId: options.resumeApproval.approverId ?? '', approverName: options.resumeApproval.approverName, decidedAt: options.resumeApproval.decidedAt },
  }
  const initialOutputs = { ...options.outputs, ...approvalOutputs }
  // Keep run history intact while exposing only bindable ports to later steps.
  const privatePorts = new Map<string, Set<string>>()
  for (const node of runnableGraph.nodes) {
    const ports = nodeOutputDefinitions(node).filter(port => port.overwrite)
    if (ports.length) privatePorts.set(node.id, new Set(ports.map(port => port.name)))
  }
  const bindableOutputs = (id: string, values: NodeOutputs): NodeOutputs => {
    const hidden = privatePorts.get(id)
    return hidden ? Object.fromEntries(Object.entries(values).filter(([name]) => !hidden.has(name))) : values
  }
  const entry = graph.nodes.find(node => node.id === graph.entryNodeId)
  const stopAtEmptyStart = options.stopAfterNodeId === graph.entryNodeId && entry?.config.type === 'start' && entry.config.url.trim() === ''
  if (!options.resumeApproval && !stopAtEmptyStart && workflowNeedsExistingPage([runnableGraph]) && (!options.allowExistingPage || (driver.currentUrl !== undefined && !usablePageUrl(driver.currentUrl())))) {
    throw new Error('流程和子流程都没有配置开始 URL，且没有可沿用的浏览器页面；请先打开目标页面，或在开始节点填写初始 URL。')
  }
  const context: WorkflowContext = iteration?.context ?? {
    inputs: runtimeInputValues(runnableGraph.context?.inputs, options.inputs),
    variables: { ...initialContextValues(runnableGraph.context?.variables), ...options.variables },
    failures: {},
    successes: {},
    outputs: Object.fromEntries(Object.entries(initialOutputs).map(([id, values]) => [id, bindableOutputs(id, values)])),
    page: { url: options.allowExistingPage ? driver.currentUrl?.() ?? '' : '' },
    runtime: { executionId: options.executionId ?? `local-${Date.now()}`, workflowId: graph.workflowId },
    llm: runnableGraph.llm,
    llms: Object.fromEntries((runnableGraph.llms ?? (runnableGraph.llm === undefined ? [] : [runnableGraph.llm])).map(item => [item.id, item])),
  }
  if (options.resumeApproval?.reviewResult) context.variables[resumedOutputName] = { ...options.resumeApproval.reviewResult }
  const hasLoop = runnableGraph.nodes.some(node => node.type === 'for-each')
  let latestLoopCounts = {
    successCount: Number(context.variables.successCount ?? 0),
    failureCount: Number(context.variables.failureCount ?? 0),
  }
  if (hasLoop) {
    context.variables.successCount = latestLoopCounts.successCount
    context.variables.failureCount = latestLoopCounts.failureCount
  }
  const notificationValuesFor = (nodeId: string, event?: NonNullable<import('./walk.ts').RunLogLine['notificationEvent']>, scope: WorkflowContext = context): Record<string, import('@graph/types.ts').JsonValue> => {
    const node = runnableGraph.nodes.find(item => item.id === nodeId)
    const nodeParts = nodeId.split('::')
    const marker = nodeParts.at(-2)
    const owner = marker === undefined ? undefined : options.subflows?.find(item => `${item.workflowId.replace(/[^A-Za-z0-9_]/g, '_')}_v${item.version}` === marker)
    const sourceNode = owner?.nodes.find(item => item.id === nodeParts.at(-1)) ?? node
    const prefixTemplate = owner ? owner.webhook?.messageTemplate ?? '' : runnableGraph.webhook?.messageTemplate ?? ''
    const templateFor = (trigger: import('@graph/types.ts').NodeNotificationTrigger): string => {
      const statusTemplate = sourceNode?.notifications?.messageTemplates?.[trigger]
      return statusTemplate?.trim() || sourceNode?.notifications?.messageTemplate?.trim() || ''
    }
    const bodyTemplate = event === undefined
      ? (['onApprovalPending', 'onApprovalApproved', 'onApprovalRejected', 'onApprovalTimeout'] as const)
          .filter(trigger => sourceNode?.notifications?.[trigger] === true)
          .map(templateFor)
          .join('\n')
      : templateFor(event === 'node.succeeded' ? 'onSuccess' : 'onFailure')
    const template = `${prefixTemplate}\n${bodyTemplate}`
    const values: Record<string, import('@graph/types.ts').JsonValue> = {}
    let totalLength = 0
    for (const path of notificationContentReferences(template)) {
      if (path === 'event' || path.startsWith('event.') || path in values) continue
      const inputName = path.startsWith('inputs.') ? path.slice(7).split(/[.\[]/, 1)[0] : ''
      const variableName = (path.startsWith('variables.') ? path.slice(10) : path).split(/[.\[]/, 1)[0]
      if ((owner?.context ?? runnableGraph.context)?.inputs?.some(item => item.secret && item.name === inputName)) continue
      if (runnableGraph.context?.variables?.some(item => item.secret && item.name === variableName)) continue
      if (/(?:password|secret|token|cookie|authorization|api[_-]?key)/i.test(path)) continue
      const callNodeId = nodeParts.slice(0, -2).join('::')
      const alias = owner && callNodeId && inputName
        ? `subflow_${callNodeId.replace(/[^A-Za-z0-9_]/g, '_')}_${inputName.replace(/[^A-Za-z0-9_]/g, '_')}`
        : undefined
      const resolvedPath = alias === undefined ? path : `${alias}${path.slice(7 + inputName.length)}`
      const value = resolveExpression(`{{${resolvedPath}}}`, scope)
      const size = JSON.stringify(value).length
      if (size > 4_096 || totalLength + size > 16_384) continue
      values[path] = value
      totalLength += size
    }
    return values
  }
  let latestState: RunState | undefined
  let latestWalkState: RunState | undefined
  const publishedLogs: RunLogLine[] = iteration === undefined && entry !== undefined ? [{
    at: Date.now(), nodeId: entry.id, nodeName: entry.name, message: `执行流程「${graph.name}」v${graph.version}`,
  }] : []
  let seenWalkLogs = 0
  const parallelOutputs = new Map<string, {name:string; value:JsonValue}>()
  const windowLoops: Record<string, WindowLoopProgress> = {}
  const debugNodeStates: Record<string, RunState['nodes'][string]> = {}
  const debugNodeOutputs: Record<string, NodeOutputs> = {}
  const publishProgress = (next: RunState, waiting = false): void => {
    const taskOutputs = Object.fromEntries([...parallelOutputs].map(([id, item]) => [id, { [item.name]: item.value }]))
    latestState = {
      ...next,
      status: waiting ? 'waiting-approval' : next.status,
      nodes: { ...next.nodes, ...debugNodeStates },
      outputs: { ...next.outputs, ...taskOutputs, ...debugNodeOutputs },
      logs: [...publishedLogs],
      inputs: { ...context.inputs },
      variables: { ...context.variables },
      page: { ...context.page },
      ...(Object.keys(windowLoops).length ? { windowLoops: { ...windowLoops } } : {}),
    }
    handlers.onUpdate(latestState)
  }
  const stopUrlListener = driver.onUrlChange?.(url => {
    context.page.url = url
    if (latestState !== undefined) handlers.onUpdate({ ...latestState, page: { ...context.page } })
  })
  const loops = new Map<string, LoopProgress>()
  let recoveryMutation = false
  let afterWindowApproval = iteration !== undefined && options.resumeApproval?.decision === 'approved'
  let state: RunState
  try { state = await walkGraph(runnableGraph, {
    ...handlers,
    onUpdate: next => {
      for (const [id, values] of Object.entries(next.outputs)) {
        const config = runnableGraph.nodes.find(node => node.id === id)?.config
        if (values !== context.outputs[id] && config?.type === 'approval' && values[approvalOutputName(config)] !== undefined) context.variables[approvalOutputName(config)] = values[approvalOutputName(config)]!
        context.outputs[id] = bindableOutputs(id, values)
      }
      for (const log of next.logs.slice(seenWalkLogs)) {
        publishedLogs.push(log.notificationEvent
          ? { ...log, notificationValues: notificationValuesFor(log.nodeId, log.notificationEvent) }
          : log)
      }
      seenWalkLogs = next.logs.length
      latestWalkState = next
      publishProgress(next)
    },
    requestApproval: handlers.requestApproval === undefined ? undefined : async prompt => {
      const decision = await handlers.requestApproval!({ ...prompt, notificationValues: notificationValuesFor(prompt.nodeId) })
      if (iteration && decision.decision === 'approved') afterWindowApproval = true
      return decision
    },
    queueApproval: handlers.queueApproval === undefined ? undefined : (prompt, loopNodeId, outputs) => {
      const index = outputs[loopNodeId]?.index
      const secretDefaults = [graph, ...(options.subflows ?? [])].map(flow => ({
        workflowId: flow.workflowId, version: flow.version,
        inputs: Object.fromEntries((flow.context?.inputs ?? []).filter(item => item.secret).flatMap(item => {
          const value = item.defaultValue !== undefined && item.defaultValue !== '******' ? item.defaultValue : flow === graph ? context.inputs[item.name] : undefined
          return value === undefined || value === '******' ? [] : [[item.name, value]]
        })),
        variables: Object.fromEntries((flow.context?.variables ?? []).filter(item => item.secret).flatMap(item => {
          const value = item.defaultValue !== undefined && item.defaultValue !== '******' ? item.defaultValue : context.variables[item.name]
          return value === undefined || value === '******' ? [] : [[item.name, value]]
        })),
      }))
      const continuation = structuredClone({
        loopNodeId, iterationIndex: typeof index === 'number' ? index : 0,
        inputs: context.inputs, variables: context.variables, outputs: { ...context.outputs, ...outputs }, secretDefaults,
      })
      return handlers.queueApproval!({ ...prompt, notificationValues: notificationValuesFor(prompt.nodeId), continuation }, loopNodeId, outputs)
    },
  }, async node => {
    options.signal?.throwIfAborted()
    if (options.resumeApproval && !iteration && node.type === 'approval') throw new Error('异步审批续跑分支暂不支持再次进入审批节点；请拆分为独立流程')
    const beforeUrl = context.page.url
    let result: StepResult
    if (node.config.type === 'for-each' && node.config.windowExecution) {
      const config = node.config
      const error = windowLoopConfigError(config)
      if (error) throw new Error(error)
      const body = windowLoopBody(runnableGraph, node.id)
      const keepPageForApprovals = approvalsRequiringCurrentPage(body)
      if (workflowNeedsExistingPage([body])) throw new Error('多窗口循环体需要配置「打开页面」，每轮从自己的页面入口开始')
      const collection = resolveBindingInContext(config.collection, context)
      if (!Array.isArray(collection)) throw new Error('多窗口循环的数据源必须是数组')
      const debugTarget = body.nodes.find(candidate => candidate.id === options.stopAfterNodeId)?.id
      result = await executeWindowLoop(
        { ...node, config: { ...config, windowExecution: node.config.windowExecution } },
        collection.slice(0, config.maxItems), context, driver, options.signal,
        async iteration => {
          const childContext = { ...iteration.context, page: { url: '' } }
          if (!iteration.resume) {
            setLoopVariables(childContext, config, iteration.item, iteration.index)
            childContext.outputs[node.id] = loopValues(config, iteration.item, iteration.index)
          }
          const windowIteration = { loopNodeId: node.id, iterationIndex: iteration.index }
          const identifyApproval = (prompt: ApprovalPrompt): ApprovalPrompt => ({
            ...prompt, windowIteration, nodeName: `第 ${iteration.index + 1} 轮 / ${prompt.nodeName}`.slice(0, 200),
          })
          const childState = await runBrowserGraph(graph, body, iteration.driver, {
            wait: handlers.wait,
            onUpdate: iteration.onUpdate,
            requestApproval: handlers.requestApproval && (async prompt => {
              const decision = await handlers.requestApproval!(identifyApproval(prompt))
              iteration.onApprovalDecision(decision.decision)
              return decision
            }),
            registerWindowApproval: handlers.registerWindowApproval,
          }, {
            ...options, allowExistingPage: false,
            resumeApproval: iteration.resume && { ...iteration.resume.decision, nodeId: iteration.resume.prompt.nodeId },
            stopAfterNodeId: debugTarget, outputs: childContext.outputs,
          }, { context: childContext, controller: iteration.controller, keepPageForApprovals })
          if (debugTarget && childState.nodes[debugTarget] === 'succeeded') {
            debugNodeStates[debugTarget] = 'succeeded'
            const output = childState.outputs[debugTarget]
            if (output !== undefined) debugNodeOutputs[debugTarget] = output
          }
          return childState.suspendedApproval
            ? { ...childState, suspendedApproval: identifyApproval(childState.suspendedApproval) }
            : childState
        },
        (progress, logs) => {
          windowLoops[node.id] = progress
          publishedLogs.push(...logs.map(line => line.notificationEvent && !line.notificationValues
            ? { ...line, notificationValues: notificationValuesFor(line.nodeId, line.notificationEvent) } : line))
          if (latestWalkState) publishProgress(latestWalkState, progress.waitingApproval > 0 && progress.running === 0 && progress.pending === 0)
        },
        debugTarget,
        handlers.registerWindowApproval,
        notificationValuesFor,
      )
      const progress = windowLoops[node.id]!
      setLoopCounts(context, node.id, progress.succeeded, progress.failed)
    } else if (node.config.type === 'parallel-tasks') {
      const config = node.config
      result = await executeParallelTasks({ ...node, config }, runnableGraph, context, driver, handlers, options, runBrowser, update => {
        publishedLogs.push(...update.logs)
        parallelOutputs.set(node.id, { name: config.outputName, value: update.result })
        const waiting = update.result && typeof update.result === 'object' && !Array.isArray(update.result) && (update.result as Record<string, JsonValue>).status === 'waiting-approval'
        if (latestWalkState) publishProgress(latestWalkState, waiting === true)
      })
      if (result.preventReplay) recoveryMutation = true
    } else {
      result = await liveStep(node, driver, context, loops, messages => {
        if (messages.length === 0) return
        const at = Date.now()
        publishedLogs.push(...messages.map(message => ({ at, nodeId: node.id, nodeName: node.name, message })))
        if (latestWalkState) publishProgress(latestWalkState)
      }, iteration?.controller, afterWindowApproval, { ...options, aiRecovery: graph.aiRecovery, aiRecoveryModelId: graph.aiRecoveryModelId, onRecoveryMutation: () => { recoveryMutation = true } })
    }
    parallelOutputs.delete(node.id)
    if (hasLoop) {
      if (node.type === 'for-each') {
        latestLoopCounts = {
          successCount: Number(context.variables.successCount ?? 0),
          failureCount: Number(context.variables.failureCount ?? 0),
        }
      } else {
        const failed = result.halt === 'failed' || result.status === 'failed' || result.status === 'waiting-user'
        if (failed) {
          const activeLoop = [...loops].reverse().find(([, progress]) => progress.itemActive)
          if (activeLoop) {
            const [loopId, progress] = activeLoop
            progress.itemFailed = true
            setLoopCounts(context, loopId, progress.successCount, progress.failureCount + 1)
            latestLoopCounts = { successCount: progress.successCount, failureCount: progress.failureCount + 1 }
          }
        }
        context.variables.successCount = latestLoopCounts.successCount
        context.variables.failureCount = latestLoopCounts.failureCount
      }
    }
    if (driver.currentUrl !== undefined) context.page.url = driver.currentUrl()
    // The page title is diagnostic metadata. A tab closing during this read
    // must not turn an otherwise successful node into a page.title failure.
    if (driver.currentTitle !== undefined) {
      try { context.page.title = await driver.currentTitle() }
      catch { context.page.title = undefined }
    }
    // 节点产出同时注册为流程变量，条件节点和后续页面操作可以直接使用 {{tableData}}、{{authToken}}。
    if (result.outputs !== undefined) {
      const updateTargets = new Map<string, string>()
      const config = node.config
      if (config.type === 'file-download' || config.type === 'api-request' || config.type === 'api-listen' || config.type === 'extract' || config.type === 'transform' || config.type === 'code' || config.type === 'agent' || config.type === 'image-recognition') {
        if (config.type === 'agent') {
          for (const item of config.outputs ?? []) if ((item.outputMode === 'update' || item.outputMode === 'declare') && item.updateVariable?.trim()) updateTargets.set(item.name, item.updateVariable)
        } else if ((config.outputMode === 'update' || config.outputMode === 'declare') && config.updateVariable?.trim()) updateTargets.set(config.outputName, config.updateVariable)
        if (config.type === 'code') for (const item of config.outputs ?? []) if ((item.outputMode === 'update' || item.outputMode === 'declare') && item.updateVariable?.trim()) updateTargets.set(item.name, item.updateVariable)
      } else if (config.type === 'page-action') {
        for (const step of config.steps) if (step.type === 'extract' && (step.outputMode === 'update' || step.outputMode === 'declare') && step.updateVariable?.trim()) updateTargets.set(step.outputName, step.updateVariable)
      }
      for (const [name, value] of Object.entries(result.outputs)) {
        const target = updateTargets.get(name)
        if (target !== undefined) assignVariable(context, target, value)
        else if (/^[A-Za-z_][A-Za-z0-9_.]*$/.test(name)) assignVariable(context, name, value)
      }
    }
    if (result.halt !== 'failed' && result.status !== 'failed' && result.status !== 'waiting-user') {
      const count = Number(context.successes[node.id] ?? 0) + 1
      context.successes[node.id] = count
      if (!hasLoop) context.variables.successCount = count
      if (node.type !== 'for-each') context.variables[`successCount_${node.id}`] = count
    }
    const logs: string[] = [...(result.logs ?? [])]
    if (beforeUrl !== context.page.url) {
      logs.push(`页面 URL 已更新：${beforeUrl ? redactLogUrl(beforeUrl) : '(空)'} → ${redactLogUrl(context.page.url)}`)
    }
    return logs.length === 0 ? result : { ...result, logs }
  }, {
    stopAfterNodeId: options.stopAfterNodeId,
    startAtNodeId: resumeEdge?.targetNodeId,
    initialOutputs,
    resumeContinuation: options.resumeApproval !== undefined,
    deferApprovals: options.executionId !== undefined,
    finishIteration: iteration !== undefined,
    suspendWindowApproval: iteration !== undefined && handlers.registerWindowApproval !== undefined,
    keepPageForApprovals: iteration?.keepPageForApprovals,
  })
  } finally { stopUrlListener?.() }
  options.signal?.throwIfAborted()
  const suspendedApproval = state.suspendedApproval
  return { ...(latestState ?? state), inputs: { ...context.inputs }, variables: { ...context.variables }, page: { ...context.page },
    ...(recoveryMutation ? { preventReplay: true } : {}),
    ...(suspendedApproval && { suspendedApproval: { ...suspendedApproval, notificationValues: notificationValuesFor(suspendedApproval.nodeId) } }),
  }
}

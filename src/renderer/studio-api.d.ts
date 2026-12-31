import type { ApprovalPrompt, WorkflowGraph } from '@graph/types.ts'
import type { DryRunState } from '@runner/dry-run.ts'
import type { ClientScheduleRule } from '../main/schedule-clock.ts'
import type { AuthSessionResult } from '../shared/service-auth.ts'
import type { RecordedPageEvent } from '@runner/recording.ts'

interface StudioApi {
  previewTimeoutScreenshot(name: string): Promise<string>
  loginService(username: string, password: string): Promise<AuthSessionResult>
  ensureServiceSession(rejectedToken?: string): Promise<AuthSessionResult>
  logoutService(): Promise<void>
  setServiceToken(token?: string): Promise<{ ok: true }>
  onAuthExpired(callback: (token?: string) => void): () => void
  getDeviceInfo(): Promise<{ deviceId: string; deviceName: string; clientVersion: string }>
  checkBrowserReadiness(): Promise<{ available: boolean; message: string }>
  runWorkflow(graph: WorkflowGraph, options?: { runId?: string; executionId?: string; inputs?: Readonly<Record<string, import('@graph/types.ts').JsonValue>>; variables?: Readonly<Record<string, import('@graph/types.ts').JsonValue>>; outputs?: Readonly<Record<string, Readonly<Record<string, import('@graph/types.ts').JsonValue>>>>; headless?: boolean; subflows?: readonly WorkflowGraph[]; reuseCurrentPage?: boolean; requireCurrentPage?: boolean; stopAfterNodeId?: string; openDebugBrowserOnPageActionFailure?: boolean; resumeApproval?: { reviewResult?: import('../graph/approval-review.ts').ApprovalReviewResult; nodeId: string; decision: 'approved' | 'rejected' | 'timeout'; comment: string; approverId?: string; approverName: string; decidedAt: string } }): Promise<DryRunState>
  syncSchedules(rules: readonly ClientScheduleRule[]): Promise<{ count: number }>
  clearSchedules(): Promise<{ ok: true }>
  acknowledgeScheduleDue(id: string, scheduledAt: string): Promise<{ ok: true }>
  onScheduleDue(callback: (value: { id: string; scheduledAt: string }) => void): () => void
  notifyScheduleState(id: string, enabled: boolean): Promise<{ ok: true }>
  onScheduleStateChanged(callback: (value: { id: string; enabled: boolean }) => void): () => void
  cancelWorkflow(runId: string, reason?: 'user' | 'editor-exit' | 'schedule-paused'): Promise<{ cancelled: boolean }>
  onRunUpdate(callback: (value: { readonly runId?: string; readonly state: DryRunState }) => void): () => void
  onApprovalRequest(callback: (prompt: ApprovalPrompt) => void): () => void
  respondApproval(id: string, decision: 'approved' | 'rejected', comment?: string, reviewResult?: import('../graph/approval-review.ts').ApprovalReviewResult): Promise<{ ok: true }>
  acknowledgeApprovalQueued(id: string, error?: string): Promise<{ ok: boolean }>
  canRespondApproval(id: string): Promise<{ active: boolean }>
  canRunContinuation(): Promise<{ ready: boolean }>
  onPageEnvironment(callback: (environment: { url: string; title: string }) => void): () => void
  startPageRecording(url: string): Promise<{ initialUrl: string }>
  stopPageRecording(): Promise<readonly RecordedPageEvent[]>
  onPageRecordingEvent(callback: (event: RecordedPageEvent) => void): () => void
  onPageRecordingCount(callback: (count: number) => void): () => void
  onPageRecordingFinishRequested(callback: () => void): () => void
  testLlm(config: WorkflowGraph['llm']): Promise<{ ok: boolean; message: string }>
  testCode(code: string, input: import('@graph/types.ts').JsonValue, variables?: Readonly<Record<string, import('@graph/types.ts').JsonValue>>): Promise<{ ok: boolean; result?: import('@graph/types.ts').JsonValue; message?: string }>
  pickElement(url?: string, mode?: 'element' | 'container' | 'text' | 'list' | 'list-container' | 'list-row' | 'row-element', pickOptions?: { scopeSelector?: string; rowSelectorMode?: 'css' | 'class-contains'; rowSelector?: string; rowOffset?: -1 | 0 | 1 }): Promise<{ tagName: string; text: string; id: string; className: string; ariaLabel: string; role: string; placeholder: string; selector: string; url: string; title: string; optionValue?: string; triggerSelector?: string; optionSelector?: string; rowSelectorMode?: 'css' | 'class-contains'; rowSelectorValue?: string; relativeSelectorMode?: 'css' | 'class-contains'; relativeSelectorValue?: string }>
  prepareAndPickElement(preparedGraph: WorkflowGraph | undefined, url?: string, mode?: 'element' | 'container' | 'text' | 'list' | 'list-container' | 'list-row' | 'row-element', subflows?: readonly WorkflowGraph[], inputs?: Readonly<Record<string, import('@graph/types.ts').JsonValue>>, pickerContext?: { workflowId: string; nodeId: string; stepIndex: number }, runId?: string, pickOptions?: { scopeSelector?: string; rowSelectorMode?: 'css' | 'class-contains'; rowSelector?: string; rowOffset?: -1 | 0 | 1 }): Promise<{ tagName: string; text: string; id: string; className: string; ariaLabel: string; role: string; placeholder: string; selector: string; url: string; title: string; optionValue?: string; triggerSelector?: string; optionSelector?: string; rowSelectorMode?: 'css' | 'class-contains'; rowSelectorValue?: string; relativeSelectorMode?: 'css' | 'class-contains'; relativeSelectorValue?: string }>
}

declare global {
  interface Window {
    readonly studio?: StudioApi
  }
}

export {}

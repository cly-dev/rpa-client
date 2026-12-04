import type { Download, Page } from 'playwright'
import { workflowFiles, type WorkflowFileStore } from './workflow-files.ts'
import type { WorkflowFileReference } from '@graph/types.ts'

export async function capturePageFile(page: Page, click: () => Promise<void>, options: {
  timeoutMs: number; maxBytes: number; signal?: AbortSignal; store?: WorkflowFileStore
}): Promise<WorkflowFileReference> {
  const store = options.store ?? workflowFiles
  options.signal?.throwIfAborted()
  let download: Download | undefined
  let reserved: Awaited<ReturnType<WorkflowFileStore['reserve']>> | undefined
  let completed = false
  let resolveDownload!: (value: Download) => void
  let rejectDownload!: (reason: Error) => void
  const found = new Promise<Download>((resolve, reject) => { resolveDownload = resolve; rejectDownload = reject })
  // A click can fail before the download promise is awaited.
  void found.catch(() => undefined)
  const onDownload = (item: Download): void => { if (!download) { download = item; resolveDownload(item) } }
  const onClose = (): void => { rejectDownload(new Error('页面已关闭，文件下载中断')) }
  let rejectDeadline!: (reason: Error) => void
  const deadline = new Promise<never>((_resolve, reject) => { rejectDeadline = reject })
  const abort = (): void => {
    const reason = options.signal?.reason instanceof Error ? options.signal.reason : new Error('文件下载已取消')
    rejectDownload(reason); rejectDeadline(reason)
    void download?.cancel().catch(() => undefined)
  }
  const timer = setTimeout(() => {
    const reason = new Error(`等待页面文件下载完成超时（${options.timeoutMs}ms），请确认按钮会触发浏览器下载`)
    rejectDownload(reason); rejectDeadline(reason)
    void download?.cancel().catch(() => undefined)
  }, options.timeoutMs)
  // Register before clicking: fast blob downloads can fire during the click itself.
  page.on('download', onDownload)
  page.on('close', onClose)
  options.signal?.addEventListener('abort', abort, { once: true })
  const work = (async () => {
    await click()
    const item = await found
    reserved = await store.reserve()
    await item.saveAs(reserved.path)
    const failure = await item.failure()
    if (failure) throw new Error(`页面文件下载失败：${failure}`)
    options.signal?.throwIfAborted()
    return store.complete(reserved.fileId, item.suggestedFilename(), options.maxBytes)
  })()
  try {
    const file = await Promise.race([work, deadline])
    completed = true
    return file
  } finally {
    clearTimeout(timer)
    page.off('download', onDownload)
    page.off('close', onClose)
    options.signal?.removeEventListener('abort', abort)
    if (!completed) {
      rejectDownload(new Error('下载任务已结束'))
      await download?.cancel().catch(() => undefined)
      // Discard after saveAs settles, preventing a late write from recreating orphaned files.
      void work.catch(() => undefined).finally(async () => { if (reserved) await store.discard(reserved.fileId) }).catch(() => undefined)
      if (reserved) await store.discard(reserved.fileId)
    }
  }
}

import type { APIResponse, Page, Response } from 'playwright'
import { redactLogUrl } from './log-url.ts'

export class FileDownloadError extends Error {
  readonly retryable = false
}

const MAX_BYTES = 25 * 1024 * 1024
const API_ATTEMPTS = 5
const BROWSER_ATTEMPTS = 2
const transient = /TLS|SSL|handshake|socket|network|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|timed?\s*out|timeout|net::ERR_/i

function describeDownloadFailure(detail: string): string {
  if (/TLS|SSL|handshake|secure connection|ERR_CONNECTION_CLOSED|ERR_SSL/i.test(detail)) return 'HTTPS 安全连接建立前被断开'
  if (/timeout|超时/i.test(detail)) return '下载超时'
  return '网络连接失败'
}

/** Download independently of row mutations; use Chromium when the API transport fails. */
export async function downloadUploadFile(page: Page, url: string, timeoutMs: number, trace?: (message: string) => void): Promise<{ buffer: Buffer; headers: Record<string, string> }> {
  const deadline = Date.now() + Math.max(1, timeoutMs)
  const shown = redactLogUrl(url)
  let last = '网络连接失败'
  trace?.(`图片地址：${shown}`)
  const remaining = (): number => Math.max(1, deadline - Date.now())
  const timed = async <T>(promise: Promise<T>): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([promise, new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('图片下载超时')), remaining())
      })])
    } finally { if (timer) clearTimeout(timer) }
  }
  const wait = async (delay: number): Promise<boolean> => {
    if (remaining() <= delay + 100) return false
    await new Promise(resolve => setTimeout(resolve, delay))
    return Date.now() < deadline
  }
  const read = async (response: APIResponse | Response): Promise<{ buffer: Buffer; headers: Record<string, string> }> => {
    if (!response.ok()) {
      const status = response.status()
      if (status === 408 || status === 429 || status >= 500) throw new Error(`临时网络错误 HTTP ${status}`)
      throw new FileDownloadError(`图片下载失败：${shown}：HTTP ${status}`)
    }
    const headers = response.headers()
    if (Number(headers['content-length'] ?? 0) > MAX_BYTES) throw new FileDownloadError('下载文件超过 25 MB，已停止上传')
    const buffer = await timed(response.body())
    if (!buffer.length) throw new FileDownloadError('下载文件为空，已停止上传')
    if (buffer.length > MAX_BYTES) throw new FileDownloadError('下载文件超过 25 MB，已停止上传')
    return { buffer, headers }
  }
  for (let attempt = 0; attempt < API_ATTEMPTS && Date.now() < deadline; attempt += 1) {
    let response: APIResponse | undefined
    try {
      trace?.(`下载上传文件：接口通道，第 ${attempt + 1}/${API_ATTEMPTS} 次；图片地址：${shown}`)
      response = await timed(page.context().request.get(url, { timeout: Math.min(10_000, remaining()) }))
      return await read(response)
    } catch (error) {
      if (error instanceof FileDownloadError) throw error
      const detail = error instanceof Error ? error.message : String(error)
      // Never copy Playwright's request log: it contains the session cookies.
      last = describeDownloadFailure(detail)
      if (!transient.test(detail) && !/临时网络错误/.test(detail)) throw new FileDownloadError(`图片下载失败：${shown}：${last}`)
      trace?.(`接口下载未成功：${last}；图片地址：${shown}；仅重试下载，不重复页面操作`)
    } finally { await response?.dispose().catch(() => undefined) }
    if (attempt < API_ATTEMPTS - 1 && !(await wait(1000 * (attempt + 1)))) break
  }
  for (let attempt = 0; attempt < BROWSER_ATTEMPTS && Date.now() < deadline; attempt += 1) {
    let temporary: Page | undefined
    let closed = false
    try {
      trace?.(`切换 Chromium 浏览器通道下载文件，第 ${attempt + 1}/${BROWSER_ATTEMPTS} 次；图片地址：${shown}`)
      const creation = page.context().newPage().then(created => {
        if (closed) { void created.close().catch(() => undefined); throw new Error('图片下载超时') }
        temporary = created
        return created
      })
      const browserPage = await timed(creation)
      const response = await timed(browserPage.goto(url, { waitUntil: 'load', timeout: remaining() }))
      if (!response) throw new Error('图片下载未收到响应')
      return await read(response)
    } catch (error) {
      if (error instanceof FileDownloadError) throw error
      const detail = error instanceof Error ? error.message : String(error)
      last = describeDownloadFailure(detail)
      if (!transient.test(detail) && last === '网络连接失败') last = '接口和浏览器两个通道均未能下载文件'
      trace?.(`浏览器下载未成功：${last}；图片地址：${shown}；仅重试下载，不重复页面操作`)
    } finally {
      closed = true
      await temporary?.close().catch(() => undefined)
    }
    if (attempt < BROWSER_ATTEMPTS - 1 && !(await wait(1000))) break
  }
  throw new FileDownloadError(`图片下载失败：${shown}：${last}。请检查该设备的网络或代理，以及图片地址是否可访问；已停止，避免重复执行前面的行操作。`)
}

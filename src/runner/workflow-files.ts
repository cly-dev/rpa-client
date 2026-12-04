import { isWorkflowFile, WORKFLOW_FILE_ID as UUID } from '@graph/workflow-file.ts'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { WorkflowFileReference } from '@graph/types.ts'

const RETENTION_MS = 7 * 24 * 60 * 60 * 1000

export function safeDownloadName(raw: string): string {
  return raw.split(/[\\/]/).at(-1)?.replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '_').replace(/^\.+/, '').trim().slice(0, 180) || 'download.bin'
}

function mimeFor(name: string): string {
  const ext = name.split('.').at(-1)?.toLowerCase() ?? ''
  return ({ pdf: 'application/pdf', csv: 'text/csv', txt: 'text/plain', json: 'application/json', zip: 'application/zip', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' } as Record<string, string>)[ext] ?? 'application/octet-stream'
}

/** Durable opaque references, never arbitrary local paths or binary data in workflow variables. */
export class WorkflowFileStore {
  private lastPrune = 0
  constructor(private readonly root = join(tmpdir(), 'cs-rpa-workflow-files-v1'), private readonly now = Date.now) {}

  async reserve(): Promise<{ fileId: string; path: string }> {
    await mkdir(this.root, { recursive: true, mode: 0o700 })
    if (this.now() - this.lastPrune > 60 * 60 * 1000) { await this.prune(); this.lastPrune = this.now() }
    const fileId = randomUUID()
    const directory = join(this.root, fileId)
    await mkdir(directory, { mode: 0o700 })
    return { fileId, path: join(directory, 'content') }
  }

  async complete(fileId: string, suggestedName: string, maxBytes: number): Promise<WorkflowFileReference> {
    if (!UUID.test(fileId)) throw new Error('下载文件引用无效')
    const directory = join(this.root, fileId)
    const info = await stat(join(directory, 'content'))
    if (!info.isFile() || info.size === 0) throw new Error('下载文件为空，请检查页面是否导出成功')
    if (!Number.isFinite(maxBytes) || maxBytes <= 0 || info.size > maxBytes) throw new Error(`下载文件超过配置的大小上限（${Math.round(maxBytes / 1024 / 1024)}MB）`)
    const fileName = safeDownloadName(suggestedName)
    const reference: WorkflowFileReference = { kind: 'workflow-file', fileId, fileName, mimeType: mimeFor(fileName), size: info.size, expiresAt: new Date(this.now() + RETENTION_MS).toISOString() }
    await writeFile(join(directory, 'metadata.tmp'), JSON.stringify(reference), { mode: 0o600 })
    await rename(join(directory, 'metadata.tmp'), join(directory, 'metadata.json'))
    return reference
  }

  async resolve(reference: unknown): Promise<{ path: string; file: WorkflowFileReference }> {
    if (!isWorkflowFile(reference)) throw new Error('上传文件必须引用「文件下载」节点产出的完整文件变量，不能填写本地路径或下载链接')
    const directory = join(this.root, reference.fileId)
    let file: WorkflowFileReference
    try { file = JSON.parse(await readFile(join(directory, 'metadata.json'), 'utf8')) as WorkflowFileReference }
    catch { throw new Error('下载文件已清理或不在当前设备上，请重新执行文件下载节点') }
    if (!isWorkflowFile(file) || file.fileId !== reference.fileId || !Number.isFinite(Date.parse(file.expiresAt)) || Date.parse(file.expiresAt) <= this.now()) {
      await this.discard(reference.fileId)
      throw new Error('下载文件已过期，请重新执行文件下载节点')
    }
    const path = join(directory, 'content')
    const info = await stat(path).catch(() => undefined)
    if (!info?.isFile() || info.size !== file.size) throw new Error('本机暂存文件缺失或已变化，请重新下载')
    return { path, file }
  }

  async discard(fileId: string): Promise<void> {
    if (UUID.test(fileId)) await rm(join(this.root, fileId), { recursive: true, force: true })
  }

  async prune(): Promise<void> {
    const entries = await readdir(this.root).catch(() => [])
    for (const id of entries.filter(id => UUID.test(id))) {
      try {
        const file = JSON.parse(await readFile(join(this.root, id, 'metadata.json'), 'utf8')) as WorkflowFileReference
        if (!Number.isFinite(Date.parse(file.expiresAt)) || Date.parse(file.expiresAt) <= this.now()) await this.discard(id)
      } catch {
        // An active download has no metadata yet; allow a day before cleaning orphaned partial files.
        const info = await stat(join(this.root, id)).catch(() => undefined)
        if (info && this.now() - info.mtimeMs > 24 * 60 * 60 * 1000) await this.discard(id)
      }
    }
  }
}

export const workflowFiles = new WorkflowFileStore()

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { WorkflowFileStore, safeDownloadName } from './workflow-files.ts'

const directories: string[] = []
afterEach(async () => { await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true }))) })
async function setup(now = Date.now) {
  const root = await mkdtemp(join(tmpdir(), 'rpa-file-test-')); directories.push(root)
  return { root, store: new WorkflowFileStore(root, now) }
}

describe('workflow file references', () => {
  it('stores metadata without exposing paths, survives a new store instance and ignores forged metadata', async () => {
    const { root, store } = await setup()
    const reserved = await store.reserve(); await writeFile(reserved.path, 'PDF test')
    const reference = await store.complete(reserved.fileId, '../report.pdf', 100)
    expect(reference).toMatchObject({ kind: 'workflow-file', fileName: 'report.pdf', mimeType: 'application/pdf', size: 8 })
    expect(JSON.stringify(reference)).not.toContain(root)
    const resolved = await new WorkflowFileStore(root).resolve({ ...reference, fileName: '../../forged', size: 0, mimeType: 'text/html' })
    expect(resolved.file).toEqual(reference)
    expect(await readFile(resolved.path, 'utf8')).toBe('PDF test')
    expect(safeDownloadName('C:\\exports\\report.xlsx')).toBe('report.xlsx')
  })

  it('rejects paths, expired files, missing files, changed data, zero bytes and size violations', async () => {
    let time = Date.now()
    const { store } = await setup(() => time)
    await expect(store.resolve('/etc/passwd')).rejects.toThrow('完整文件变量')
    let reserved = await store.reserve(); await writeFile(reserved.path, '')
    await expect(store.complete(reserved.fileId, 'empty.csv', 10)).rejects.toThrow('为空')
    await writeFile(reserved.path, '123456')
    await expect(store.complete(reserved.fileId, 'large.csv', 5)).rejects.toThrow('超过')
    const reference = await store.complete(reserved.fileId, 'file.csv', 10)
    await writeFile(reserved.path, 'changed!')
    await expect(store.resolve(reference)).rejects.toThrow('已变化')
    time += 8 * 24 * 60 * 60 * 1000
    await expect(store.resolve(reference)).rejects.toThrow('过期')
    await expect(store.resolve(reference)).rejects.toThrow('清理')
    reserved = await store.reserve(); await writeFile(reserved.path, 'ok')
    const next = await store.complete(reserved.fileId, 'file.bin', 10)
    time += 8 * 24 * 60 * 60 * 1000; await store.prune()
    await expect(store.resolve(next)).rejects.toThrow('清理')
  })
})

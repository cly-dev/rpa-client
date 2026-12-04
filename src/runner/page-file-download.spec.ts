import { EventEmitter } from 'node:events'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Download, Page } from 'playwright'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { capturePageFile } from './page-file-download.ts'
import { WorkflowFileStore } from './workflow-files.ts'

const roots: string[] = []
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))) })
async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'rpa-download-test-')); roots.push(root)
  return { root, store: new WorkflowFileStore(root), page: new EventEmitter() }
}
function download(overrides = {}) {
  return { suggestedFilename: () => 'report.csv', saveAs: async (path: string) => { await writeFile(path, 'hello') }, failure: async () => null, cancel: vi.fn(async () => {}), ...overrides }
}

describe('page download capture', () => {
  it('listens before the click, waits for the file and removes event listeners', async () => {
    const { store, page } = await setup()
    const file = download()
    const reference = await capturePageFile(page as unknown as Page, async () => {
      expect(page.listenerCount('download')).toBe(1)
      page.emit('download', file)
    }, { timeoutMs: 1000, maxBytes: 100, store })
    expect(reference.fileName).toBe('report.csv')
    expect(reference.size).toBe(5)
    expect(page.listenerCount('download')).toBe(0)
    expect(page.listenerCount('close')).toBe(0)
    expect(file.cancel).not.toHaveBeenCalled()
  })

  it('cleans up failed clicks, missing events and page closures', async () => {
    const { store, page } = await setup()
    await expect(capturePageFile(page as unknown as Page, async () => { throw new Error('click failed') }, { timeoutMs: 100, maxBytes: 100, store })).rejects.toThrow('click failed')
    await expect(capturePageFile(page as unknown as Page, async () => {}, { timeoutMs: 15, maxBytes: 100, store })).rejects.toThrow('超时')
    await expect(capturePageFile(page as unknown as Page, async () => { page.emit('close') }, { timeoutMs: 100, maxBytes: 100, store })).rejects.toThrow('已关闭')
    expect(page.eventNames()).toEqual([])
  })

  it('rejects interrupted and oversized files and discards partial artifacts', async () => {
    const { root, store, page } = await setup()
    const file = download({ failure: async () => 'network error' })
    await expect(capturePageFile(page as unknown as Page, async () => { page.emit('download', file) }, { timeoutMs: 1000, maxBytes: 100, store })).rejects.toThrow('network error')
    expect(file.cancel).toHaveBeenCalled()
    await expect(capturePageFile(page as unknown as Page, async () => { page.emit('download', download()) }, { timeoutMs: 1000, maxBytes: 1, store })).rejects.toThrow('大小上限')
    await vi.waitFor(async () => expect(await readdir(root)).toEqual([]))
  })

  it('cancels an active download on abort without keeping an artifact', async () => {
    const { root, store, page } = await setup()
    const controller = new AbortController()
    let rejectSave!: (error: Error) => void
    const saveAs = vi.fn(async () => new Promise<void>((_resolve, reject) => { rejectSave = reject }))
    const file = download({ saveAs, cancel: vi.fn(async () => { rejectSave?.(new Error('cancelled')) }) })
    const result = capturePageFile(page as unknown as Page, async () => { page.emit('download', file as unknown as Download) }, { timeoutMs: 1000, maxBytes: 100, store, signal: controller.signal })
    const rejected = expect(result).rejects.toThrow('stop')
    await vi.waitFor(() => expect(saveAs).toHaveBeenCalled())
    controller.abort(new Error('stop'))
    await rejected
    expect(file.cancel).toHaveBeenCalled()
    await vi.waitFor(async () => expect(await readdir(root)).toEqual([]))
  })
})

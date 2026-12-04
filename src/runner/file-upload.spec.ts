import { writeFile } from 'node:fs/promises'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { workflowFiles } from './workflow-files.ts'
import { createHttpOnlyDriver } from './playwright-driver.ts'
import type { WorkflowFileReference } from '@graph/types.ts'

const files: WorkflowFileReference[] = []
afterEach(async () => { vi.restoreAllMocks(); await Promise.all(files.splice(0).map(file => workflowFiles.discard(file.fileId))) })
async function sample(name = 'report.csv') {
  const reserved = await workflowFiles.reserve()
  await writeFile(reserved.path, 'id,name\n1,客户\n')
  const file = await workflowFiles.complete(reserved.fileId, name, 1000); files.push(file); return file
}
const request = { url: 'https://example.com/upload', method: 'POST', body: '', responseType: 'json' as const, timeoutMs: 1000 }

describe('multipart API file upload', () => {
  it('streams trusted downloaded files, retains repeated field names and lets fetch generate boundaries', async () => {
    const first = await sample(), second = await sample('other.csv')
    const send = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, options) => {
      expect(String(url)).toBe('https://example.com/upload?orderId=42')
      const headers = new Headers(options?.headers)
      expect(headers.get('authorization')).toBe('Bearer test')
      expect(headers.has('content-type')).toBe(false)
      expect(headers.has('content-length')).toBe(false)
      const form = options?.body as FormData
      expect(form.getAll('files')).toHaveLength(2)
      const file = form.get('files') as File
      expect(file.name).toBe('report.csv')
      expect(file.type).toBe('text/csv')
      expect(await file.text()).toBe('id,name\n1,客户\n')
      expect(form.get('remark')).toBe('客户确认')
      return new Response('{"fileId":"uploaded"}', { status: 201, headers: { 'Content-Type': 'application/json' } })
    })
    const result = await createHttpOnlyDriver().requestApi!({ ...request, bodyType: 'multipart',
      queryParams: [{ name: 'orderId', value: '42' }],
      headers: [{ name: 'Authorization', value: 'Bearer test' }, { name: 'Content-Type', value: 'multipart/form-data' }, { name: 'CONTENT-LENGTH', value: '1' }],
      formFields: [
        { name: 'files', type: 'file', file: { ...first, fileName: 'forged.txt' } },
        { name: 'files', type: 'file', file: second },
        { name: 'remark', type: 'text', value: '客户确认' },
      ],
    })
    expect(result).toMatchObject({ status: 201, data: { fileId: 'uploaded' } })
    expect(send).toHaveBeenCalledOnce()
  })

  it('refuses missing files and bodyless methods before contacting the server', async () => {
    const file = await sample(); await workflowFiles.discard(file.fileId)
    const send = vi.spyOn(globalThis, 'fetch')
    await expect(createHttpOnlyDriver().requestApi!({ ...request, bodyType: 'multipart', formFields: [{ name: 'file', type: 'file', file }] })).rejects.toThrow('重新执行')
    await expect(createHttpOnlyDriver().requestApi!({ ...request, method: 'GET', bodyType: 'multipart', formFields: [{ name: 'file', type: 'file', file }] })).rejects.toThrow('请求体')
    expect(send).not.toHaveBeenCalled()
  })

  it('honors cancellation and keeps existing JSON requests unchanged', async () => {
    const send = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, options) => {
      expect(options?.body).toBe('{"value":1}')
      expect(new Headers(options?.headers).get('content-type')).toBe('application/json')
      return new Response('{"ok":true}')
    })
    await expect(createHttpOnlyDriver().requestApi!({ ...request, body: '{"value":1}' })).resolves.toMatchObject({ data: { ok: true } })
    const controller = new AbortController(); controller.abort(new Error('cancelled'))
    await expect(createHttpOnlyDriver().requestApi!({ ...request, signal: controller.signal })).rejects.toThrow('cancelled')
    expect(send).toHaveBeenCalledOnce()
  })
})

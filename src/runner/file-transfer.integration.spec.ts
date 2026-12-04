import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { describe, expect, it } from 'vitest'
import { createNode, createEdge } from '@graph/mutate.ts'
import type { WorkflowFileReference, WorkflowGraph } from '@graph/types.ts'
import { checkBrowserReadiness } from './browser-readiness.ts'
import { openPlaywrightSession, type PlaywrightSession } from './playwright-driver.ts'
import { runBrowser } from './browser-run.ts'
import { workflowFiles } from './workflow-files.ts'

const enabled = process.env.RPA_BROWSER_INTEGRATION === '1' || import.meta.env.MODE === 'parallel-test'

describe.skipIf(!enabled)('browser download to multipart API upload', () => {
  it('captures an authenticated export and a blob file, uploads named fields and keeps files after browser close', async () => {
    const readiness = await checkBrowserReadiness()
    if (!readiness.available) throw new Error(readiness.message)
    const content = Buffer.from('id,name\n1,客户\n', 'utf8')
    const uploads: { auth: string; order: string; name: string; content: Buffer }[] = []
    const server = createServer(async (req, res) => {
      try {
        if (req.url === '/page') {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Set-Cookie': 'exportSession=ok; Path=/' })
          res.end('<button id="download" onclick="location.href=\'/file\'">Export</button><button id="blob" onclick="const a=document.createElement(\'a\');a.href=window.URL.createObjectURL(new window.Blob([\'blob contents\'],{type:\'text/plain\'}));a.download=\'local.txt\';a.click()">Blob</button>')
        } else if (req.url === '/file') {
          if (!req.headers.cookie?.includes('exportSession=ok')) { res.writeHead(401); res.end('no session'); return }
          res.writeHead(200, { 'Content-Type': 'text/csv', 'Content-Disposition': 'attachment; filename="report.csv"' }); res.end(content)
        } else if (req.url === '/upload') {
          const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk))
          const form = await new Request('http://localhost/upload', { method: 'POST', headers: { 'content-type': req.headers['content-type']! }, body: new Uint8Array(Buffer.concat(chunks)) }).formData()
          const file = form.get('attachment') as File
          uploads.push({ auth: req.headers.authorization ?? '', order: String(form.get('orderId')), name: file.name, content: Buffer.from(await file.arrayBuffer()) })
          res.writeHead(201, { 'Content-Type': 'application/json' }); res.end('{"data":{"id":"saved-file"}}')
        } else { res.writeHead(404); res.end() }
      } catch (error) { res.writeHead(500); res.end(String(error)) }
    })
    let session: PlaywrightSession | undefined
    const files: WorkflowFileReference[] = []
    try {
      await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve() }) })
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
      session = await openPlaywrightSession({ headless: true })
      const start = createNode('start', { x: 0, y: 0 }), download = createNode('file-download', { x: 200, y: 0 }), upload = createNode('api-request', { x: 400, y: 0 }), end = createNode('end', { x: 600, y: 0 })
      const graph: WorkflowGraph = { workflowId: 'transfer-test', name: '下载上传', version: 1, entryNodeId: start.id, context: { inputs: [{ name: 'orderId', type: 'string' }], variables: [] }, nodes: [
        { ...start, config: { type: 'start', url: `${base}/page` } },
        { ...download, config: { type: 'file-download', selector: '#download', timeoutMs: 5000, maxSizeMb: 1, outputName: 'downloadedFile' } },
        { ...upload, config: { type: 'api-request', url: `${base}/upload`, method: 'POST', headers: [{ name: 'Authorization', value: 'Bearer test-token' }], body: '', bodyType: 'multipart', formFields: [{ name: 'attachment', type: 'file', value: { kind: 'variable', name: 'downloadedFile' } }, { name: 'orderId', type: 'text', value: { kind: 'workflow-input', name: 'orderId' } }], responseType: 'json', jsonPath: 'data.id', outputName: 'uploadedId', timeoutMs: 5000 } }, end,
      ], edges: [createEdge(start.id, 'default', download.id), createEdge(download.id, 'default', upload.id), createEdge(upload.id, 'default', end.id)] }
      const state = await runBrowser(graph, session.driver, { onUpdate() {}, wait: async () => {} }, { inputs: { orderId: '42' } })
      expect(state.status, state.logs.map(line => line.message).join('\n')).toBe('succeeded')
      files.push(state.variables!.downloadedFile as WorkflowFileReference)
      expect(state.variables!.uploadedId).toBe('saved-file')
      expect(uploads).toEqual([{ auth: 'Bearer test-token', order: '42', name: 'report.csv', content }])
      const blob = await session.driver.downloadFile!('#blob', 5000, 1024)
      files.push(blob)
      expect(blob.fileName).toBe('local.txt')
      expect(blob.size).toBe(13)
      await session.close(); session = undefined
      const persisted = await workflowFiles.resolve(files[0])
      expect(persisted.file.size).toBe(content.length)
    } finally {
      await session?.close()
      await Promise.all(files.map(file => workflowFiles.discard(file.fileId)))
      server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()))
    }
  }, 30000)
})

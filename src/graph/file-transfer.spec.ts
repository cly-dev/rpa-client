import { describe, expect, it } from 'vitest'
import { createNode, createEdge } from './mutate.ts'
import { parseWorkflow } from './parse.ts'
import { validateGraph } from './validate.ts'
import { availableVariableNames, nodeOutputDefinitions } from './workflow-variables.ts'
import { workflowNeedsBrowser } from '../runner/page-requirement.ts'
import { runBrowser } from '../runner/browser-run.ts'
import { runDry } from '../runner/dry-run.ts'
import type { WorkflowGraph, WorkflowFileReference } from './types.ts'

const file: WorkflowFileReference = { kind: 'workflow-file', fileId: '11111111-1111-4111-8111-111111111111', fileName: 'export.pdf', mimeType: 'application/pdf', size: 8, expiresAt: '2099-01-01T00:00:00Z' }
function workflow(): WorkflowGraph {
  const start = createNode('start', { x: 0, y: 0 }), download = createNode('file-download', { x: 200, y: 0 }), upload = createNode('api-request', { x: 400, y: 0 }), end = createNode('end', { x: 600, y: 0 })
  return { workflowId: 'file-transfer', version: 1, name: '文件上传', entryNodeId: start.id,
    nodes: [start, { ...download, config: { ...download.config as Extract<typeof download.config, { type: 'file-download' }>, selector: '#download', outputMode: 'update', updateVariable: 'currentFile' } }, { ...upload, config: { type: 'api-request', url: 'https://example.com/upload', method: 'POST', body: 'unused invalid json {', bodyType: 'multipart', formFields: [
      { name: 'file', type: 'file', value: { kind: 'variable', name: 'currentFile' } },
      { name: 'order', type: 'text', value: { kind: 'literal', value: '{{inputs.orderId}}' } },
    ], responseType: 'json', jsonPath: 'data', outputName: 'uploaded', timeoutMs: 1000 } }, end],
    edges: [createEdge(start.id, 'default', download.id), createEdge(download.id, 'default', upload.id), createEdge(upload.id, 'default', end.id)] }
}

describe('file transfer graph integration', () => {
  it('round-trips downloads and file bindings, exposes shared variables and identifies browser requirements', () => {
    const graph = workflow(), parsed = parseWorkflow(JSON.parse(JSON.stringify(graph)))
    expect(parsed.ok).toBe(true); if (!parsed.ok) return
    expect(validateGraph(parsed.graph)).toEqual([])
    const [download, upload] = parsed.graph.nodes.slice(1, 3)
    expect(nodeOutputDefinitions(download)[0]).toMatchObject({ name: 'downloadedFile', variableName: 'currentFile', type: 'object' })
    expect(availableVariableNames(parsed.graph, upload.id)).toContain('currentFile')
    expect(availableVariableNames(parsed.graph, upload.id)).toContain('currentFile.fileName')
    expect(workflowNeedsBrowser([parsed.graph])).toBe(true)
    expect(workflowNeedsBrowser([{ ...parsed.graph, nodes: [upload] }])).toBe(false)
  })

  it('passes a complete file variable to multipart upload and extracts normal response outputs', async () => {
    const graph = workflow()
    const result = await runBrowser(graph, {
      async openPage() {}, async click() {}, async type() {}, async extract() { return '' }, async waitFor() {},
      async downloadFile(selector, timeout, maxBytes) { expect(selector).toBe('#download'); expect(timeout).toBe(60000); expect(maxBytes).toBe(100 * 1024 * 1024); return file },
      async requestApi(config) {
        expect(config.bodyType).toBe('multipart')
        expect(config.body).toBe('')
        expect(config.formFields).toEqual([{ name: 'file', type: 'file', file }, { name: 'order', type: 'text', value: '42' }])
        return { status: 200, url: config.url, data: { data: { id: 'saved' } } }
      },
    }, { onUpdate() {}, wait: async () => {} }, { inputs: { orderId: '42' } })
    expect(result.status).toBe('succeeded')
    expect(result.variables?.currentFile).toEqual(file)
    expect(result.variables?.uploaded).toEqual({ id: 'saved' })
  })

  it('does not create fake file references during dry runs and validates required file fields', async () => {
    const graph = workflow()
    const result = await runDry(graph, { onUpdate() {}, wait: async () => {} })
    expect(result.outputs[graph.nodes[1]!.id]).toEqual({ downloadedFile: null })
    const invalid = { ...graph, nodes: graph.nodes.map(node => node.config.type === 'file-download' ? { ...node, config: { ...node.config, selector: '', maxSizeMb: 0 } } : node.config.type === 'api-request' ? { ...node, config: { ...node.config, method: 'GET' } } : node) }
    expect(validateGraph(invalid).map(issue => issue.code)).toContain('file-download-config-invalid')
    expect(validateGraph(invalid).map(issue => issue.code)).toContain('api-request-body-invalid')
  })
})

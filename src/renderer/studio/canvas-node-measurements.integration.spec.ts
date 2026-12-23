import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { chromium } from 'playwright'
import { createServer } from 'vite'
import { expect, it } from 'vitest'

const entryId = resolve('canvas-node-measurements-fixture.tsx')
const fixture = `
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { ReactFlow, useStoreApi } from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import { CanvasNodeMeasurements } from '/src/renderer/studio/CanvasNodeMeasurements.tsx'
import { FlowNode } from '/src/renderer/studio/FlowNode.tsx'

const nodeTypes = { studio: FlowNode }
const nodes = [
  { id: 'start', type: 'studio', position: { x: 60, y: 60 }, data: { type: 'start', name: '开始', status: 'pending' } },
  { id: 'end', type: 'studio', position: { x: 400, y: 150 }, data: { type: 'end', name: '结束', status: 'pending' } },
]
const edges = [{ id: 'link', source: 'start', sourceHandle: 'default', target: 'end' }]

function ResetMeasurements() {
  const store = useStoreApi()
  return <button onClick={event => {
    const { setNodes, nodeLookup, edges } = store.getState()
    setNodes(nodes.map(node => ({ ...node, data: { ...node.data } })))
    event.currentTarget.dataset.reset = String(!nodeLookup.get('start').internals.handleBounds && edges.length === 1)
  }}>重放未测量的节点快照</button>
}

createRoot(document.getElementById('root')).render(<StrictMode>
  <ReactFlow nodes={nodes} edges={edges} nodeTypes={nodeTypes}>
    <ResetMeasurements />
    <CanvasNodeMeasurements />
  </ReactFlow>
</StrictMode>)
`

it.skipIf(process.env.RPA_BROWSER_INTEGRATION !== '1' || !existsSync(chromium.executablePath()))(
  'restores existing edges when a controlled render invalidates measured handles without resizing the nodes',
  async () => {
    const server = await createServer({
      configFile: false,
      esbuild: { jsx: 'automatic' },
      resolve: { alias: { '@graph': resolve('src/graph') } },
      server: { host: '127.0.0.1', port: 0 },
      plugins: [{
        name: 'canvas-node-measurements-fixture',
        resolveId(id) { if (id === '/canvas-node-measurements-fixture.tsx') return entryId },
        load(id) { if (id === entryId) return fixture },
        configureServer(instance) {
          instance.middlewares.use('/__canvas_measurements', (_request, response) => {
            response.setHeader('Content-Type', 'text/html; charset=utf-8')
            response.end('<div id="root" style="width: 800px; height: 450px"></div><script type="module" src="/canvas-node-measurements-fixture.tsx"></script>')
          })
        },
      }],
    })
    let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined
    try {
      await server.listen()
      browser = await chromium.launch({ headless: true })
      const page = await browser.newPage()
      await page.addInitScript(() => {
        const NativeObserver = window.ResizeObserver
        const observed = new WeakSet<Element>()
        // These boxes keep the same size when the controlled snapshot changes.
        // Require recovery even when the observer does not measure them again.
        window.ResizeObserver = class extends NativeObserver {
          override observe(target: Element, options?: ResizeObserverOptions): void {
            if (target.matches('.react-flow__node')) {
              if (observed.has(target)) return
              observed.add(target)
            }
            super.observe(target, options)
          }
        }
      })
      const address = server.httpServer!.address() as { port: number }
      await page.goto(`http://127.0.0.1:${address.port}/__canvas_measurements`)
      const edge = page.locator('.react-flow__edge-path')
      const reset = page.getByRole('button', { name: '重放未测量的节点快照' })
      await edge.waitFor({ state: 'visible' })
      for (let attempt = 0; attempt < 3; attempt += 1) {
        await reset.evaluate((button: HTMLButtonElement) => button.click())
        expect(await reset.getAttribute('data-reset')).toBe('true')
        await edge.waitFor({ state: 'visible', timeout: 2000 })
      }
      expect(await edge.count()).toBe(1)
    } finally {
      await browser?.close()
      await server.close()
    }
  },
  20_000,
)

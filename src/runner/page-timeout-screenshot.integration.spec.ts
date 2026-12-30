import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { tmpdir } from 'node:os'
import { expect, it } from 'vitest'
import { createEdge, createNode } from '../graph/mutate.ts'
import { createLazyBrowserDriver } from '../main/lazy-browser-driver.ts'
import { timeoutScreenshotInLog } from '../shared/timeout-screenshot.ts'
import { runBrowser } from './browser-run.ts'
import { createHttpOnlyDriver, openPlaywrightSession } from './playwright-driver.ts'

it.skipIf(process.env.RPA_BROWSER_INTEGRATION !== '1').each(['page-action', 'wait'] as const)('records a previewable headless screenshot on %s timeout', async type => {
  const directory = await mkdtemp(join(tmpdir(), 'rpa-timeout-'))
  const lazy = createLazyBrowserDriver(createHttpOnlyDriver(), () => openPlaywrightSession({ headless: true, diagnosticDirectory: directory }))
  const start = { ...createNode('start', { x: 0, y: 0 }), config: { type: 'start' as const, url: 'about:blank' } }
  const action = {
    ...createNode(type, { x: 1, y: 0 }),
    config: type === 'wait'
      ? { type, mode: 'visible' as const, ms: 150, selector: '#basic_username' }
      : { type, steps: [{ type: 'type' as const, selector: '#basic_username', value: { kind: 'literal' as const, value: 'demo' } }] },
    execution: { timeoutMs: type === 'wait' ? 1_000 : 150, maxAttempts: 1, onError: 'human-handoff' as const },
  }
  try {
    const state = await runBrowser({ workflowId: 'login', version: 1, name: '登录', entryNodeId: start.id, nodes: [start, action], edges: [createEdge(start.id, 'default', action.id)] },
      lazy.driver, { onUpdate() {}, wait: async () => {} })
    expect(state.status).toBe('failed')
    const diagnostic = state.logs.find(line => line.nodeId === action.id && line.message.includes('超时诊断'))?.message
    expect(diagnostic, state.logs.map(l => l.message).join(' ')).toContain('当前 URL：about:blank')
    const file = diagnostic!.split('页面截图：')[1]!
    expect(timeoutScreenshotInLog(diagnostic!)?.name).toBe(basename(file))
    expect(file.startsWith(directory)).toBe(true)
    expect((await readFile(file)).subarray(1, 4).toString()).toBe('PNG')
  } finally {
    await lazy.getSession()?.close()
    await rm(directory, { recursive: true, force: true })
  }
})

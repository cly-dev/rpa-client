import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { expect, it } from 'vitest'
import { createEdge, createNode } from '../graph/mutate.ts'
import { createLazyBrowserDriver } from '../main/lazy-browser-driver.ts'
import { runBrowser } from './browser-run.ts'
import { createHttpOnlyDriver, openPlaywrightSession } from './playwright-driver.ts'

it.skipIf(process.env.RPA_BROWSER_INTEGRATION !== '1')('records the headless login page and screenshot before closing the session', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'rpa-timeout-'))
  const lazy = createLazyBrowserDriver(createHttpOnlyDriver(), () => openPlaywrightSession({ headless: true, diagnosticDirectory: directory }))
  const start = { ...createNode('start', { x: 0, y: 0 }), config: { type: 'start' as const, url: 'about:blank' } }
  const action = { ...createNode('page-action', { x: 1, y: 0 }), config: { type: 'page-action' as const, steps: [
    { type: 'type' as const, selector: '#basic_username', value: { kind: 'literal' as const, value: 'demo' } },
  ] }, execution: { timeoutMs: 150, maxAttempts: 1, onError: 'human-handoff' as const } }
  try {
    const state = await runBrowser({ workflowId: 'login', version: 1, name: '登录', entryNodeId: start.id, nodes: [start, action], edges: [createEdge(start.id, 'default', action.id)] },
      lazy.driver, { onUpdate() {}, wait: async () => {} })
    const diagnostic = state.logs.map(line => line.message).find(message => message.includes('超时诊断'))
    expect(diagnostic, state.logs.map(l => l.message).join(' ')).toContain('当前 URL：about:blank')
    const file = diagnostic!.split('页面截图：')[1]!
    expect(file.startsWith(directory)).toBe(true)
    expect((await readFile(file)).subarray(1, 4).toString()).toBe('PNG')
  } finally {
    await lazy.getSession()?.close()
    await rm(directory, { recursive: true, force: true })
  }
})

import { expect, it, vi } from 'vitest'
import type { WorkflowLlmConfig } from '@graph/types.ts'
import type { BrowserDriver } from '@runner/browser-run.ts'
import { authenticatedDriver } from './authenticated-driver.ts'

it('refreshes service AI credentials in the main run and each loop window', async () => {
  const generateText = vi.fn(async (_prompt: string, config: WorkflowLlmConfig) => config.apiKey)
  const child = { generateText } as unknown as BrowserDriver
  const close = vi.fn(async () => {})
  const prepareLoopWindows = async () => async () => ({ driver: child, close })
  const driver = { generateText, prepareLoopWindows } as unknown as BrowserDriver
  const base = 'https://test.invalid/api/v1/llm-configs/'
  const config = { apiKey: 'start.token.sig', baseUrl: `${base}model` } as WorkflowLlmConfig
  const getToken = vi.fn().mockResolvedValueOnce('current.token.sig').mockResolvedValueOnce('later.token.sig')
  const wrapped = authenticatedDriver(driver, config.apiKey, base, getToken)

  await expect(wrapped.generateText?.('first', config)).resolves.toBe('current.token.sig')
  const openWindow = await wrapped.prepareLoopWindows!()
  const loop = await openWindow(new AbortController().signal)
  await expect(loop.driver.generateText?.('second', config)).resolves.toBe('later.token.sig')
  await expect(loop.driver.generateText?.('external', { ...config, baseUrl: 'https://external.invalid' })).resolves.toBe(config.apiKey)
  await loop.close()
  expect(close).toHaveBeenCalledOnce()
  expect(getToken).toHaveBeenCalledTimes(2)
})

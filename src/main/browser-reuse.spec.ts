import { describe, expect, it } from 'vitest'
import { shouldReuseBrowser } from './browser-reuse.ts'

const current = { required: true, requested: true, headless: false, entryHasUrl: false, sessionAvailable: true, currentUrl: 'https://example.test/order' }
describe('existing browser reuse', () => {
  it('keeps the current session even when the selected node explicitly navigates', () => {
    expect(shouldReuseBrowser(current)).toBe(true)
    expect(shouldReuseBrowser({ ...current, entryHasUrl: true })).toBe(true)
  })
  it.each([{ sessionAvailable: false }, { currentUrl: 'about:blank' }, { headless: true }])('requires an available current page before running (%j)', unavailable => {
    expect(() => shouldReuseBrowser({ ...current, ...unavailable })).toThrow('没有可复用')
  })
  it('preserves the original full-run and single-node browser policy', () => {
    expect(shouldReuseBrowser({ ...current, required: false })).toBe(true)
    expect(shouldReuseBrowser({ ...current, required: false, entryHasUrl: true })).toBe(false)
    expect(shouldReuseBrowser({ ...current, required: false, requested: false })).toBe(false)
    expect(shouldReuseBrowser({ ...current, required: false, headless: true })).toBe(false)
  })
})

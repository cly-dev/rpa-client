import { describe, expect, it, vi } from 'vitest'
import type { BrowserDriver } from '@runner/browser-run.ts'
import { createLazyBrowserDriver } from './lazy-browser-driver.ts'

function fakeDriver(calls: string[], onUrlChange?: (listener: (url: string) => void) => () => void): BrowserDriver {
  return {
    async openPage(url) { calls.push(`open:${url}`) },
    async click(selector) { calls.push(`click:${selector}`) },
    async type() {},
    async extract() { return '' },
    async waitFor() {},
    currentUrl() { return calls.some(call => call.startsWith('open:')) ? 'https://example.com' : '' },
    onUrlChange,
  }
}

describe('lazy browser driver', () => {
  it('opens a page for downloads and forwards cancellation to downloads and HTTP uploads', async () => {
    const controller = new AbortController()
    const reference = { kind: 'workflow-file' as const, fileId: '11111111-1111-4111-8111-111111111111', fileName: 'file.csv', mimeType: 'text/csv', size: 1, expiresAt: '2099-01-01T00:00:00Z' }
    const downloadFile = vi.fn(async () => reference)
    const requestApi = vi.fn(async () => ({ data: null, url: 'https://example.com/upload', status: 200 }))
    const page = { ...fakeDriver([]), downloadFile, requestApi }
    const openSession = vi.fn(async () => ({ driver: page }))
    const { driver } = createLazyBrowserDriver(fakeDriver([]), openSession, undefined, controller.signal)
    await driver.downloadFile!('#download', 1000, 1024)
    expect(openSession).toHaveBeenCalledOnce()
    expect(downloadFile).toHaveBeenCalledWith('#download', 1000, 1024, controller.signal)
    await driver.requestApi!({ url: 'https://example.com/upload', method: 'POST', body: '', timeoutMs: 1000, responseType: 'json' })
    expect(requestApi).toHaveBeenCalledWith(expect.objectContaining({ signal: controller.signal }))
  })

  it('does not launch a browser for an empty start or a time-only wait', async () => {
    const openSession = vi.fn(async () => ({ driver: fakeDriver([]) }))
    const { driver, getSession } = createLazyBrowserDriver(fakeDriver([]), openSession)
    expect(driver.currentUrl?.()).toBe('')
    await driver.waitFor(1, '')
    expect(getSession()).toBeUndefined()
    expect(openSession).not.toHaveBeenCalled()
  })

  it('launches once at the first actual page action and forwards URL changes', async () => {
    const calls: string[] = []
    let notifyUrl: ((url: string) => void) | undefined
    const page = fakeDriver(calls, listener => { notifyUrl = listener; return () => { notifyUrl = undefined } })
    const openSession = vi.fn(async () => ({ driver: page }))
    const { driver } = createLazyBrowserDriver(fakeDriver([]), openSession)
    const onUrl = vi.fn()
    const stop = driver.onUrlChange?.(onUrl)
    expect(openSession).not.toHaveBeenCalled()

    await driver.openPage('https://example.com')
    await driver.click('button')
    expect(openSession).toHaveBeenCalledOnce()
    expect(calls).toEqual(['open:https://example.com', 'click:button'])
    notifyUrl?.('https://example.com/next')
    expect(onUrl).toHaveBeenCalledWith('https://example.com/next')
    stop?.()
  })

  it('launches Chromium and forwards list row operations', async () => {
    const operateListRows = vi.fn(async () => ({
      totalPageRows: 1, targetDataCount: 1, matchedCount: 1, updatedCount: 1,
      deletedCount: 0, finalPageRows: 1, missingItems: [], duplicateItems: [], deletedKeys: [],
    }))
    const page: BrowserDriver = { ...fakeDriver([]), operateListRows }
    const openSession = vi.fn(async () => ({ driver: page }))
    const { driver } = createLazyBrowserDriver(fakeDriver([]), openSession)

    const result = await driver.operateListRows!({
      containerSelector: '#items', rowSelectorMode: 'class-contains', rowSelector: 'Item__row',
      matchFields: [{ selector: '[class*="Item__sku"]', matchMode: 'exact', readMode: 'text', trim: true, ignoreCase: false }],
      items: [{ index: 0, matchValues: ['SKU-1'], actionValues: [] }], actions: [],
      unmatchedMode: 'keep', deleteSelector: '', confirmSelector: '', waitAfterDeleteMs: 0, maxDeleteCount: 1,
      missingMatchAction: 'stop', duplicateMatchAction: 'all', emptySourceAction: 'stop', timeoutMs: 5_000,
    })

    expect(openSession).toHaveBeenCalledOnce()
    expect(operateListRows).toHaveBeenCalledOnce()
    expect(result.matchedCount).toBe(1)
  })

  it('launches Chromium and forwards file upload operations', async () => {
    const uploadFileFromUrl = vi.fn(async () => ({ fileName: 'image.png', mimeType: 'image/png', size: 128 }))
    const page: BrowserDriver = { ...fakeDriver([]), uploadFileFromUrl }
    const openSession = vi.fn(async () => ({ driver: page }))
    const { driver } = createLazyBrowserDriver(fakeDriver([]), openSession)

    const result = await driver.uploadFileFromUrl?.('#image-file', 'https://example.com/image.png')

    expect(openSession).toHaveBeenCalledOnce()
    expect(uploadFileFromUrl).toHaveBeenCalledWith('#image-file', 'https://example.com/image.png')
    expect(result).toEqual({ fileName: 'image.png', mimeType: 'image/png', size: 128 })
  })
  it('forwards standalone wait conditions separately from page-action waits', async () => {
    const waitForCondition = vi.fn(async () => undefined)
    const waitFor = vi.fn(async () => undefined)
    const page = { ...fakeDriver([]), waitFor, waitForCondition }
    const openSession = vi.fn(async () => ({ driver: page }))
    const { driver } = createLazyBrowserDriver(fakeDriver([]), openSession)
    await driver.waitForCondition!(900, '#wanted', 'hidden')
    expect(openSession).toHaveBeenCalledOnce()
    expect(waitForCondition).toHaveBeenCalledWith(900, '#wanted', 'hidden')
    expect(waitFor).not.toHaveBeenCalled()
    await driver.waitFor(500, '#ready')
    expect(waitFor).toHaveBeenCalledWith(500, '#ready', undefined)
    expect(waitForCondition).toHaveBeenCalledOnce()
  })
})

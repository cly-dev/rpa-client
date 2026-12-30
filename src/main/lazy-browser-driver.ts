import type { BrowserDriver } from '@runner/browser-run.ts'

interface BrowserSession { readonly driver: BrowserDriver }

const PAGE_METHODS = new Set([
  'openPage', 'reloadPage', 'hover', 'click', 'waitUntilEnabled', 'selectOption', 'type', 'extract', 'waitForLoading',
  'downloadFile', 'uploadFileFromUrl', 'extractList', 'extractListAuto', 'extractListAi', 'extractElementAi', 'operateListRows', 'waitForResponse',
  'waitForUrl', 'elementState', 'waitForPageSettled',
  'preparePageClick', 'recoverPageTarget',
])

/** Start Chromium only when an executed step actually needs a page. */
export function createLazyBrowserDriver<T extends BrowserSession>(
  fallback: BrowserDriver,
  openSession: () => Promise<T>,
  initialSession?: T,
  signal?: AbortSignal,
): { driver: BrowserDriver; getSession: () => T | undefined } {
  let session = initialSession
  let opening: Promise<T> | undefined
  let stopSessionListener: (() => void) | undefined
  const urlListeners = new Set<(url: string) => void>()

  const attachListener = (): void => {
    stopSessionListener?.()
    stopSessionListener = session?.driver.onUrlChange?.(url => {
      for (const listener of urlListeners) listener(url)
    })
  }
  if (session !== undefined) attachListener()

  const pageDriver = async (): Promise<BrowserDriver> => {
    if (session !== undefined) return session.driver
    opening ??= openSession().then(opened => {
      session = opened
      attachListener()
      return opened
    }).finally(() => { opening = undefined })
    return (await opening).driver
  }

  const driver = new Proxy(fallback, {
    get(target, property) {
      if (property === 'captureTimeoutScreenshot') return session?.driver.captureTimeoutScreenshot
      if (property === 'preparePageClick' || property === 'recoverPageTarget') return session?.driver[property]
      if (property === 'currentUrl') return () => session?.driver.currentUrl?.() ?? ''
      if (property === 'currentTitle') return session?.driver.currentTitle === undefined ? undefined : () => session!.driver.currentTitle!()
      if (property === 'prepareLoopWindows') return async () => {
        signal?.throwIfAborted()
        const source = await pageDriver()
        signal?.throwIfAborted()
        if (!source.prepareLoopWindows) throw new Error('当前浏览器驱动不支持多窗口循环')
        return source.prepareLoopWindows()
      }
      if (property === 'onUrlChange') return (listener: (url: string) => void) => {
        urlListeners.add(listener)
        if (session !== undefined && stopSessionListener === undefined) attachListener()
        return () => {
          urlListeners.delete(listener)
          if (urlListeners.size === 0) {
            stopSessionListener?.()
            stopSessionListener = undefined
          }
        }
      }
      if (property === 'requestApi') return (...args: unknown[]) => {
        const source = session?.driver ?? target
        const method = source.requestApi
        if (method === undefined) throw new Error('当前驱动不支持接口请求')
        return Reflect.apply(method, source, signal ? [{ ...(args[0] as object), signal }] : args)
      }
      if (property === 'waitForCondition') return (ms: number, selector: string, state: 'visible' | 'hidden') => {
        return pageDriver().then(source => {
          if (source.waitForCondition === undefined) throw new Error('当前浏览器驱动不支持等待节点定位')
          return source.waitForCondition(ms, selector, state)
        })
      }
      if (property === 'waitFor') return (ms: number, selector?: string, state?: 'visible' | 'hidden') => {
        if (session === undefined && !selector?.trim()) return new Promise<void>(resolve => { setTimeout(resolve, Math.max(0, ms)) })
        return pageDriver().then(source => source.waitFor(ms, selector ?? '', state))
      }
      if (typeof property === 'string' && PAGE_METHODS.has(property)) return (...args: unknown[]) => pageDriver().then(source => {
        const method = Reflect.get(source, property) as unknown
        if (typeof method !== 'function') throw new Error(`当前浏览器驱动不支持 ${property}`)
        return Reflect.apply(method, source, property === 'downloadFile' && signal ? [...args.slice(0, 3), signal] : args)
      })
      return Reflect.get(target, property)
    },
  }) as BrowserDriver

  return { driver, getSession: () => session }
}

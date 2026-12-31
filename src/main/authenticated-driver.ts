import type { WorkflowLlmConfig } from '@graph/types.ts'
import type { BrowserDriver } from '@runner/browser-run.ts'

const llmArgument = new Map<keyof BrowserDriver, number>([
  ['recoverPageTarget', 1],
  ['extractListAi', 3],
  ['extractElementAi', 1],
  ['generateListAiFill', 1],
  ['generateText', 1],
  ['generateAgent', 3],
  ['generateCondition', 2],
  ['generateSwitch', 3],
  ['recognizeImage', 3],
])

/** Use the current service JWT when AI work starts, including in each loop window. */
export function authenticatedDriver(driver: BrowserDriver, initialToken: string, proxyBase: string, getToken: () => Promise<string>): BrowserDriver {
  return new Proxy(driver, {
    get(target, property, receiver) {
      const method: unknown = Reflect.get(target, property, receiver)
      if (typeof method !== 'function') return method
      if (property === 'prepareLoopWindows') {
        return async () => {
          const openWindow = await target.prepareLoopWindows!()
          return async (signal: AbortSignal) => {
            const window = await openWindow(signal)
            return { driver: authenticatedDriver(window.driver, initialToken, proxyBase, getToken), close: () => window.close() }
          }
        }
      }
      const index = llmArgument.get(property as keyof BrowserDriver)
      if (index === undefined) return method.bind(target)
      return async (...args: unknown[]) => {
        const llm = args[index] as WorkflowLlmConfig | undefined
        if (llm?.apiKey === initialToken && llm.baseUrl?.startsWith(proxyBase)) {
          args[index] = { ...llm, apiKey: await getToken() }
        }
        return Reflect.apply(method, target, args)
      }
    },
  })
}

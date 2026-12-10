/** Explicitly marks content-independent picks so replay never recovers by old text. */
export const CONTAINER_SELECTOR_PREFIX = 'container:'

export function containerSelectorPath(selector: string): string | undefined {
  const value = selector.trim()
  if (!value.startsWith(CONTAINER_SELECTOR_PREFIX)) return undefined
  const path = value.slice(CONTAINER_SELECTOR_PREFIX.length).trim()
  if (path === '') throw new Error('容器选择器不能为空，请重新拾取容器')
  return path
}

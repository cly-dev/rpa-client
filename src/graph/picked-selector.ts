const FINGERPRINT_PREFIXES = ['text-exact:rpa-context:', 'rpa-fingerprint:'] as const

export const PICKED_SCOPE_ROOTS = [
  'dialog', 'form', '[role="dialog"]', '[role="alertdialog"]', '[role="form"]',
  '[role="region"]', '[role="toolbar"]', '.arco-drawer-wrapper', '.arco-modal-wrapper',
  '.ant-drawer', '.ant-modal', '.el-drawer', '.el-dialog', '.modal',
] as const

export const PICKED_SCOPE_REGIONS = [
  'footer', '[role="contentinfo"]', '.arco-drawer-footer', '.arco-drawer-content',
  '.arco-modal-footer', '.arco-modal-content', '.ant-drawer-footer', '.ant-drawer-body',
  '.ant-modal-footer', '.ant-modal-body', '.el-drawer__footer', '.el-drawer__body',
  '.el-dialog__footer', '.el-dialog__body', '.modal-footer', '.modal-body',
] as const

/** Upgrade an old picker-generated portal path without dropping a business field or row scope. */
export function legacyPickedScope(path: string | undefined): string | undefined {
  const parts = path?.trim().split(/\s*>\s*/) ?? []
  if (parts[0] !== 'html' || !/^body(?::nth-of-type\(1\))?$/.test(parts[1] ?? '')) return undefined
  const segments = parts.slice(2)
  if (segments.some(segment => !/^[a-z][\w-]*(?:\.[\w-]+)*(?::nth-of-type\(\d+\))?$/.test(segment))) return undefined

  const includes = (segment: string, selector: string): boolean => {
    const tokens = segment.replace(/:nth-of-type\(\d+\)$/, '').split('.')
    return selector.startsWith('.') ? tokens.slice(1).includes(selector.slice(1)) : tokens[0] === selector
  }
  const rootIndex = segments.findIndex(segment => PICKED_SCOPE_ROOTS.some(root => includes(segment, root)))
  if (rootIndex < 0) return undefined
  const regionIndex = segments.map(segment => PICKED_SCOPE_REGIONS.some(region => includes(segment, region))).lastIndexOf(true)
  const boundary = Math.max(rootIndex, regionIndex)
  const layout = /^(?:div|span)(?:\.(?:arco-space(?:-[\w-]+)?|ant-space(?:-[\w-]+)?|el-space(?:__[\w-]+)?))*(?::nth-of-type\(\d+\))?$/
  if (segments.slice(boundary + 1).some(segment => !layout.test(segment))) return undefined
  const root = PICKED_SCOPE_ROOTS.find(scope => includes(segments[rootIndex]!, scope))!
  const region = boundary === rootIndex ? undefined : PICKED_SCOPE_REGIONS.find(scope => includes(segments[boundary]!, scope))
  return region === undefined ? root : `${root} ${region}`
}

interface SelectorFingerprintIdentity {
  readonly css?: unknown
  readonly parentPath?: unknown
  readonly tag?: unknown
  readonly role?: unknown
  readonly semanticScope?: unknown
}

function parseFingerprint(selector: string): SelectorFingerprintIdentity | undefined {
  const prefix = FINGERPRINT_PREFIXES.find(item => selector.startsWith(item))
  if (prefix === undefined) return undefined
  try {
    return JSON.parse(decodeURIComponent(selector.slice(prefix.length))) as SelectorFingerprintIdentity
  } catch {
    return undefined
  }
}

function fingerprintIdentity(selector: string): string | undefined {
  const parsed = parseFingerprint(selector)
  if (parsed === undefined || typeof parsed.css !== 'string' || typeof parsed.tag !== 'string') return undefined
  return JSON.stringify({
    tag: parsed.tag,
    css: parsed.css,
    parentPath: typeof parsed.semanticScope === 'string' ? parsed.semanticScope : typeof parsed.parentPath === 'string' ? parsed.parentPath : '',
  })
}

/** Fingerprint text may change when a dropdown opens; its DOM identity does not. */
export function pickedSelectorsTargetSameElement(left: string, right: string): boolean {
  if (left === right) return true
  const leftIdentity = fingerprintIdentity(left)
  return leftIdentity !== undefined && leftIdentity === fingerprintIdentity(right)
}

export function shouldInsertDropdownTrigger(previousClickSelectors: readonly string[], triggerSelector: string): boolean {
  return !previousClickSelectors.some(selector => pickedSelectorsTargetSameElement(selector, triggerSelector))
}

export function isPickedDropdownOption(selector: string): boolean {
  const parsed = parseFingerprint(selector)
  if (parsed?.tag === 'option' || parsed?.role === 'option' || parsed?.role === 'menuitem' || parsed?.role === 'treeitem') return true
  // Readable selectors produced by the picker carry the option's popup as
  // their parent instead of an encoded role/tag fingerprint.
  const separator = ' · 父级:'
  const separatorAt = selector.lastIndexOf(separator)
  if (!selector.startsWith('text-exact:') || separatorAt < 0) return false
  const parentPath = selector.slice(separatorAt + separator.length)
  return /(?:arco-(?:tree-)?select-popup|arco-trigger-popup|arco-select-popup|ant-select-dropdown|el-select-dropdown|\[role=["']?(?:listbox|menu)["']?\])/i.test(parentPath)
}

export function looksLikeDropdownTrigger(selector: string): boolean {
  const parsed = parseFingerprint(selector)
  if (parsed === undefined) return false
  const tag = typeof parsed.tag === 'string' ? parsed.tag.toLowerCase() : ''
  const role = typeof parsed.role === 'string' ? parsed.role.toLowerCase() : ''
  if (tag === 'label' || role === 'treeitem' || role === 'option' || role === 'menuitem') return false
  return role === 'combobox' || role === 'button' || tag === 'button' || tag === 'select' || tag === 'input'
}

export function shouldInsertPickedDropdownSteps(triggerSelector: string | undefined, optionSelector: string | undefined, previousClickSelectors: readonly string[]): boolean {
  return triggerSelector !== undefined
    && optionSelector !== undefined
    && looksLikeDropdownTrigger(triggerSelector)
    && isPickedDropdownOption(optionSelector)
    && shouldInsertDropdownTrigger(previousClickSelectors, triggerSelector)
}

/** Last child segment of a picked CSS path; '>' inside attributes/:has is data. */
export function pickedParentTail(path: string): string {
  let last = 0
  let quote = ''
  let depth = 0
  let escaped = false
  for (let i = 0; i < path.length; i += 1) {
    const char = path[i]!
    if (escaped) { escaped = false; continue }
    if (char === '\\') { escaped = true; continue }
    if (quote) { if (char === quote) quote = ''; continue }
    if (char === '"' || char === "'") { quote = char; continue }
    if (char === '[' || char === '(') depth += 1
    else if (char === ']' || char === ')') depth -= 1
    else if (char === '>' && depth === 0) last = i + 1
  }
  return path.slice(last).trim()
}

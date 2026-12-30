export function displayPickedSelector(value: string): string {
  const scopedTextPrefix = 'text-exact:rpa-context:'
  const fingerprintPrefix = 'rpa-fingerprint:'
  const encoded = value.startsWith(scopedTextPrefix)
    ? value.slice(scopedTextPrefix.length)
    : value.startsWith(fingerprintPrefix)
      ? value.slice(fingerprintPrefix.length)
      : undefined
  if (encoded === undefined) return value
  try {
    const fingerprint = JSON.parse(decodeURIComponent(encoded)) as { css?: unknown; tag?: unknown; text?: unknown; parentPath?: unknown; textIndex?: unknown; semanticScope?: unknown; accessibleName?: unknown }
    if (typeof fingerprint.semanticScope === 'string' && fingerprint.semanticScope !== '') {
      const name = [fingerprint.accessibleName, fingerprint.text, fingerprint.tag].find(item => typeof item === 'string' && item !== '') ?? '已拾取元素'
      return `${name} · 范围:${fingerprint.semanticScope}`
    }
    if (value.startsWith(scopedTextPrefix) && typeof fingerprint.text === 'string') {
      const index = typeof fingerprint.textIndex === 'number' && fingerprint.textIndex > 0 ? ` · 第${fingerprint.textIndex + 1}个同名` : ''
      const parent = typeof fingerprint.parentPath === 'string' && fingerprint.parentPath !== '' ? ` · 父级:${fingerprint.parentPath}` : ''
      return `text-exact:${fingerprint.text}${index}${parent}`
    }
    return typeof fingerprint.css === 'string' ? fingerprint.css : value
  } catch {
    return value
  }
}

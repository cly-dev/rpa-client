import type { Locator } from 'playwright'

/** Use the browser's editing command so editor integrations receive input events and undo history. */
export async function typeRichContent(target: Locator, html: string, append: boolean): Promise<boolean> {
  return target.evaluate((element, value) => {
    if (!(element instanceof HTMLElement) || !element.isContentEditable) return false
    const doc = new DOMParser().parseFromString(value.html, 'text/html')
    const allowed = new Set(['P', 'DIV', 'BR', 'SPAN', 'STRONG', 'B', 'EM', 'I', 'U', 'S', 'H1', 'H2', 'H3', 'H4', 'UL', 'OL', 'LI', 'BLOCKQUOTE', 'PRE', 'CODE', 'HR', 'TABLE', 'THEAD', 'TBODY', 'TR', 'TH', 'TD', 'A'])
    for (const node of Array.from(doc.body.querySelectorAll('*'))) {
      if (!allowed.has(node.tagName)) { node.remove(); continue }
      for (const attr of Array.from(node.attributes)) {
        if (!['href', 'style', 'colspan', 'rowspan'].includes(attr.name)) node.removeAttribute(attr.name)
      }
      if (node.hasAttribute('href') && !/^https?:\/\//i.test(node.getAttribute('href') ?? '')) node.removeAttribute('href')
      const style = (node as HTMLElement).style
      const kept = ['color', 'background-color', 'font-weight', 'font-style', 'text-decoration', 'text-align', 'font-size', 'line-height']
        .map(name => [name, style.getPropertyValue(name)] as const)
        .filter(([, value]) => value && !/url\s*\(|expression|var\s*\(/i.test(value))
      node.removeAttribute('style')
      for (const [name, value] of kept) style.setProperty(name, value)
    }
    element.focus()
    const range = document.createRange()
    range.selectNodeContents(element)
    if (value.append) range.collapse(false)
    const selection = window.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)
    if (!document.execCommand('insertHTML', false, doc.body.innerHTML)) throw new Error('当前网页富文本框不支持插入 HTML，请改用纯文本或检查输入选择器')
    return true
  }, { html, append })
}

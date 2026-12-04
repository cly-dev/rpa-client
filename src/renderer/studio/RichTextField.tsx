import { lazy, Suspense, useState, type ReactNode, type RefObject, type ReactEventHandler } from 'react'
import { createPortal } from 'react-dom'
const RichEditor = lazy(() => import('./ApprovalContentEditor.tsx').then(module => ({ default: module.RichEditor })))

/** Keep the normal text field; HTML is saved only after explicitly applying rich edits. */
export function RichTextField({ value, onChange, label, placeholder, rows = 4, textareaRef, onSelect, onRichApply }: {
  value: string
  onChange: (value: string) => void
  onRichApply?: (value: string) => void
  label: string
  placeholder?: string
  textareaRef?: RefObject<HTMLTextAreaElement>
  onSelect?: ReactEventHandler<HTMLTextAreaElement>
  rows?: number
}): ReactNode {
  const [draft, setDraft] = useState<{ initial: string; value: string; modified?: boolean }>()
  return <div className="rich-text-field">
    <textarea ref={textareaRef} onSelect={onSelect} aria-label={label} rows={rows} value={value} placeholder={placeholder} onChange={event => onChange(event.target.value)} />
    <button type="button" className="rich-text-field-open" onClick={() => setDraft({ initial: value, value })}>富文本编辑</button>
    {draft ? createPortal(<div className="rich-text-field-overlay" onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); setDraft(undefined) } }}>
      <section className="rich-text-field-dialog" role="dialog" aria-modal="true" aria-label={`富文本编辑：${label}`}>
        <header><div><h2>{label}</h2><p>支持格式编辑与变量引用；应用后保存为 HTML。</p></div><button type="button" autoFocus aria-label="关闭富文本编辑" onClick={() => setDraft(undefined)}>×</button></header>
        <Suspense fallback={<p>正在打开编辑器…</p>}><RichEditor initial={draft.initial} disabled={false} label={label} onChange={html => setDraft(current => current ? { ...current, value: html, modified: true } : current)} /></Suspense>
        <footer><span>变量占位符如 {'{{orderId}}'} 会保留。</span><button type="button" onClick={() => setDraft(undefined)}>取消</button><button type="button" className="workbench-primary" onClick={() => { (draft.modified && onRichApply ? onRichApply : onChange)(draft.value); setDraft(undefined) }}>应用内容</button></footer>
      </section>
    </div>, document.body) : null}
  </div>
}

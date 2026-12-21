import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { timeoutScreenshotInLog } from '../../shared/timeout-screenshot.ts'

function ScreenshotPreview({ name, onClose }: { name: string; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [image, setImage] = useState('')
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    const modal = dialog.current!
    modal.showModal()
    let active = true
    async function load() {
      try {
        if (!window.studio) throw new Error()
        const url = await window.studio.previewTimeoutScreenshot(name)
        if (active) setImage(url)
      } catch { if (active) setFailed(true) }
    }
    void load()
    return () => { active = false; modal.close() }
  }, [name])

  return createPortal(<dialog ref={dialog} className="timeout-screenshot-dialog" aria-label="超时页面截图"
    onCancel={onClose} onClick={e => { if (e.target === dialog.current) onClose() }}>
    <section><header><strong>超时页面截图</strong><button type="button" onClick={onClose}>关闭</button></header>
      {failed ? <p role="status">本机无法读取截图。请在执行流程的电脑上查看，并确认截图文件仍然存在。</p>
        : image ? <img src={image} alt="页面操作超时时的浏览器画面" onError={() => setFailed(true)} />
        : <p role="status">正在读取截图…</p>}
    </section>
  </dialog>, document.body)
}

export function ExecutionLogMessage({ message }: { message: string }) {
  const [preview, setPreview] = useState(false)
  const screenshot = timeoutScreenshotInLog(message)
  if (!screenshot) return <>{message}</>
  return <>{screenshot.text} <button type="button" className="timeout-screenshot-link" onClick={() => setPreview(true)}>预览截图</button>
    {preview && <ScreenshotPreview name={screenshot.name} onClose={() => setPreview(false)} />}
  </>
}

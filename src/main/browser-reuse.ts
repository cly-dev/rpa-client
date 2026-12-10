import { usablePageUrl } from '@runner/page-requirement.ts'

export function shouldReuseBrowser(options: {
  required: boolean; requested: boolean; headless: boolean; entryHasUrl: boolean; sessionAvailable: boolean; currentUrl?: string
}): boolean {
  const available = !options.headless && options.sessionAvailable && usablePageUrl(options.currentUrl)
  if (options.required && !available) throw new Error('没有可复用的工作室浏览器窗口。请先运行页面步骤或拾取元素打开目标页面，再选择“从当前节点执行到结束”。')
  return available && (options.required || options.requested && !options.entryHasUrl)
}

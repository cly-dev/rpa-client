import type { Locator, Page } from 'playwright'

export const CURRENT_RETURN_FORM_SELECTOR = '[id^="returnItemForm_RT"]'

/** Accept both new dynamic selectors and SVG selectors saved with an old order ID. */
export function currentReturnSvgTarget(selector: string): string | undefined {
  const value = selector.trim()
  const dynamic = value.indexOf(CURRENT_RETURN_FORM_SELECTOR)
  const fixed = /#returnItemForm_RT\d+\b/.exec(value)
  const offset = dynamic >= 0 ? dynamic + CURRENT_RETURN_FORM_SELECTOR.length : fixed ? fixed.index + fixed[0].length : -1
  if (offset < 0) return undefined
  const target = value.slice(offset).trim()
  // Compatibility applies only to the refresh selectors the picker emitted,
  // not to every hand-written SVG query with an explicitly specified form ID.
  if (dynamic < 0 && !/DetailForm__iconSync--|arco-icon-sync/.test(target)) return undefined
  return /(?:^|[\s>+~])svg(?=[.#[:\s>+~]|$)/i.test(target) ? target : undefined
}

/** Choose a current form independently of whether its target SVG is present. */
async function currentForm(page: Page): Promise<Locator | undefined> {
  const candidates = await page.locator(CURRENT_RETURN_FORM_SELECTOR).evaluateAll(elements => {
    const available = (element: Element, allowAriaHidden = false): boolean => {
      if (element.closest('[hidden],[inert],[data-state="inactive"],[data-active="false"]')) return false
      if (!allowAriaHidden && element.closest('[aria-hidden="true"]')) return false
      for (let current: Element | null = element; current; current = current.parentElement) {
        const style = getComputedStyle(current)
        if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse' || Number(style.opacity || '1') <= 0.01) return false
      }
      const rect = element.getBoundingClientRect()
      return rect.width > 0 && rect.height > 0
    }
    const exposed = (element: Element): boolean => {
      const rect = element.getBoundingClientRect()
      const left = Math.max(0, rect.left), right = Math.min(innerWidth, rect.right)
      const top = Math.max(0, rect.top), bottom = Math.min(innerHeight, rect.bottom)
      if (right <= left || bottom <= top) return false
      const points = [[(left + right) / 2, (top + bottom) / 2], [left + 1, top + 1], [right - 1, top + 1], [left + 1, bottom - 1], [right - 1, bottom - 1]]
      return points.some(([x, y]) => {
        const hit = document.elementFromPoint(x!, y!)
        return hit !== null && (hit === element || element.contains(hit))
      })
    }
    let forms = elements.map((element, index) => ({ element, index })).filter(item => available(item.element))
    // A newly opened modal may not have rendered its form yet. Do not fall
    // back to a still-visible background order while waiting for that render.
    const modalRoots = Array.from(document.querySelectorAll('[aria-modal="true"],[role="dialog"],.arco-drawer-wrapper,.arco-modal-wrapper,.ant-modal-wrap,.ant-drawer-content-wrapper')).filter(root => available(root, true)).filter(exposed)
    const frontModals = modalRoots.filter(root => !modalRoots.some(other => other !== root && root.contains(other)))
    if (frontModals.length) forms = forms.filter(item => frontModals.some(root => root.contains(item.element)))
    const active = forms.filter(item => item.element.closest('[data-state="active"],[data-active="true"],[aria-selected="true"]') !== null)
    if (active.length) forms = active
    const selectedPanels = Array.from(document.querySelectorAll('[aria-selected="true"][aria-controls]')).flatMap(tab => (tab.getAttribute('aria-controls') ?? '').split(/\s+/).map(id => document.getElementById(id)).filter((panel): panel is HTMLElement => panel !== null))
    const inSelectedPanel = forms.filter(item => selectedPanels.some(panel => panel.contains(item.element)))
    if (inSelectedPanel.length) forms = inSelectedPanel
    const focused = forms.filter(item => document.activeElement !== null && item.element.contains(document.activeElement))
    if (focused.length) forms = focused
    if (forms.length > 1) {
      const onTop = forms.filter(item => exposed(item.element))
      if (onTop.length) forms = onTop
    }
    return forms.map(item => item.element.id)
  })
  if (candidates.length > 1) throw new Error(`当前退货单定位存在歧义：有 ${candidates.length} 个可操作的退货单表单，无法确定当前单据；请先激活目标退货单，不会自动选择其他表单`)
  // Use the live form ID only for this operation. A DOM insertion must not
  // change an ordinal locator into a different order between checking/clicking.
  return candidates.length === 1 ? page.locator(`${CURRENT_RETURN_FORM_SELECTOR}[id=${JSON.stringify(candidates[0])}]`) : undefined
}

function inside(form: Locator, target: string): Locator {
  if (target === '') return form
  return form.locator(target.startsWith('>') ? `:scope ${target}` : target)
}

export async function resolveCurrentReturnSvg(page: Page, target: string, timeoutMs: number, requireVisible = true): Promise<Locator> {
  return resolveCurrentReturnElement(page, form => inside(form, target), timeoutMs, requireVisible, '刷新图标')
}

export async function resolveCurrentReturnElement(page: Page, locate: (form: Locator) => Locator, timeoutMs: number, requireVisible = true, label = '元素'): Promise<Locator> {
  const timeout = Math.max(1, timeoutMs), deadline = Date.now() + timeout
  do {
    const form = await currentForm(page)
    if (form) {
      const matches = requireVisible ? locate(form).visible() : locate(form)
      const count = await matches.count()
      if (count > 1) throw new Error(`当前退货单内${label}定位存在歧义：对应字段匹配到 ${count} 个元素；不会扩大到其他表单，请重新拾取具体目标`)
      if (count === 1) return matches
    }
    if (Date.now() >= deadline) break
    await page.waitForTimeout(Math.min(100, Math.max(1, deadline - Date.now())))
  } while (Date.now() <= deadline)
  throw new Error(`等待当前退货单内的${label}超时（${timeout}ms）；未匹配其他表单，也未绑定固定退货单号`)
}

export async function waitForCurrentReturnSvg(page: Page, target: string, state: 'visible' | 'hidden', timeoutMs: number): Promise<void> {
  return waitForCurrentReturnElement(page, form => inside(form, target), state, timeoutMs, '刷新图标')
}

export async function waitForCurrentReturnElement(page: Page, locate: (form: Locator) => Locator, state: 'visible' | 'hidden', timeoutMs: number, label = '元素'): Promise<void> {
  const timeout = Math.max(1, timeoutMs), deadline = Date.now() + timeout
  do {
    const form = await currentForm(page)
    const count = form ? await locate(form).visible().count() : 0
    if (count > 1) throw new Error(`当前退货单内${label}定位存在歧义：对应字段匹配到 ${count} 个可见元素；不会匹配其他表单`)
    if ((state === 'visible' && count === 1) || (state === 'hidden' && count === 0)) return
    if (Date.now() >= deadline) break
    await page.waitForTimeout(Math.min(100, Math.max(1, deadline - Date.now())))
  } while (Date.now() <= deadline)
  throw new Error(`等待当前退货单内${label}${state === 'visible' ? '出现' : '消失'}超时（${timeout}ms）；未匹配其他表单`)
}

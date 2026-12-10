import { expect, it } from 'vitest'
import { CURRENT_RETURN_FORM_SELECTOR, currentReturnSvgTarget } from './current-return-form.ts'

it('recognizes dynamic return SVG selectors without an order number', () => {
  expect(currentReturnSvgTarget(`${CURRENT_RETURN_FORM_SELECTOR} div[data-field="tracking-number"] svg[class*="DetailForm__iconSync--"]`)).toBe('div[data-field="tracking-number"] svg[class*="DetailForm__iconSync--"]')
})
it('recognizes old picker refresh selectors while leaving explicit unrelated SVG queries intact', () => {
  expect(currentReturnSvgTarget('#returnItemForm_RT10000397917 div[class*="DetailForm__formWrapper--"] svg[class*="DetailForm__iconSync--"]')).toBe('div[class*="DetailForm__formWrapper--"] svg[class*="DetailForm__iconSync--"]')
  expect(currentReturnSvgTarget('#returnItemForm_RT10000397917 svg[data-clicked="yes"]')).toBeUndefined()
  expect(currentReturnSvgTarget('#otherForm svg.arco-icon-sync')).toBeUndefined()
  expect(currentReturnSvgTarget('#returnItemForm_RT10000397917 button')).toBeUndefined()
})

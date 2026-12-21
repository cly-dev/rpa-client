import { describe, expect, it } from 'vitest'
import { redactLogUrl } from './log-url.ts'

describe('redactLogUrl', () => {
  it('keeps the image path and hides signed query credentials', () => {
    expect(redactLogUrl('https://media.cdn.a-premium.com/item/image.jpg')).toBe('https://media.cdn.a-premium.com/item/image.jpg')
    expect(redactLogUrl('https://cdn.example.com/product.jpg?token=private-query&size=large')).toBe('https://cdn.example.com/product.jpg?token=******&size=large')
    expect(redactLogUrl('https://user:secret@cdn.example.com/product.jpg')).toBe('https://******:******@cdn.example.com/product.jpg')
  })
})

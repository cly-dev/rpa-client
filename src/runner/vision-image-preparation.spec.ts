import { describe, expect, it, vi } from 'vitest'
import { fitVisionSize, imagePatchCount, isVisionImageLimitError, prepareVisionImages, type VisionBitmap } from './vision-image-preparation.ts'

function png(width: number, height: number): Buffer {
  const bytes = Buffer.alloc(32)
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(bytes)
  bytes.writeUInt32BE(width, 16); bytes.writeUInt32BE(height, 20)
  return bytes
}
function bitmap(width: number, height: number): VisionBitmap {
  return { isEmpty: () => false, getSize: () => ({ width, height }), resize: size => bitmap(size.width, size.height), toPNG: () => png(width, height), toJPEG: () => Buffer.from(`jpeg-${width}-${height}`) }
}
const decode = (bytes: Buffer): VisionBitmap => bitmap(bytes.readUInt32BE(16), bytes.readUInt32BE(20))
const image = (width: number, height: number) => ({ dataUrl: `data:image/png;base64,${png(width, height).toString('base64')}`, label: '待识别图片 1', role: 'input' as const })

describe('vision image preprocessing', () => {
  it('keeps common photos unchanged and bounds square, panoramic and very thin images by patches', () => {
    expect(fitVisionSize(4032, 3024)).toEqual({ width: 4032, height: 3024 })
    for (const [width, height] of [[9000, 9160], [1000, 80000], [80000, 1000], [1, 9999999], [9999999, 1], [320, 320], [5001, 5001]]) {
      const size = fitVisionSize(width!, height!)
      expect(imagePatchCount(size.width, size.height)).toBeLessThanOrEqual(24000)
      expect(Math.max(size.width, size.height)).toBeLessThanOrEqual(8192)
      expect(size.width).toBeLessThanOrEqual(width!)
      expect(size.height).toBeLessThanOrEqual(height!)
    }
    expect(() => fitVisionSize(0, 100)).toThrow('无效')
  })

  it('resizes oversized inputs and references without dropping images, swapping indices or changing source values', async () => {
    const input = image(9000, 9000)
    const reference = { ...image(400, 400), role: 'reference' as const, label: '参考图 1' }
    const result = await prepareVisionImages([reference, input], { decode })
    expect(result.images.map(item => [item.label, item.role])).toEqual([['参考图 1', 'reference'], ['待识别图片 1', 'input']])
    expect(result.images[0]!.dataUrl).toBe(reference.dataUrl)
    expect(result.images[1]!.dataUrl).not.toBe(input.dataUrl)
    const bytes = Buffer.from(result.images[1]!.dataUrl.split(',')[1]!, 'base64')
    expect(imagePatchCount(bytes.readUInt32BE(16), bytes.readUInt32BE(20))).toBeLessThanOrEqual(24000)
    expect(result.logs[0]).toContain('9000×9000')
    expect(input.dataUrl).toBe(image(9000, 9000).dataUrl)
    const retry = await prepareVisionImages(result.images, { decode, patchBudget: 6000, maxEdge: 4096, forceScale: 0.5 })
    expect(retry.images[1]!.dataUrl).not.toBe(result.images[1]!.dataUrl)
    expect(retry.logs).toHaveLength(2)
  })

  it('fetches signed image URLs locally with a bounded body and does not put URLs in diagnostics', async () => {
    const fetcher = vi.fn(async () => new Response(new Uint8Array(png(9000, 9000)), { headers: { 'content-type': 'image/png' } }))
    const result = await prepareVisionImages([{ ...image(1, 1), dataUrl: 'https://example.com/photo?token=secret' }], { decode, fetch: fetcher as typeof fetch })
    expect(fetcher).toHaveBeenCalledOnce()
    expect(result.images[0]!.dataUrl).toMatch(/^data:image\/png;base64,/)
    expect(JSON.stringify(result.logs)).not.toContain('secret')
    const huge = vi.fn(async () => new Response('', { headers: { 'content-length': String(26 * 1024 * 1024) } }))
    await expect(prepareVisionImages([{ ...image(1, 1), dataUrl: 'https://example.com/photo?token=secret' }], { decode, fetch: huge as typeof fetch })).rejects.toThrow('25 MB')
    const denied = vi.fn(async () => new Response('', { status: 403 }))
    await expect(prepareVisionImages([{ ...image(1, 1), dataUrl: 'https://example.com/photo?token=secret' }], { decode, fetch: denied as typeof fetch })).rejects.toThrow('HTTP 403')
  })

  it('rejects undecodable images and excessive declared pixel counts before decoding', async () => {
    const decoder = vi.fn(decode)
    await expect(prepareVisionImages([image(50000, 50000)], { decode: decoder })).rejects.toThrow('1 亿像素')
    expect(decoder).not.toHaveBeenCalled()
    await expect(prepareVisionImages([image(10, 10)], { decode: () => ({ ...bitmap(10, 10), isEmpty: () => true }) })).rejects.toThrow('无法解码')
    await expect(prepareVisionImages([{ ...image(10, 10), dataUrl: 'file:///etc/passwd' }], { decode })).rejects.toThrow('HTTP(S)')
  })

  it('recognizes size errors separately from unsupported schemas or invalid JSON', () => {
    expect(isVisionImageLimitError(new Error('400 The image you provided requires 80556 patches after processing, exceeding the limit of 30000. Please resize the image and try again.'))).toBe(true)
    expect(isVisionImageLimitError({ status: 413 })).toBe(true)
    expect(isVisionImageLimitError(new Error('json_object not supported'))).toBe(false)
    expect(isVisionImageLimitError(new Error('invalid JSON'))).toBe(false)
  })
})

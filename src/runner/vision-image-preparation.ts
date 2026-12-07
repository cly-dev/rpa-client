import { BrowserWindow, nativeImage } from 'electron'
import type { VisionImageInput } from './browser-run.ts'

export const VISION_PATCH_BUDGET = 24_000
const MAX_SOURCE_BYTES = 25 * 1024 * 1024
const MAX_INPUT_PIXELS = 100_000_000
const MAX_TOTAL_BYTES = 24 * 1024 * 1024
const PATCH_SIZE = 32

function detectImageMime(bytes: Buffer): 'png' | 'jpeg' | 'gif' | 'webp' | undefined {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'png'
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpeg'
  if (bytes.length >= 6 && bytes.toString('ascii', 0, 4) === 'GIF8') return 'gif'
  if (bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'webp'
  return undefined
}

export interface VisionBitmap {
  isEmpty(): boolean
  getSize(): { width: number; height: number }
  resize(options: { width: number; height: number; quality: 'best' }): VisionBitmap
  toPNG(): Buffer
  toJPEG(quality: number): Buffer
}
export interface VisionPreparationOptions {
  readonly patchBudget?: number
  readonly maxEdge?: number
  readonly forceScale?: number
  readonly decode?: (buffer: Buffer) => VisionBitmap
  readonly fetch?: typeof globalThis.fetch
}

export function imagePatchCount(width: number, height: number): number {
  return Math.ceil(width / PATCH_SIZE) * Math.ceil(height / PATCH_SIZE)
}

/** Preserve aspect ratio; rounding a thin image up to one patch must still fit the budget. */
export function fitVisionSize(width: number, height: number, budget = VISION_PATCH_BUDGET, maxEdge = 8192, forceScale = 1): { width: number; height: number } {
  if (![width, height, budget, maxEdge, forceScale].every(value => Number.isFinite(value) && value > 0) || budget < 1) throw new Error('图片尺寸或处理预算无效')
  let scale = Math.min(1, forceScale, maxEdge / Math.max(width, height), Math.sqrt(budget / imagePatchCount(width, height)))
  let next = { width: Math.max(1, Math.floor(width * scale)), height: Math.max(1, Math.floor(height * scale)) }
  while (imagePatchCount(next.width, next.height) > budget) {
    scale *= 0.98
    next = { width: Math.max(1, Math.floor(width * scale)), height: Math.max(1, Math.floor(height * scale)) }
  }
  return next
}

/** Reject decompression bombs before invoking the native decoder. */
function headerSize(bytes: Buffer): { width: number; height: number } | undefined {
  if (bytes.length >= 24 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) }
  if (bytes.length >= 10 && bytes.toString('ascii', 0, 4) === 'GIF8') return { width: bytes.readUInt16LE(6), height: bytes.readUInt16LE(8) }
  if (bytes.length >= 30 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') {
    const chunk = bytes.toString('ascii', 12, 16)
    if (chunk === 'VP8X') return { width: 1 + bytes.readUIntLE(24, 3), height: 1 + bytes.readUIntLE(27, 3) }
    if (chunk === 'VP8 ' && bytes[23] === 0x9d && bytes[24] === 1 && bytes[25] === 0x2a) return { width: bytes.readUInt16LE(26) & 0x3fff, height: bytes.readUInt16LE(28) & 0x3fff }
    if (chunk === 'VP8L' && bytes[20] === 0x2f) return { width: 1 + (bytes.readUInt32LE(21) & 0x3fff), height: 1 + ((bytes.readUInt32LE(21) >>> 14) & 0x3fff) }
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    let offset = 2
    while (offset + 4 < bytes.length) {
      if (bytes[offset++] !== 0xff) break
      while (bytes[offset] === 0xff) offset++
      const marker = bytes[offset++]!
      if (marker === 0xd9 || marker === 0xda) break
      if (marker === 0x01 || marker >= 0xd0 && marker <= 0xd7) continue
      if (offset + 2 > bytes.length) break
      const length = bytes.readUInt16BE(offset)
      if (length < 2 || offset + length > bytes.length) break
      if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker) && length >= 7) return { width: bytes.readUInt16BE(offset + 5), height: bytes.readUInt16BE(offset + 3) }
      offset += length
    }
  }
  return undefined
}

function checkPixels(size: { width: number; height: number }): void {
  if (size.width <= 0 || size.height <= 0 || size.width * size.height > MAX_INPUT_PIXELS) throw new Error('原图像素过大或尺寸无效，请先裁剪关键区域（最多 1 亿像素）')
}

async function imageBytes(source: string, fetcher: typeof globalThis.fetch, timeoutMs: number): Promise<{ bytes: Buffer; mime: string }> {
  const data = /^data:image\/(png|jpeg|jpg|webp|gif);base64,([a-z0-9+/=\s_-]+)$/i.exec(source)
  if (data) {
    if (data[2]!.length > MAX_SOURCE_BYTES * 4 / 3 + 16) throw new Error('原始图片超过 25 MB，请先减小图片')
    const bytes = Buffer.from(data[2]!, 'base64')
    if (!bytes.length || bytes.length > MAX_SOURCE_BYTES) throw new Error('原始图片为空或超过 25 MB')
    const mime = detectImageMime(bytes)
    if (mime === undefined) throw new Error('Base64 内容没有有效的 PNG、JPEG、WebP 或 GIF 文件签名')
    return { bytes, mime }
  }
  if (!/^https?:\/\//i.test(source)) throw new Error('图片来源必须为 HTTP(S) 地址或 Base64 图片')
  let response: Response
  try { response = await fetcher(source, { signal: AbortSignal.timeout(Math.max(1, timeoutMs)) }) }
  catch { throw new Error('无法获取原图，请检查图片地址有效期、网络或访问权限') }
  if (!response.ok) { await response.body?.cancel().catch(() => undefined); throw new Error(`获取原图失败（HTTP ${response.status}），请检查图片地址有效期或访问权限`) }
  if (Number(response.headers.get('content-length') ?? 0) > MAX_SOURCE_BYTES) { await response.body?.cancel().catch(() => undefined); throw new Error('原始图片超过 25 MB，请先减小图片') }
  const reader = response.body?.getReader()
  if (!reader) throw new Error('原始图片内容为空')
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    while (true) {
      const chunk = await reader.read()
      if (chunk.done) break
      size += chunk.value.length
      if (size > MAX_SOURCE_BYTES) throw new Error('原始图片超过 25 MB，请先减小图片')
      chunks.push(chunk.value)
    }
  } finally { await reader.cancel().catch(() => undefined); reader.releaseLock() }
  const bytes = Buffer.concat(chunks)
  const mime = detectImageMime(bytes)
  if (mime === undefined) {
    const contentType = response.headers.get('content-type')?.split(';')[0]?.trim() || '未提供'
    const preview = bytes.subarray(0, 24).toString('ascii').replace(/[^\x20-\x7e]/g, '.')
    throw new Error(`图片地址返回的内容不是 PNG、JPEG、WebP 或 GIF（Content-Type: ${contentType}；${bytes.length} 字节；文件头: ${preview || '空'}）`)
  }
  return { bytes, mime }
}

async function transcodeWebpWithChromium(bytes: Buffer, target?: { width: number; height: number }): Promise<{ bytes: Buffer; original: { width: number; height: number } }> {
  const window = new BrowserWindow({
    show: false,
    width: 1,
    height: 1,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
  })
  try {
    await window.loadURL('data:text/html;charset=utf-8,<html><body></body></html>')
    const dataUrl = `data:image/webp;base64,${bytes.toString('base64')}`
    const result = await window.webContents.executeJavaScript(`(async () => {
      const response = await fetch(${JSON.stringify(dataUrl)});
      const bitmap = await createImageBitmap(await response.blob());
      const width = ${target === undefined ? 'bitmap.width' : String(target.width)};
      const height = ${target === undefined ? 'bitmap.height' : String(target.height)};
      const canvas = document.createElement('canvas');
      canvas.width = width; canvas.height = height;
      const context = canvas.getContext('2d');
      if (!context) throw new Error('无法创建图片转换画布');
      context.imageSmoothingEnabled = true; context.imageSmoothingQuality = 'high';
      context.drawImage(bitmap, 0, 0, width, height);
      return { dataUrl: canvas.toDataURL('image/png'), width: bitmap.width, height: bitmap.height };
    })()`, true) as { dataUrl?: unknown; width?: unknown; height?: unknown }
    if (typeof result.dataUrl !== 'string' || !result.dataUrl.startsWith('data:image/png;base64,')) throw new Error('Chromium 没有生成有效的 PNG 图片')
    const encoded = result.dataUrl.slice('data:image/png;base64,'.length)
    const output = Buffer.from(encoded, 'base64')
    const width = Number(result.width), height = Number(result.height)
    if (!output.length || !Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) throw new Error('Chromium 图片转换结果无效')
    return { bytes: output, original: { width, height } }
  } finally {
    if (!window.isDestroyed()) window.destroy()
  }
}

export async function prepareVisionImages(images: readonly VisionImageInput[], options: VisionPreparationOptions = {}): Promise<{ images: VisionImageInput[]; logs: string[] }> {
  const prepared: VisionImageInput[] = [], logs: string[] = []
  const decode = options.decode ?? (bytes => nativeImage.createFromBuffer(bytes))
  const byteBudget = Math.min(8 * 1024 * 1024, Math.floor(MAX_TOTAL_BYTES / Math.max(1, images.length)))
  const deadline = Date.now() + 30_000
  // Decode sequentially to avoid holding several very large native bitmaps at the same time.
  for (const image of images) {
    try {
      if (Date.now() >= deadline) throw new Error('图片预处理超时，请减少图片数量或检查网络')
      let { bytes, mime } = await imageBytes(image.dataUrl, options.fetch ?? globalThis.fetch, Math.min(15_000, deadline - Date.now()))
      const header = headerSize(bytes)
      if (header) checkPixels(header)
      let bitmap = decode(bytes)
      let original = bitmap.isEmpty() ? undefined : bitmap.getSize()
      let convertedWebp = false
      if (bitmap.isEmpty() && mime === 'webp') {
        if (original === undefined && header === undefined) {
          const converted = await transcodeWebpWithChromium(bytes)
          original = converted.original
          bytes = converted.bytes
          mime = 'png'
          bitmap = decode(bytes)
          convertedWebp = true
        } else {
          const dimensions = original ?? header!
          checkPixels(dimensions)
          const targetSize = fitVisionSize(dimensions.width, dimensions.height, options.patchBudget, options.maxEdge, options.forceScale)
          const converted = await transcodeWebpWithChromium(bytes, targetSize)
          original = converted.original
          bytes = converted.bytes
          mime = 'png'
          bitmap = decode(bytes)
          convertedWebp = true
          if (targetSize.width !== original.width || targetSize.height !== original.height) logs.push(`${image.label}：WEBP ${original.width}×${original.height} → PNG ${targetSize.width}×${targetSize.height}`)
        }
      }
      if (bitmap.isEmpty() || original === undefined) throw new Error(`检测到 ${mime.toUpperCase()} 文件头，但图片解码失败（${bytes.length} 字节）；文件可能损坏或内容不完整`)
      checkPixels(original)
      let size = fitVisionSize(original.width, original.height, options.patchBudget, options.maxEdge, options.forceScale)
      const resized = size.width !== original.width || size.height !== original.height
      let output = bytes, outputMime = mime
      if (resized || bytes.length > byteBudget) {
        if (resized) bitmap = bitmap.resize({ ...size, quality: 'best' })
        outputMime = mime === 'jpeg' ? 'jpeg' : 'png'
        const encode = (): Buffer => outputMime === 'jpeg' ? bitmap.toJPEG(92) : bitmap.toPNG()
        output = encode()
        for (let tries = 0; output.length > byteBudget && tries < 12; tries++) {
          size = { width: Math.max(1, Math.floor(size.width * 0.8)), height: Math.max(1, Math.floor(size.height * 0.8)) }
          bitmap = bitmap.resize({ ...size, quality: 'best' })
          output = encode()
        }
      }
      if (!output.length || output.length > byteBudget) throw new Error('图片处理后仍超过大小限制，请裁剪关键区域')
      prepared.push({ ...image, dataUrl: image.dataUrl.startsWith('data:') && output === bytes && !convertedWebp ? image.dataUrl : `data:image/${outputMime};base64,${output.toString('base64')}` })
      if ((resized || output !== bytes) && !convertedWebp) logs.push(`${image.label}：${original.width}×${original.height} → ${size.width}×${size.height}；估算 ${imagePatchCount(size.width, size.height)} 个图片块`)
      if (size.width / original.width < 0.3 && Math.min(size.width, size.height) < 300) logs.push(`${image.label}为超长图，缩放可能影响小字识别，建议裁剪关键区域后再识别`)
    } catch (error) {
      throw new Error(`${image.label}预处理失败：${error instanceof Error ? error.message : '图片处理失败'}`)
    }
  }
  return { images: prepared, logs }
}

export function isVisionImageLimitError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  const status = error && typeof error === 'object' && 'status' in error ? error.status : undefined
  return status === 413 || /request entity too large|entity too large|payload too large|request body too large|content length too large|requires\s+[\d,]+\s+patches|exceed(?:s|ed|ing)[^\n]*(?:patch|pixel)|image[^\n]*(?:too large|dimensions?[^\n]*limit|resolution[^\n]*limit)/i.test(message)
}

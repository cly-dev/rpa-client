import type { ExtractConfig } from './types.ts'

export type AiElementExtractMode = 'ai-dom' | 'ai-screenshot'

export function isAiElementExtractMode(mode: unknown): mode is AiElementExtractMode {
  return mode === 'ai-dom' || mode === 'ai-screenshot'
}

export function aiElementExtractFieldsError(fields: readonly string[]): string | undefined {
  const names = fields.map(field => field.trim())
  if (names.length === 0 || names.some(name => name === '')) return 'AI 元素提取至少需要一个非空输出字段'
  if (new Set(names).size !== names.length) return 'AI 元素提取的输出字段不能重名'
  if (names.some(name => ['__proto__', 'constructor', 'prototype'].includes(name))) return 'AI 元素提取的输出字段使用了保留名称'
}

export function extractOutputType(mode: ExtractConfig['mode']): 'array' | 'object' | 'string' {
  return mode === 'list' ? 'array' : isAiElementExtractMode(mode) ? 'object' : 'string'
}

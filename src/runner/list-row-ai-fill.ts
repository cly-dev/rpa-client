import type { JsonValue } from '@graph/types.ts'

export interface AiFillRow {
  readonly row: number
  readonly pageRow: number
  readonly matchValues: readonly string[]
  readonly text?: string
  readonly currentValue?: string
}

export interface AiFillInput {
  readonly prompt: string
  readonly item: JsonValue
  readonly matchFields: readonly string[]
  readonly rows: readonly AiFillRow[]
}

export function orderedAiFillValues(output: unknown, count: number): string[] {
  if (!Array.isArray(output) || output.length !== count) throw new Error(`AI 填值需要为 ${count} 个匹配行各返回一个值`)
  const values = new Map<number, string>()
  for (const entry of output) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) throw new Error('AI 填值的每项结果必须包含行号和值')
    const { row, value } = entry as Record<string, unknown>
    if (typeof row !== 'number' || !Number.isInteger(row) || row < 1 || row > count || values.has(row)) {
      throw new Error('AI 填值返回了重复、缺失或超出匹配范围的行号')
    }
    if (typeof value !== 'string' && !(typeof value === 'number' && Number.isFinite(value)) && typeof value !== 'boolean') {
      throw new Error(`第 ${row} 行的 AI 填值必须是文本、数字或布尔值；清空请返回空字符串`)
    }
    values.set(row, String(value))
  }
  return Array.from({ length: count }, (_, index) => values.get(index + 1)!)
}

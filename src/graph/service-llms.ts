import type { WorkflowGraph, WorkflowLlmConfig } from './types.ts'

export const RPA_SERVICE_URL = import.meta.env.VITE_RPA_SERVICE_URL.replace(/\/+$/, '')

interface ApiEnvelope<T> {
  readonly code: number
  readonly message: string
  readonly data: T
}

export class ServiceAuthExpiredError extends Error {}

const LLM_CONFIG_CACHE_TTL_MS = 30_000
let llmConfigCache: { baseUrl: string; token: string; expiresAt: number; items: WorkflowLlmConfig[] } | undefined
let llmConfigInflight: { baseUrl: string; token: string; promise: Promise<WorkflowLlmConfig[]> } | undefined

export function clearServiceLlmConfigCache(): void {
  llmConfigCache = undefined
  llmConfigInflight = undefined
}

async function requestLlmMetadata<T>(url: string, token: string): Promise<{ response: Response; envelope: ApiEnvelope<T> }> {
  const response = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, cache: 'no-store' })
  let envelope: ApiEnvelope<T>
  try { envelope = await response.json() as ApiEnvelope<T> }
  catch {
    if (response.status === 401) throw new ServiceAuthExpiredError('登录已失效，请重新登录')
    throw new Error(`读取 AI 配置失败（HTTP ${response.status}）`)
  }
  if (response.status === 401 || envelope.code === 40100) throw new ServiceAuthExpiredError(envelope.message || '登录已失效，请重新登录')
  return { response, envelope }
}

/** Main-process metadata requests use the JWT supplied by the verified Studio session. */
export async function loadServiceLlmConfigs(baseUrl: string, token: string, { refresh = false }: { refresh?: boolean } = {}): Promise<WorkflowLlmConfig[]> {
  if (!token) throw new Error('请先登录')
  const normalizedBase = baseUrl.replace(/\/+$/, '')
  if (llmConfigInflight?.baseUrl === normalizedBase && llmConfigInflight.token === token) return llmConfigInflight.promise
  if (!refresh && llmConfigCache?.baseUrl === normalizedBase && llmConfigCache.token === token && llmConfigCache.expiresAt > Date.now()) {
    return llmConfigCache.items
  }
  const pending: Promise<WorkflowLlmConfig[]> = (async () => {
    const items: WorkflowLlmConfig[] = []
    let page = 1
    while (true) {
      const url = `${normalizedBase}/llm-configs?page=${page}&pageSize=100&sort=updatedAt&order=desc`
      const { response, envelope } = await requestLlmMetadata<{ items: WorkflowLlmConfig[]; total: number }>(url, token)
      if (!response.ok || envelope.code !== 0) throw new Error(envelope.message || `读取 AI 配置失败（HTTP ${response.status}）`)
      items.push(...envelope.data.items)
      if (items.length >= envelope.data.total || envelope.data.items.length === 0) return items
      page += 1
    }
  })().then(items => {
    if (llmConfigInflight?.promise === pending) {
      llmConfigCache = { baseUrl: normalizedBase, token, expiresAt: Date.now() + LLM_CONFIG_CACHE_TTL_MS, items }
    }
    return items
  }).finally(() => {
    if (llmConfigInflight?.promise === pending) llmConfigInflight = undefined
  })
  llmConfigInflight = { baseUrl: normalizedBase, token, promise: pending }
  return pending
}

export interface ListRowAiModelLookup {
  readonly serviceHost: string
  readonly notFoundIds: readonly string[]
}

/** Confirm explicitly selected recovery and list-fill models when the catalog omitted them. */
export async function resolveReferencedServiceLlms(baseUrl: string, token: string, configs: readonly WorkflowLlmConfig[], graphs: readonly WorkflowGraph[]): Promise<{ configs: readonly WorkflowLlmConfig[]; lookup?: ListRowAiModelLookup }> {
  const availableIds = new Set(configs.map(config => config.id))
  const missingIds = new Set<string>()
  for (const graph of graphs) {
    const recoveryId = graph.aiRecoveryModelId?.trim()
    if (graph.aiRecovery === true && recoveryId && !availableIds.has(recoveryId)) missingIds.add(recoveryId)
    for (const node of graph.nodes) {
      if (node.config.type !== 'list-row-action') continue
      for (const action of node.config.matchedActions) {
        if (action.type !== 'type' || !action.aiFill?.enabled) continue
        const id = action.aiFill.llmId?.trim()
        if (id && !availableIds.has(id)) missingIds.add(id)
      }
    }
  }
  if (missingIds.size === 0) return { configs }

  const base = baseUrl.replace(/\/+$/, '')
  const detailIds = [...missingIds]
  const resolved = await Promise.all(detailIds.map(async id => {
    const { response, envelope } = await requestLlmMetadata<WorkflowLlmConfig>(`${base}/llm-configs/${encodeURIComponent(id)}`, token)
    if (response.status === 404 && envelope.code === 40411) return undefined
    if (!response.ok || envelope.code !== 0) throw new Error(`读取 AI 配置 ${id} 失败（HTTP ${response.status}）`)
    if (envelope.data?.id !== id) throw new Error(`AI 配置详情返回了错误的模型 ID（请求 ${id}）`)
    return envelope.data
  }))
  const notFoundIds = detailIds.filter((_, index) => resolved[index] === undefined)
  return {
    configs: [...configs, ...resolved.filter(config => config !== undefined)],
    ...(notFoundIds.length > 0 ? { lookup: { serviceHost: new URL(base).host, notFoundIds } } : {}),
  }
}

/** Runtime-only graph: never save these proxy URLs into a workflow draft. */
export function withServiceLlms(graph: WorkflowGraph, configs: readonly WorkflowLlmConfig[], sessionToken: string, baseUrl = RPA_SERVICE_URL): WorkflowGraph {
  if (!sessionToken.trim()) throw new Error('请先登录')
  const llms = configs.map(config => ({
    ...config,
    baseUrl: `${baseUrl.replace(/\/+$/, '')}/llm-configs/${encodeURIComponent(config.id)}`,
    chatPath: '/chat/completions',
    // Only the in-memory execution graph receives the service JWT. Saved AI configs
    // never expose the upstream provider key to the client.
    apiKey: sessionToken,
  }))
  return { ...graph, llms, llm: llms.find(item => item.enabled) }
}

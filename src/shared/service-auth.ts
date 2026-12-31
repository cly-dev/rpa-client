import { RPA_SERVICE_URL } from '../graph/service-llms.ts'

export interface AuthUser { readonly id: string; readonly username: string; readonly name: string }
export interface AuthSession { readonly token: string; readonly tokenType: 'Bearer'; readonly expiresAt: string; readonly user: AuthUser }
export interface RenewableAuthSession extends AuthSession { readonly refreshToken: string; readonly refreshExpiresAt: string }
export type AuthSessionResult =
  | { readonly status: 'authenticated'; readonly session: AuthSession }
  | { readonly status: 'missing' | 'expired' }
  | { readonly status: 'unavailable'; readonly message: string }

export class AuthRequestError extends Error {
  constructor(message: string, readonly status?: number) { super(message) }
  get invalidSession(): boolean { return this.status === 401 }
}

interface ApiEnvelope<T> { readonly code: number; readonly message: string; readonly data: T }

async function authRequest<T>(path: string, init?: RequestInit): Promise<T> {
  let response: Response
  try {
    response = await fetch(`${RPA_SERVICE_URL}/auth${path}`, {
      ...init,
      redirect: 'error',
      signal: AbortSignal.timeout(path === '/login' ? 35_000 : 8000),
      headers: { 'Content-Type': 'application/json', ...init?.headers },
    })
  } catch { throw new AuthRequestError('无法连接 RPA 服务，请确认服务端已启动') }
  let body: ApiEnvelope<T>
  try { body = await response.json() as ApiEnvelope<T> }
  catch { throw new AuthRequestError(`认证服务返回无效响应（HTTP ${response.status}）`, response.status) }
  if (!response.ok || body?.code !== 0) throw new AuthRequestError(body?.message || `认证失败（HTTP ${response.status}）`, response.status === 401 || body?.code === 40100 ? 401 : response.status)
  return body.data
}

export function isAuthSession(value: unknown): value is AuthSession {
  const session = value as Partial<AuthSession> | undefined
  return session?.tokenType === 'Bearer' && /^[^.]+\.[^.]+\.[^.]+$/.test(session.token ?? '')
    && Boolean(session.user?.id) && Number.isFinite(Date.parse(session.expiresAt ?? ''))
}

export function isRenewableSession(value: unknown): value is RenewableAuthSession {
  if (!isAuthSession(value)) return false
  const session = value as Partial<RenewableAuthSession>
  return /^[a-f0-9]{64}$/.test(session.refreshToken ?? '') && Number.isFinite(Date.parse(session.refreshExpiresAt ?? ''))
}

/** Explicit projection keeps refresh credentials in the main process. */
export function accessSession({ token, tokenType, expiresAt, user }: AuthSession): AuthSession {
  return { token, tokenType, expiresAt, user }
}

export async function requestPmsLogin(username: string, password: string, renewable = false): Promise<AuthSession | RenewableAuthSession> {
  const session = await authRequest<unknown>('/login', {
    method: 'POST', body: JSON.stringify({ username, password, ...(renewable ? { renewable: true } : {}) }),
  })
  if (!isAuthSession(session)) throw new AuthRequestError('登录服务返回的 JWT 会话无效，请联系管理员检查服务端版本')
  return isRenewableSession(session) && renewable ? session : accessSession(session)
}

export async function requestAuthRefresh(refreshToken: string, nextRefreshToken: string): Promise<RenewableAuthSession> {
  const session = await authRequest<unknown>('/refresh', { method: 'POST', body: JSON.stringify({ refreshToken, nextRefreshToken }) })
  if (!isRenewableSession(session) || session.refreshToken !== nextRefreshToken) throw new AuthRequestError('认证服务返回的续期会话无效')
  return session
}

export function currentAuthUser(token: string): Promise<AuthUser> {
  return authRequest('/me', { headers: { Authorization: `Bearer ${token}` } })
}

export async function logoutAuthSession(token: string): Promise<void> {
  await authRequest('/logout', { method: 'POST', headers: { Authorization: `Bearer ${token}` } })
}

export async function revokeAuthRefresh(refreshToken: string): Promise<void> {
  await authRequest('/refresh/logout', { method: 'POST', body: JSON.stringify({ refreshToken }) })
}

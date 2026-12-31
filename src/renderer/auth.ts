import { accessSession, AuthRequestError, currentAuthUser, isAuthSession, logoutAuthSession, requestPmsLogin, type AuthSession } from '../shared/service-auth.ts'

export { AuthRequestError, currentAuthUser, logoutAuthSession }
export type { AuthSession, AuthUser } from '../shared/service-auth.ts'

const STORAGE_KEY = 'rpa:pms-auth-session'
export const AUTH_EXPIRED_EVENT = 'rpa:auth-expired'
export const AUTH_RENEWED_EVENT = 'rpa:auth-renewed'
let authRevision = 0
let signedOut = false

function readSavedSession(): AuthSession | undefined {
  if (typeof localStorage === 'undefined') return undefined
  try {
    const session: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? 'null')
    if (isAuthSession(session)) return accessSession(session)
    localStorage.removeItem(STORAGE_KEY)
  } catch { localStorage.removeItem(STORAGE_KEY) }
  return undefined
}

export function storedAuthSession(): AuthSession | undefined {
  const session = readSavedSession()
  return session && Date.parse(session.expiresAt) > Date.now() ? session : undefined
}

export function authSessionRevision(): number { return authRevision }

export function saveAuthSession(session: AuthSession): void {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(accessSession(session)))
}

export function clearAuthSession(): void {
  authRevision += 1
  if (typeof localStorage !== 'undefined') localStorage.removeItem(STORAGE_KEY)
}

export function expireAuthSession(token?: string): void {
  const savedToken = readSavedSession()?.token
  if (token && savedToken && savedToken !== token) return
  clearAuthSession()
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(AUTH_EXPIRED_EVENT))
}

export async function loginWithPms(username: string, password: string): Promise<AuthSession> {
  const studio = typeof window === 'undefined' ? undefined : window.studio
  if (!studio) return requestPmsLogin(username, password)
  const result = await studio.loginService(username, password)
  if (result.status !== 'authenticated') throw new AuthRequestError(result.status === 'unavailable' ? result.message : '登录失败')
  authRevision += 1
  signedOut = false
  return result.session
}

export async function logout(): Promise<void> {
  const studio = typeof window === 'undefined' ? undefined : window.studio
  const token = storedAuthSession()?.token
  signedOut = true
  clearAuthSession()
  if (studio) {
    await Promise.all([studio.clearSchedules(), studio.logoutService()])
  } else if (token) await logoutAuthSession(token)
}

/** Renewal survives access-token expiry and keeps temporary network errors separate from sign-out. */
export async function ensureAuthSession({ rejectedToken, verifyLegacy = false }: { rejectedToken?: string; verifyLegacy?: boolean } = {}): Promise<AuthSession | undefined> {
  if (signedOut) return undefined
  const studio = typeof window === 'undefined' ? undefined : window.studio
  if (studio) {
    const revision = authRevision
    const result = await studio.ensureServiceSession(rejectedToken)
    if (revision !== authRevision) return undefined
    if (result.status === 'unavailable') throw new AuthRequestError(result.message)
    if (result.status === 'expired') {
      expireAuthSession()
      return undefined
    }
    if (result.status === 'authenticated') {
      const next = result.session
      if (readSavedSession()?.token !== next.token) {
        saveAuthSession(next)
        window.dispatchEvent(new CustomEvent<AuthSession>(AUTH_RENEWED_EVENT, { detail: next }))
      }
      return next
    }
  }
  const previous = storedAuthSession()
  if (!previous || rejectedToken) {
    if (!rejectedToken && readSavedSession()) expireAuthSession()
    return undefined
  }
  if (!verifyLegacy) return previous
  const revision = authRevision
  const user = await currentAuthUser(previous.token)
  if (revision !== authRevision) return undefined
  await studio?.setServiceToken(previous.token)
  return { ...previous, user }
}

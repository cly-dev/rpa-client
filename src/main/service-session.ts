import { randomBytes } from 'node:crypto'
import { accessSession, AuthRequestError, isRenewableSession, type AuthSession, type AuthSessionResult, type RenewableAuthSession } from '../shared/service-auth.ts'

export interface StoredServiceSession {
  readonly session: RenewableAuthSession
  readonly pendingRefreshToken?: string
}

interface SessionServices {
  load(): Promise<StoredServiceSession | undefined>
  save(stored?: StoredServiceSession): Promise<void>
  login(username: string, password: string): Promise<AuthSession>
  refresh(token: string, nextToken: string): Promise<RenewableAuthSession>
  validate(token: string): Promise<AuthSession['user']>
  revoke(token: string): Promise<void>
  logout(token: string): Promise<void>
}

type ActiveSession = { session: AuthSession; readonly identity: symbol; needsValidation: boolean; pendingRefreshToken?: string }

function sessionError(error: unknown): AuthSessionResult {
  return { status: 'unavailable', message: error instanceof Error ? error.message : '认证服务暂不可用' }
}

/** Serialize access to rotating refresh credentials across windows and running tasks. */
export class ServiceSession {
  private active?: ActiveSession
  private ready = false
  private expired = false
  private queue: Promise<unknown> = Promise.resolve()
  private pending?: { readonly rejectedToken?: string; readonly result: Promise<AuthSessionResult> }
  private retryAfter = 0

  constructor(private readonly services: SessionServices) {}

  get identity(): symbol | undefined { return this.active?.identity }

  login(username: string, password: string): Promise<AuthSessionResult> {
    return this.enqueue(async () => {
      try {
        const session = await this.services.login(username, password)
        await this.persist(session)
        this.ready = true
        this.expired = false
        this.active = { session, identity: Symbol(), needsValidation: false }
        this.retryAfter = 0
        return { status: 'authenticated', session: accessSession(session) }
      } catch (error) { return sessionError(error) }
    })
  }

  ensure(rejectedToken?: string): Promise<AuthSessionResult> {
    if (this.pending && this.pending.rejectedToken === rejectedToken) return this.pending.result
    const result = this.enqueue(async () => {
      try { return await this.ensureActive(rejectedToken) }
      catch (error) { return sessionError(error) }
    })
    this.pending = { rejectedToken, result }
    void result.then(() => { if (this.pending?.result === result) this.pending = undefined })
    return result
  }

  logout(): Promise<void> {
    this.pending = undefined
    return this.enqueue(async () => {
      await this.restore()
      const session = this.active?.session
      this.active = undefined
      this.expired = false
      this.retryAfter = 0
      // Try both local removal and revocation even if one of them fails.
      await Promise.all([
        this.services.save(),
        isRenewableSession(session) ? this.services.revoke(session.refreshToken)
          : session ? this.services.logout(session.token) : undefined,
      ])
    })
  }

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const result = this.queue.then(work)
    this.queue = result.catch(() => undefined)
    return result
  }

  private async restore(): Promise<void> {
    if (this.ready) return
    const stored = await this.services.load()
    if (stored) this.active = { ...stored, identity: Symbol(), needsValidation: true }
    this.ready = true
  }

  private async persist(session: AuthSession, pendingRefreshToken?: string): Promise<void> {
    // The new session remains usable in memory if the OS key store is unavailable.
    try { await this.services.save(isRenewableSession(session) ? { session, pendingRefreshToken } : undefined) }
    catch (error) { console.warn('无法持久化 RPA 登录会话', error instanceof Error ? error.name : '') }
  }

  private async expire(): Promise<AuthSessionResult> {
    this.active = undefined
    this.expired = true
    this.retryAfter = 0
    try { await this.services.save() } catch { /* Session is already revoked or expired. */ }
    return { status: 'expired' }
  }

  private async ensureActive(rejectedToken?: string): Promise<AuthSessionResult> {
    await this.restore()
    const active = this.active
    if (!active) return { status: this.expired ? 'expired' : 'missing' }
    const { session } = active
    const now = Date.now()
    const expiresAt = Date.parse(session.expiresAt)
    const rejected = session.token === rejectedToken
    const valid = !rejected && expiresAt > now
    const renewable = isRenewableSession(session)
    if (!valid && !renewable) return this.expire()

    const nearExpiry = expiresAt - now <= 30_000
    if (renewable && (!valid || nearExpiry || active.pendingRefreshToken)) {
      if (this.retryAfter > now) {
        if (valid && !active.needsValidation) return { status: 'authenticated', session: accessSession(session) }
        return { status: 'unavailable', message: '续期服务暂不可用，客户端将自动重试' }
      }
      try {
        if (!active.pendingRefreshToken) {
          active.pendingRefreshToken = randomBytes(32).toString('hex')
          // Save both credentials before contacting the server so a restart
          // after a lost response can resume the same rotation.
          await this.persist(session, active.pendingRefreshToken)
        }
        const refreshed = await this.services.refresh(session.refreshToken, active.pendingRefreshToken)
        if (refreshed.user.id !== session.user.id) return this.expire()
        active.session = refreshed
        active.needsValidation = false
        active.pendingRefreshToken = undefined
        this.retryAfter = 0
        await this.persist(refreshed)
        return { status: 'authenticated', session: accessSession(refreshed) }
      } catch (error) {
        if (error instanceof AuthRequestError && error.invalidSession) return this.expire()
        this.retryAfter = Date.now() + 5000
        if (!valid || active.needsValidation || expiresAt <= Date.now()) return sessionError(error)
      }
    }
    if (active.needsValidation) {
      try {
        const user = await this.services.validate(session.token)
        if (user.id !== session.user.id) return this.expire()
        active.session = { ...session, user }
        active.needsValidation = false
      } catch (error) {
        if (error instanceof AuthRequestError && error.invalidSession) return this.ensureActive(session.token)
        throw error
      }
    }
    return { status: 'authenticated', session: accessSession(active.session) }
  }
}

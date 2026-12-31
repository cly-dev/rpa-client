import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { AuthRequestError, type RenewableAuthSession } from '../shared/service-auth.ts'
import { ServiceSession, type StoredServiceSession } from './service-session.ts'

const firstToken = 'a'.repeat(64)
const user = { id: '42', username: 'tester', name: '测试员' }
const dateAfter = (ms: number): string => new Date(Date.now() + ms).toISOString()

function session(overrides: Partial<RenewableAuthSession> = {}): RenewableAuthSession {
  return {
    token: 'old.jwt.signature', tokenType: 'Bearer', user,
    expiresAt: dateAfter(20_000), refreshExpiresAt: dateAfter(7 * 86_400_000),
    refreshToken: firstToken, ...overrides,
  }
}

function setup(saved?: StoredServiceSession) {
  let stored = saved
  const services = {
    load: vi.fn(async () => stored),
    save: vi.fn(async (next?: StoredServiceSession) => { stored = next }),
    login: vi.fn(async () => session()),
    refresh: vi.fn(async (_old: string, next: string) => {
      return session({ token: 'new.jwt.signature', expiresAt: dateAfter(3_600_000), refreshToken: next })
    }),
    validate: vi.fn(async () => user),
    revoke: vi.fn(async (_credential: string) => {}),
    logout: vi.fn(async (_jwt: string) => {}),
  }
  return { manager: new ServiceSession(services), services }
}

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

it('renews once for concurrent scheduled API requests and returns no refresh credential to callers', async () => {
  const { manager, services } = setup()
  await manager.login('tester', 'secret')
  const identity = manager.identity
  const results = await Promise.all([manager.ensure(), manager.ensure(), manager.ensure()])
  expect(services.refresh).toHaveBeenCalledExactlyOnceWith(firstToken, expect.stringMatching(/^[a-f0-9]{64}$/))
  for (const result of results) {
    expect(result).toMatchObject({ status: 'authenticated', session: { token: 'new.jwt.signature' } })
    expect(result).not.toHaveProperty('session.refreshToken')
  }
  expect(manager.identity).toBe(identity)
})

it('recovers a pending renewal after a restart past the previously saved deadline', async () => {
  const { manager, services } = setup()
  services.login.mockResolvedValueOnce(session({ refreshExpiresAt: dateAfter(30_000) }))
  await manager.login('tester', 'secret')
  services.refresh.mockRejectedValueOnce(new AuthRequestError('连接超时'))
  vi.advanceTimersByTime(21_000)
  await expect(manager.ensure()).resolves.toMatchObject({ status: 'unavailable' })
  const pending = services.refresh.mock.calls[0][1]
  expect(await services.load()).toMatchObject({ pendingRefreshToken: pending })

  vi.advanceTimersByTime(10_000)
  const restarted = new ServiceSession(services)
  await expect(restarted.ensure()).resolves.toMatchObject({ status: 'authenticated', session: { token: 'new.jwt.signature' } })
  expect(services.refresh).toHaveBeenLastCalledWith(firstToken, pending)
  expect(await services.load()).toMatchObject({ session: { refreshToken: pending } })
})

it('uses existing access during a temporary outage and renews after the retry delay', async () => {
  const { manager, services } = setup()
  await manager.login('tester', 'secret')
  services.refresh.mockRejectedValueOnce(new AuthRequestError('连接超时'))
  await expect(manager.ensure()).resolves.toMatchObject({ status: 'authenticated', session: { token: 'old.jwt.signature' } })
  await manager.ensure()
  expect(services.refresh).toHaveBeenCalledTimes(1)
  vi.advanceTimersByTime(6000)
  await expect(manager.ensure()).resolves.toMatchObject({ status: 'authenticated', session: { token: 'new.jwt.signature' } })
  expect(services.refresh.mock.calls[0][1]).toBe(services.refresh.mock.calls[1][1])
})

it('removes saved credentials when the server rejects renewal', async () => {
  const { manager, services } = setup({ session: session({ expiresAt: dateAfter(-1000) }) })
  services.refresh.mockRejectedValueOnce(new AuthRequestError('登录已失效', 401))
  await expect(manager.ensure()).resolves.toEqual({ status: 'expired' })
  await expect(services.load()).resolves.toBeUndefined()
  await expect(manager.ensure()).resolves.toEqual({ status: 'expired' })
})

it('revokes the newest credential when logout is queued during a renewal', async () => {
  const { manager, services } = setup()
  await manager.login('tester', 'secret')
  const refreshing = manager.ensure()
  await manager.logout()
  await refreshing
  expect(services.revoke).toHaveBeenCalledExactlyOnceWith(services.refresh.mock.calls[0][1])
  await expect(services.load()).resolves.toBeUndefined()
  await expect(manager.ensure()).resolves.toEqual({ status: 'missing' })
})

it('lets the server enforce the idle deadline', async () => {
  const { manager, services } = setup({ session: session({ expiresAt: dateAfter(-1000), refreshExpiresAt: dateAfter(-500) }) })
  services.refresh.mockRejectedValueOnce(new AuthRequestError('会话已过期', 401))
  await expect(manager.ensure()).resolves.toEqual({ status: 'expired' })
  expect(services.refresh).toHaveBeenCalledOnce()
})

import { readFile, rename, rm, writeFile } from 'node:fs/promises'
import { safeStorage } from 'electron'
import { isRenewableSession } from '../shared/service-auth.ts'
import type { StoredServiceSession } from './service-session.ts'

export function secureSessionFile(path: string, serviceUrl: string) {
  function available(): boolean {
    return safeStorage.isEncryptionAvailable() &&
      (process.platform !== 'linux' || safeStorage.getSelectedStorageBackend() !== 'basic_text')
  }
  return {
    async load(): Promise<StoredServiceSession | undefined> {
      if (!available()) return undefined
      try {
        const stored = JSON.parse(safeStorage.decryptString(await readFile(path))) as { serviceUrl?: string; session?: unknown; pendingRefreshToken?: unknown }
        if (stored.serviceUrl === serviceUrl && isRenewableSession(stored.session)) {
          const pending = stored.pendingRefreshToken
          const pendingRefreshToken = typeof pending === 'string' && /^[a-f0-9]{64}$/.test(pending) ? pending : undefined
          return { session: stored.session, pendingRefreshToken }
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') console.warn('无法读取已保存的 RPA 登录会话')
      }
      return undefined
    },
    async save(stored?: StoredServiceSession): Promise<void> {
      if (!stored || !available()) {
        await rm(path, { force: true })
        return
      }
      const temporaryPath = `${path}.tmp`
      try {
        await writeFile(temporaryPath, safeStorage.encryptString(JSON.stringify({ serviceUrl, ...stored })), { mode: 0o600 })
        await rename(temporaryPath, path)
      } catch (error) {
        // A rotated credential cannot be replaced with an earlier saved one.
        await Promise.allSettled([rm(path, { force: true }), rm(temporaryPath, { force: true })])
        throw error
      }
    },
  }
}

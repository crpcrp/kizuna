// A reversing "encryption": encrypt reverses the string, decrypt reverses it
// back. Cheap to assert round-trips without touching Electron's safeStorage.

import type { AsyncSafeStorage, SecretCodec } from '../../src/main/services/secrets'

const reverse = (s: string): string => [...s].reverse().join('')

export const reversingCodec: SecretCodec = {
  encrypt: async (plain) => reverse(plain),
  decrypt: reverse,
  isAvailable: () => true
}

/** Fake `safeStorage`-shaped object for exercising `createSafeStorageCodec`. */
export function fakeSafeStorage(opts: { available: boolean }): AsyncSafeStorage {
  return {
    isAsyncEncryptionAvailable: async () => opts.available,
    encryptStringAsync: async (s) => Buffer.from(reverse(s), 'utf-8'),
    decryptStringAsync: async (b) => ({ result: reverse(b.toString('utf-8')) })
  }
}

/** Base64 blob that `fakeSafeStorage` decrypts to `plain`. */
export function fakeBlob(plain: string): string {
  return Buffer.from(reverse(plain), 'utf-8').toString('base64')
}

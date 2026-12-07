import { describe, it, expect } from 'vitest'
import {
  identityCodec,
  createSafeStorageCodec,
  encodeSecret,
  readSecret
} from '@src/main/services/secrets'
import { fakeBlob, fakeSafeStorage, reversingCodec } from '@test/harness/fakeSecrets'

describe('identityCodec', () => {
  it('passes strings through unchanged', async () => {
    expect(await identityCodec.encrypt('hunter2')).toBe('hunter2')
    expect(identityCodec.decrypt('hunter2')).toBe('hunter2')
  })

  it('reports isAvailable() === false — the plaintext fallback is not real encryption', () => {
    expect(identityCodec.isAvailable()).toBe(false)
  })
})

describe('createSafeStorageCodec', () => {
  it('round-trips a string when encryption is available', async () => {
    const codec = await createSafeStorageCodec(fakeSafeStorage({ available: true }), [])
    const blob = await codec.encrypt('my-wanikani-token')
    expect(codec.decrypt(blob)).toBe('my-wanikani-token')
  })

  it('decrypts stored blobs up front so reads stay synchronous', async () => {
    const codec = await createSafeStorageCodec(fakeSafeStorage({ available: true }), [
      fakeBlob('stored-token'),
      undefined,
      ''
    ])
    expect(codec.decrypt(fakeBlob('stored-token'))).toBe('stored-token')
  })

  it('reports isAvailable() === true when encryption is available', async () => {
    const codec = await createSafeStorageCodec(fakeSafeStorage({ available: true }), [])
    expect(codec.isAvailable()).toBe(true)
  })

  it('falls back to identityCodec (isAvailable() === false) when encryption is unavailable', async () => {
    const codec = await createSafeStorageCodec(fakeSafeStorage({ available: false }), [])
    expect(codec).toBe(identityCodec)
    expect(codec.isAvailable()).toBe(false)
  })

  it('reads an undecryptable or unknown blob as ""', async () => {
    const codec = await createSafeStorageCodec(
      {
        ...fakeSafeStorage({ available: true }),
        decryptStringAsync: async () => {
          throw new Error('bad decrypt (wrong account / restored machine)')
        }
      },
      ['corrupt-blob']
    )
    expect(codec.decrypt('corrupt-blob')).toBe('')
    expect(codec.decrypt('never-seen')).toBe('')
  })
})

describe('readSecret', () => {
  it('returns "" for a missing or empty blob', () => {
    expect(readSecret(reversingCodec, undefined)).toBe('')
    expect(readSecret(reversingCodec, '')).toBe('')
  })

  it('decrypts a configured blob', async () => {
    const blob = await reversingCodec.encrypt('secret-token')
    expect(readSecret(reversingCodec, blob)).toBe('secret-token')
  })

  it('returns "" when the codec itself throws', () => {
    const codec = {
      ...identityCodec,
      decrypt: () => {
        throw new Error('keychain unavailable')
      }
    }
    expect(readSecret(codec, 'blob')).toBe('')
  })
})

describe('encodeSecret', () => {
  it('encrypts the trimmed value and clears blank input', async () => {
    expect(await encodeSecret(reversingCodec, '  key  ')).toBe('yek')
    expect(await encodeSecret(reversingCodec, '   ')).toBe('')
  })
})

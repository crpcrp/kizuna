export interface SecretCodec {
  encrypt(plain: string): Promise<string>
  decrypt(blob: string): string
  /**
   * `true` only when `encrypt`/`decrypt` actually protect the secret at rest.
   * The identity fallback returns `false`, letting the UI tell the user their
   * token is stored unencrypted rather than claiming it is "encrypted at rest".
   */
  isAvailable(): boolean
}

/** Pure passthrough — used when the OS can't provide encryption. */
export const identityCodec: SecretCodec = {
  encrypt: async (plain) => plain,
  decrypt: (blob) => blob,
  isAvailable: () => false
}

export interface AsyncSafeStorage {
  isAsyncEncryptionAvailable(): Promise<boolean>
  encryptStringAsync(s: string): Promise<Buffer>
  decryptStringAsync(b: Buffer): Promise<{ result: string }>
}

// safeStorage is async-only, but secrets are read synchronously all over the
// main process: decrypt the stored blobs once up front and serve reads from memory.
// Missing OS encryption uses plaintext; an undecryptable token reads as unconfigured.
export async function createSafeStorageCodec(
  safeStorage: AsyncSafeStorage,
  storedBlobs: readonly (string | undefined)[]
): Promise<SecretCodec> {
  if (!(await safeStorage.isAsyncEncryptionAvailable())) return identityCodec

  const plainByBlob = new Map<string, string>()
  await Promise.all(
    storedBlobs.map(async (blob) => {
      if (!blob) return
      try {
        const { result } = await safeStorage.decryptStringAsync(Buffer.from(blob, 'base64'))
        plainByBlob.set(blob, result)
      } catch {
        // Undecryptable (other account, restored machine): reads as unconfigured.
      }
    })
  )

  return {
    async encrypt(plain: string): Promise<string> {
      const blob = (await safeStorage.encryptStringAsync(plain)).toString('base64')
      plainByBlob.set(blob, plain)
      return blob
    },
    decrypt: (blob) => plainByBlob.get(blob) ?? '',
    isAvailable: () => true
  }
}

/**
 * Decodes a stored secret. A missing blob or a throwing codec reads as `''`
 * (not configured), so a broken keychain never crashes a settings read.
 */
export function readSecret(codec: SecretCodec, blob: string | undefined): string {
  if (!blob) return ''
  try {
    return codec.decrypt(blob)
  } catch {
    return ''
  }
}

/** Trims `value` and encrypts it for storage; a blank value clears the secret. */
export async function encodeSecret(codec: SecretCodec, value: string): Promise<string> {
  const trimmed = value.trim()
  return trimmed === '' ? '' : codec.encrypt(trimmed)
}

import type {
  PublicTranslationSettings,
  TranslationSettingsPatch
} from '../../../shared/translation'
import { encodeSecret, readSecret, type SecretCodec } from '../secrets'
import type { SettingsStore } from '../settings'

export interface TranslationSettingsService {
  getSettings(): PublicTranslationSettings
  setSettings(patch: TranslationSettingsPatch): Promise<PublicTranslationSettings>
  getAzureSubscriptionKey(): string
  getAzureRegion(): string
}

interface CreateTranslationSettingsServiceDeps {
  settings: SettingsStore
  secrets: SecretCodec
}

const SAVE_FAILURE = 'Could not save translation settings.'

export function createTranslationSettingsService(
  deps: CreateTranslationSettingsServiceDeps
): TranslationSettingsService {
  const readAzureSubscriptionKey = (): string =>
    readSecret(deps.secrets, deps.settings.get().translation.azureSubscriptionKeyEnc)

  const getSettings = (): PublicTranslationSettings => ({
    hasAzureKey: readAzureSubscriptionKey() !== '',
    azureRegion: deps.settings.get().translation.azureRegion,
    encryptionAvailable: deps.secrets.isAvailable()
  })

  return {
    getSettings,

    async setSettings(patch: TranslationSettingsPatch): Promise<PublicTranslationSettings> {
      if (patch.azureSubscriptionKey === undefined && patch.azureRegion === undefined) {
        return getSettings()
      }

      try {
        const encodedKey =
          patch.azureSubscriptionKey === undefined
            ? undefined
            : await encodeSecret(deps.secrets, patch.azureSubscriptionKey)
        const current = deps.settings.get().translation
        deps.settings.set({
          translation: {
            ...current,
            azureSubscriptionKeyEnc: encodedKey ?? current.azureSubscriptionKeyEnc,
            azureRegion: patch.azureRegion?.trim() ?? current.azureRegion
          }
        })
      } catch {
        throw new Error(SAVE_FAILURE)
      }
      return getSettings()
    },

    getAzureSubscriptionKey(): string {
      return readAzureSubscriptionKey()
    },

    getAzureRegion(): string {
      return deps.settings.get().translation.azureRegion
    }
  }
}

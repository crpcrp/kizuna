// WaniKani, AnkiConnect, and safeStorage are injected so service tests do not
// require live integrations.

import type { KnowledgeSettings, SettingsStore } from '../settings'
import type { SecretCodec } from '../secrets'
import { encodeSecret, readSecret } from '../secrets'
import type { HttpFetch } from '../http'
import type {
  KnowledgeDetails,
  KnowledgeLevel,
  KnowledgeSource,
  PublicKnowledgeSettings,
  SourceStatus,
  SyncOutcome,
  SyncStatus
} from '../../../shared/knowledge'
import type { JlptCoverageSourceStatus } from '../../../shared/jlptCoverage'
import type { KnowledgeDb } from './store'
import {
  detailsFor as detailsForDb,
  levelsFor as levelsForDb,
  getSyncState,
  mergeDetails,
  countBySource,
  replaceSource,
  clearSyncState
} from './store'
import { isStale, canSyncNow } from './levels'
import { createWaniKaniClient, WaniKaniAuthError } from '../wanikani/client'
import { syncWaniKani } from '../wanikani/sync'
import { syncAnki } from './ankiSource'
import { createAnkiClient } from '../anki/ankiConnect'
import {
  createJlptCoverageReportService,
  type JlptCoverageReportService
} from '../jlpt/coverageService'
import type { JlptVocabularySnapshot } from '../jlpt/classifier'
import { createJlptExportService, type JlptExportService } from '../jlpt/exportService'
import type { JlptKanjiSnapshot } from '../jlpt/kanji'

/**
 * Floor between two actual syncs of the same source, applied regardless of
 * trigger — `syncIfStale()`'s 24h-scale staleness check never gets close to
 * it, so in practice this only ever blocks a user mashing "Sync now" faster
 * than once a minute.
 */
const MIN_MANUAL_SYNC_INTERVAL_MS = 60 * 1000

export interface CreateKnowledgeServiceDeps {
  db: KnowledgeDb
  settings: SettingsStore
  secrets: SecretCodec
  fetch: HttpFetch
  now?: () => number
  /** Defaults to the pinned bundled snapshot; injected for report tests. */
  jlptSnapshot?: JlptVocabularySnapshot
  /** Defaults to the pinned bundled kanji snapshot; injected for export tests. */
  jlptKanjiSnapshot?: JlptKanjiSnapshot
  /** Other dictionary spellings per lemma, so a card for 御主 also covers お主. */
  spellingVariants?: (lemmas: string[]) => Record<string, string[]>
}

function toPublic(k: KnowledgeSettings, secrets: SecretCodec): PublicKnowledgeSettings {
  return {
    hasWanikaniToken: readSecret(secrets, k.wanikaniTokenEnc) !== '',
    encryptionAvailable: secrets.isAvailable(),
    ankiKnownDecks: k.ankiKnownDecks,
    ankiKnownField: k.ankiKnownField,
    knownIntervalDays: k.knownIntervalDays,
    wellKnownIntervalDays: k.wellKnownIntervalDays,
    coloringEnabled: k.coloringEnabled,
    staleAfterHours: k.staleAfterHours
  }
}

// Keep plaintext tokens out of settings and renderer responses.
// Serialize syncs per source and isolate their failures; the cooldown prevents API hammering.
export function createKnowledgeService(deps: CreateKnowledgeServiceDeps) {
  const { db, settings, secrets, fetch, now = Date.now } = deps
  const inFlight: Partial<Record<KnowledgeSource, InFlightSync>> = {}
  let wanikaniGeneration = 0

  interface InFlightSync {
    task: Promise<SourceStatus>
    generation: number
  }

  function currentStatus(source: KnowledgeSource, k: KnowledgeSettings): SourceStatus {
    const configured =
      source === 'wanikani'
        ? readSecret(secrets, k.wanikaniTokenEnc) !== ''
        : k.ankiKnownDecks.length > 0
    return {
      lastSyncAt: getSyncState(db, source).lastSyncAt,
      count: countBySource(db)[source] ?? 0,
      configured
    }
  }

  function withOutcome(status: SourceStatus, outcome: SyncOutcome, retryAt?: string): SourceStatus {
    return { ...status, outcome, ...(retryAt === undefined ? {} : { retryAt }) }
  }

  async function runWaniKaniSync(
    k: KnowledgeSettings,
    force = false,
    generation = wanikaniGeneration
  ): Promise<SourceStatus> {
    const token = readSecret(secrets, k.wanikaniTokenEnc)
    if (token === '') return withOutcome(currentStatus('wanikani', k), 'unconfigured')
    const lastSyncAt = getSyncState(db, 'wanikani').lastSyncAt
    if (!force && !canSyncNow(lastSyncAt, now(), MIN_MANUAL_SYNC_INTERVAL_MS)) {
      return withOutcome(
        currentStatus('wanikani', k),
        'cooldown',
        new Date(Date.parse(lastSyncAt!) + MIN_MANUAL_SYNC_INTERVAL_MS).toISOString()
      )
    }
    try {
      const client = createWaniKaniClient({ token, fetch, now })
      const result = await syncWaniKani({
        client,
        db,
        now,
        isCurrent: () => generation === wanikaniGeneration
      })
      if (result === null) return currentStatus('wanikani', settings.get().knowledge)
      const { syncedAt, count } = result
      return { lastSyncAt: syncedAt, count, configured: true, outcome: 'synced' }
    } catch (err) {
      const message =
        err instanceof WaniKaniAuthError || err instanceof Error ? err.message : String(err)
      return { ...withOutcome(currentStatus('wanikani', k), 'error'), error: message }
    }
  }

  async function runAnkiSync(k: KnowledgeSettings, force = false): Promise<SourceStatus> {
    if (k.ankiKnownDecks.length === 0) {
      if ((countBySource(db).anki ?? 0) === 0)
        return withOutcome(currentStatus('anki', k), 'unconfigured')
      const anki = settings.get().anki
      const client = createAnkiClient({ url: anki.url, apiKey: anki.apiKey, fetch })
      const { syncedAt } = await syncAnki({
        client,
        db,
        deckNames: [],
        wordField: k.ankiKnownField,
        thresholds: {
          knownIntervalDays: k.knownIntervalDays,
          wellKnownIntervalDays: k.wellKnownIntervalDays
        },
        now
      })
      return { lastSyncAt: syncedAt, count: 0, configured: false, outcome: 'synced' }
    }
    const lastSyncAt = getSyncState(db, 'anki').lastSyncAt
    if (!force && !canSyncNow(lastSyncAt, now(), MIN_MANUAL_SYNC_INTERVAL_MS)) {
      return withOutcome(
        currentStatus('anki', k),
        'cooldown',
        new Date(Date.parse(lastSyncAt!) + MIN_MANUAL_SYNC_INTERVAL_MS).toISOString()
      )
    }
    try {
      const anki = settings.get().anki
      const client = createAnkiClient({ url: anki.url, apiKey: anki.apiKey, fetch })
      const { syncedAt, count } = await syncAnki({
        client,
        db,
        deckNames: k.ankiKnownDecks,
        wordField: k.ankiKnownField,
        thresholds: {
          knownIntervalDays: k.knownIntervalDays,
          wellKnownIntervalDays: k.wellKnownIntervalDays
        },
        now
      })
      return { lastSyncAt: syncedAt, count, configured: true, outcome: 'synced' }
    } catch (err) {
      return {
        ...withOutcome(currentStatus('anki', k), 'error'),
        error: err instanceof Error ? err.message : String(err)
      }
    }
  }

  function syncSource(
    source: KnowledgeSource,
    k: KnowledgeSettings,
    opts: { force?: boolean } = {}
  ): Promise<SourceStatus> {
    const generation = source === 'wanikani' ? wanikaniGeneration : 0
    const existing = inFlight[source]
    if (existing) {
      if (!opts.force && existing.generation === generation) return existing.task
      return existing.task.then(() => syncSource(source, settings.get().knowledge, opts))
    }
    const task =
      source === 'wanikani'
        ? runWaniKaniSync(k, opts.force, generation)
        : runAnkiSync(k, opts.force)
    inFlight[source] = { task, generation }
    void task.finally(() => {
      if (inFlight[source]?.task === task) delete inFlight[source]
    })
    return task
  }

  async function doSync(source?: KnowledgeSource, opts?: { force?: boolean }): Promise<SyncStatus> {
    const k = settings.get().knowledge
    const [wanikani, anki] = await Promise.all([
      source === undefined || source === 'wanikani'
        ? syncSource('wanikani', k, opts)
        : currentStatus('wanikani', k),
      source === undefined || source === 'anki'
        ? syncSource('anki', k, opts)
        : currentStatus('anki', k)
    ])
    return { wanikani, anki }
  }

  async function sync(source?: KnowledgeSource, opts?: { force?: boolean }): Promise<SyncStatus> {
    return doSync(source, opts)
  }

  async function syncStatus(): Promise<SyncStatus> {
    const k = settings.get().knowledge
    return { wanikani: currentStatus('wanikani', k), anki: currentStatus('anki', k) }
  }

  async function syncIfStale(): Promise<SyncStatus> {
    const k = settings.get().knowledge
    // Only a configured source's staleness can trigger an auto-sync — an
    // unconfigured source's lastSyncAt is permanently null (never synced),
    // which would otherwise make isStale() true forever and force a resync
    // of the *other*, already-fresh source on every startup.
    const wkConfigured = readSecret(secrets, k.wanikaniTokenEnc) !== ''
    const ankiConfigured = k.ankiKnownDecks.length > 0
    const wkStale =
      wkConfigured && isStale(getSyncState(db, 'wanikani').lastSyncAt, now(), k.staleAfterHours)
    const ankiStale =
      ankiConfigured && isStale(getSyncState(db, 'anki').lastSyncAt, now(), k.staleAfterHours)
    return wkStale || ankiStale ? sync(undefined) : syncStatus()
  }

  function syncStatusForReport(): Record<KnowledgeSource, JlptCoverageSourceStatus> {
    const k = settings.get().knowledge
    return {
      wanikani: reportSourceStatus('wanikani', k),
      anki: reportSourceStatus('anki', k)
    }
  }

  const coverageReportService: JlptCoverageReportService = createJlptCoverageReportService({
    db,
    snapshot: deps.jlptSnapshot,
    now,
    sourceStatus: syncStatusForReport
  })
  const exportService: JlptExportService = createJlptExportService({
    db,
    vocabularySnapshot: deps.jlptSnapshot,
    kanjiSnapshot: deps.jlptKanjiSnapshot
  })

  function reportSourceStatus(
    source: KnowledgeSource,
    k: KnowledgeSettings
  ): JlptCoverageSourceStatus {
    const status = currentStatus(source, k)
    return {
      configured: status.configured,
      syncing: inFlight[source] !== undefined,
      lastSuccessfulSyncAt: status.lastSyncAt
    }
  }

  async function getSettings(): Promise<PublicKnowledgeSettings> {
    return toPublic(settings.get().knowledge, secrets)
  }

  async function setSettings(
    patch: Partial<KnowledgeSettings> & { wanikaniToken?: string }
  ): Promise<PublicKnowledgeSettings> {
    const { wanikaniToken, ...rest } = patch
    const encodedToken =
      wanikaniToken === undefined ? undefined : await encodeSecret(secrets, wanikaniToken)
    const current = settings.get().knowledge
    const tokenChanged =
      wanikaniToken !== undefined &&
      readSecret(secrets, current.wanikaniTokenEnc) !== wanikaniToken.trim()
    const wanikaniTokenEnc = encodedToken ?? current.wanikaniTokenEnc
    settings.set({ knowledge: { ...current, ...rest, wanikaniTokenEnc } })
    if (tokenChanged) {
      wanikaniGeneration++
      // A replaced (or cleared) token must not keep the previous token's
      // words known — purge the WaniKani rows now, and drop the sync-state
      // row so an immediate resync with the new token isn't blocked by the
      // manual-sync cooldown. Re-saving the identical token is a no-op.
      replaceSource(db, 'wanikani', [], new Date(now()).toISOString())
      clearSyncState(db, 'wanikani')
    }
    return getSettings()
  }

  function detailsWithVariants(lemmas: string[]): Record<string, KnowledgeDetails> {
    const result = detailsForDb(db, lemmas)
    const variants = deps.spellingVariants?.(lemmas) ?? {}
    const variantDetails = detailsForDb(db, [...new Set(Object.values(variants).flat())])
    for (const [lemma, spellings] of Object.entries(variants)) {
      for (const spelling of spellings) {
        const detail = variantDetails[spelling]
        if (!detail) continue
        const existing = result[lemma]
        result[lemma] = existing ? mergeDetails(existing, detail) : detail
      }
    }
    return result
  }

  function levelsWithVariants(lemmas: string[]): Record<string, KnowledgeLevel> {
    if (!deps.spellingVariants) return levelsForDb(db, lemmas)
    return Object.fromEntries(
      Object.entries(detailsWithVariants(lemmas)).map(([lemma, d]) => [lemma, d.level])
    )
  }

  return {
    levelsFor: (lemmas: string[]) => Promise.resolve(levelsWithVariants(lemmas)),
    detailsFor: (lemmas: string[]) => Promise.resolve(detailsWithVariants(lemmas)),
    jlptCoverageReport: coverageReportService.jlptCoverageReport,
    jlptUnknownItems: exportService.jlptUnknownItems,
    sync,
    syncStatus,
    syncIfStale,
    getSettings,
    setSettings
  }
}

import type {
  SpindleFrontendContext,
  SpindleTextInputHandle,
} from 'lumiverse-spindle-types'
import { MAX_FAVORITE_SOUND_BYTES, MAX_FAVORITE_SOUND_SECONDS, SOUND_TRANSFER_CHUNK_BYTES, isSupportedSoundDuration, type FavoriteSound, type NewFavoriteSound } from './sound-library'
import { SoundPreviewCache } from './sound-preview-cache'
import { SoundLoadQueue } from './sound-load-queue'
import { downloadDebugReport } from './debug-report'
import { applyLateTagPlacement } from './late-tag-placement'
import { runTagPlacementQueue, vocalCueDiagnostics } from './tag-placement-queue'
import { isTtsRateLimited } from './tts-rate-limit'
import { favoriteGenderOptions } from './favorite-gender'
import { combinedSpeechSpeed, readSpeechSpeedOffset, readSpeechSpeedOffsets, speechSpeedKey } from './speech-speed'
import { combinedSpeechVolume, readSpeechVolume, readSpeechVolumes } from './speech-volume'
import { applyPronunciationRules, convertRespellingToPhonemes, parsePronunciationRules } from './pronunciation'
import { attachRmsAnalyser, emitCustomVoiceEvent, ManualSegmentGate, type LimelightPlayMessageOptions } from './limelight-bridge'
import { applyExplicitSpeakerTags, LUMIA_OOC_SPEAKER_ID } from './explicit-speaker-tags'
import { ProgressiveWavBacklog, ProgressiveWavDecoder, progressiveWavChunkSchedule } from './progressive-wav'
import { selectSoundLibraryTab } from './sound-library-tabs'
import { clearAutomaticSoundCache } from './sound-cache-clear'
import { automaticSoundErrorCategory, soundRequestTimeoutMs } from './sound-plan-diagnostics'
import { hasUnrequestedSoundSource, isFreesoundCc0, isFreesoundImportLicense, rankAutomaticFreesoundResults, safeFreesoundPreviewUrl, type FreesoundSearchResult } from './freesound'
import { addExplicitAmbienceStops, alignSoundSourceSegments, ambienceInstructionsAtBoundary, ambienceStartIsRelevant, interleaveSoundEvents, localOpeningAmbience, mapSoundCueBoundaries, MAX_SCENE_AMBIENCE, mergeOpeningSoundCues, missingSoundAlreadyCovered, playBoundaryThenWaitForVoice, shortlistSoundAssets, soundAlignmentText, splitNarrationForSoundEvents, type MissingSoundSuggestion, type SoundSceneCue } from './sound-scene'
import { DEFAULT_AMBIENCE_VOLUME, DEFAULT_EVENT_VOLUME, readSoundVolume, soundCategoryGain, SoundLevelAccumulator } from './sound-mix'
import { ambienceFadeInLevel, copyPlaybackChannels, renderPlaybackTimeline, type PlaybackTimelineTrack } from './sound-timeline'
import { AutoplayRequestRegistry, cancelBackgroundPlaybackWork, PlaybackLongPress, PlaybackStartupGuard, syncAutoplayIndicators, syncPlaybackButtons, waitForAutoplayDeadline, waitForAutoplayMessage, waitForAutoplayWork, type PlaybackButtonState } from './playback-ui'
import {
  activeGhostVoices,
  adaptiveGenerationConcurrency,
  addUnconfiguredDialogueSpeakers,
  addFavoriteVoice,
  bufferAwareGenerationConcurrency,
  collectUncastVoiceGroups,
  availableUncastVoices,
  GHOST_VOICE_LIFETIME_MESSAGES,
  DEFAULT_SPEAKER_LOOKBACK,
  MAX_SPEAKER_LOOKBACK,
  clampSavedAudioLimit,
  DEFAULT_SAVED_AUDIO_LIMIT,
  eligibleCardFallbackSpeakerId,
  globalTtsConnectionPreference,
  standardSpeakerReviewPolicy,
  FULL_REDUCTION_COMPONENTS,
  readReductionComponents,
  autoplayGenerationEvent,
  autoplaySwipeSnapshot,
  autoplaySwipeMatches,
  refreshAutoplaySwipe,
  swipeSynthesisKey,
  savedAudioMatchesSwipe,
  automaticPlaybackSkipReason,
  claimAutoplayGeneration,
  MAX_AUTOPLAY_DELAY_SECONDS,
  readAutoplayDelaySeconds,
  readAutomaticVoicePreferences,
  resolveGlobalTtsConnection,
  restoreFishScopedCues,
  encodeConcatenatedWav,
  expiredSavedAudioRecords,
  expandSpokenTitles,
  hashMessageContent,
  mergeVoicePlan,
  filterNarrationSegments,
  markUnresolvedSpeechSegments,
  npcSpeakerId,
  normalizeSpeechBoundaryDashes,
  speechDurationGuard,
  normalizeSpeakerName,
  parseRosterVoiceSegments,
  playbackVoiceForSpeaker,
  preferredCardSpeakerId,
  preparePlaybackContent,
  readSavedAudioHistory,
  readFavoriteVoices,
  communityVoiceToFavorite,
  readCommunityVoicePool,
  upsertCommunityFavorite,
  voiceAge,
  voiceGender,
  activeRequestWindowLimit,
  reducedRequestWindowLimit,
  rollingRequestWindowDelay,
  speakerAliases,
  speakerAssignmentSourceFromTrace,
  speakerAliasIdLookup,
  speakersForMessageRole,
  splitLargeVoicePlanSegments,
  stripTtsTags,
  planNeedsVoiceSerialization,
  shouldPersistMessageAudio,
  UNCAST_SPEAKER_ID,
  UNRESOLVED_SPEAKER_ID,
  USER_SPEAKER_ID,
  upsertSavedAudioRecord,
  type CommunityVoice,
  type GhostVoice,
  type PlaybackSegment,
  type SpeakerAssignmentSource,
  type FavoriteVoice,
  type AutoplaySwipeSnapshot,
  type UncastVoiceGroup,
  type UncastVoiceAssignment,
  type CastSpeaker,
  type SavedAudioRecord,
  type ReductionComponentMap,
} from './core'

interface TtsConnection {
  id: string
  name: string
  provider?: string
  model?: string
  voice?: string
  is_default?: boolean
}

interface ConnectionPage {
  data?: TtsConnection[]
  total?: number
}

interface SynthesisPacer {
  nextStartAt: number
  startQueue: Promise<void>
  recentStarts: number[]
  windowRequestLimit: number | null
  windowLimitExpiresAt: number
}

interface RateLimitBudget {
  blockedUntil: number
  cumulativeWaitMs: number
  consecutiveResponses: number
  maximumWaitMs: number
  recovering: boolean
  recoveryTail: Promise<void>
}

interface VoiceGateWaiter {
  voice: string
  signal: AbortSignal
  resolve: (release: () => void) => void
  reject: (error: DOMException) => void
  abort: () => void
}

/**
 * Some TTS providers apply a request's voice through mutable connection state.
 * Keep different voices from overlapping on one connection while still allowing
 * the configured concurrency for adjacent segments that use the same voice.
 */
class ConnectionVoiceGate {
  private activeVoice: string | null = null
  private activeCount = 0
  private readonly queue: VoiceGateWaiter[] = []

  acquire(voice: string, signal: AbortSignal): Promise<() => void> {
    if (signal.aborted) return Promise.reject(new DOMException('Playback stopped.', 'AbortError'))
    const voiceKey = voice.trim()
    return new Promise((resolve, reject) => {
      const waiter: VoiceGateWaiter = {
        voice: voiceKey,
        signal,
        resolve,
        reject,
        abort: () => {
          const index = this.queue.indexOf(waiter)
          if (index >= 0) this.queue.splice(index, 1)
          reject(new DOMException('Playback stopped.', 'AbortError'))
          this.drain()
        },
      }
      if (this.activeCount === 0 && this.queue.length === 0) {
        this.activate(waiter)
      } else if (this.activeVoice === voiceKey && this.queue.length === 0) {
        this.activate(waiter)
      } else {
        this.queue.push(waiter)
        signal.addEventListener('abort', waiter.abort, { once: true })
      }
    })
  }

  private activate(waiter: VoiceGateWaiter): void {
    waiter.signal.removeEventListener('abort', waiter.abort)
    if (waiter.signal.aborted) {
      waiter.reject(new DOMException('Playback stopped.', 'AbortError'))
      this.drain()
      return
    }
    this.activeVoice = waiter.voice
    this.activeCount += 1
    let released = false
    waiter.resolve(() => {
      if (released) return
      released = true
      this.activeCount -= 1
      if (this.activeCount === 0) {
        this.activeVoice = null
        this.drain()
      }
    })
  }

  private drain(): void {
    if (this.activeCount !== 0) return
    while (this.queue[0]?.signal.aborted) {
      const waiter = this.queue.shift()!
      waiter.signal.removeEventListener('abort', waiter.abort)
      waiter.reject(new DOMException('Playback stopped.', 'AbortError'))
    }
    const nextVoice = this.queue[0]?.voice
    if (nextVoice === undefined) return
    const batch: VoiceGateWaiter[] = []
    while (this.queue[0]?.voice === nextVoice) batch.push(this.queue.shift()!)
    for (const waiter of batch) this.activate(waiter)
  }
}

const MIN_SYNTHESIS_START_INTERVAL_MS = 1_250
const SYNTHESIS_REQUEST_WINDOW_MS = 60_000
const DEFAULT_SYNTHESIS_REQUESTS_PER_WINDOW = 18
const MIN_SYNTHESIS_REQUESTS_PER_WINDOW = 6
const DEFAULT_PLAYBACK_BUFFER_SEGMENTS = 2
const DEFAULT_CONCURRENT_GENERATIONS = 4
const DEFAULT_RATE_LIMIT_WAIT_SECONDS = 60
const MAX_PLAYBACK_BUFFER_SEGMENTS = 20
const MAX_CONCURRENT_GENERATIONS = 10
const MAX_RATE_LIMIT_WAIT_SECONDS = 3_600
const NORMALIZATION_TARGET_RMS = 0.1
const NORMALIZATION_SILENCE_GATE = 0.01
const NORMALIZATION_MIN_DURATION_SECONDS = 0.6
const NORMALIZATION_MIN_ACTIVE_SECONDS = 0.25
const NORMALIZATION_PROFILE_WEIGHT = 0.75
const NORMALIZATION_MIN_GAIN = 10 ** (-6 / 20)
const NORMALIZATION_MAX_GAIN = 10 ** (6 / 20)
const NORMALIZATION_PEAK_CEILING = 10 ** (-1 / 20)

/** Stable short fingerprint for comparing generated audio in debug logs. */
function fingerprintAudio(data: ArrayBuffer): string {
  const bytes = new Uint8Array(data)
  let hash = 0x811c9dc5
  for (const byte of bytes) {
    hash ^= byte
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

interface DetectedCharacterState {
  id: string
  name: string
  messageCount: number
  voice: string
}

interface ActiveChatState {
  id: string
  name: string
  messageLimit: number
  connectionId: string
  narratorVoice: string
  userVoice: string
  useGlobalNarratorVoice: boolean
  useGlobalUserVoice: boolean
  lumiaOocVoice?: string
  useGlobalLumiaOocVoice?: boolean
  cardCharacterIds: string[]
  castScanned: boolean
  ghosts: GhostVoice[]
  assistantMessageIds: string[]
  characters: DetectedCharacterState[]
}

interface StatePayload {
  type: 'chat_voice_state'
  chat: ActiveChatState | null
  clientRevision?: number
  requestId?: string
}

interface ErrorPayload {
  type: 'chat_voice_error'
  error: string
  clientRevision?: number
  requestId?: string
}

interface ScanCompletePayload {
  type: 'chat_voice_scan_complete'
  chatId: string
  cardParserFallback?: boolean
}

interface MessagePayload {
  type: 'chat_voice_message'
  requestId: string
  chatId: string
  message: PlaybackMessage | null
  error?: string
}

interface ParsedMessagePayload {
  type: 'chat_voice_parsed_message'
  requestId: string
  chatId: string
  messageId: string
  segments?: PlaybackSegment[]
  usedLlm?: boolean
  error?: string
}

interface DecisionConnectionStatus {
  available: boolean
  hasConnection: boolean
  defaultConnectionName: string | null
}

interface DecisionStatusPayload extends DecisionConnectionStatus {
  type: 'chat_voice_decision_status'
  requestId?: string
}

interface LlmConnection {
  id: string
  name: string
  provider: string
  model: string
  is_default: boolean
}

interface LlmConnectionsPayload {
  type: 'chat_voice_llm_connections'
  requestId: string
  connections: LlmConnection[]
  error?: string
}

interface TagPlacementPayload {
  type: 'chat_voice_tag_placement'
  requestId: string
  placements: Array<{ id: string; text: string; emotionTag?: string; modulationTag?: string }>
  error?: string
}

interface AutoCastPayload { type: 'chat_voice_auto_cast_result'; requestId: string; assignments: Record<string, string>; diagnostics?: string[] }

interface UncastMatchPayload {
  type: 'chat_voice_uncast_matches'
  diagnostics?: string[]
  requestId: string
  assignments: UncastVoiceAssignment[]
  error?: string
}

interface CommunityResultsPayload {
  type: 'chat_voice_community_results'
  requestId: string
  items: CommunityVoice[]
  total: number
  hasMore: boolean
  error?: string
}

interface SoundLibraryPayload {
  type: 'chat_voice_sound_library'
  requestId: string
  favorites?: FavoriteSound[]
  favorite?: FavoriteSound
  audio?: string
  hasKey?: boolean
  cues?: SoundSceneCue[]
  missing?: MissingSoundSuggestion[]
  results?: FreesoundSearchResult[]
  soundTimings?: { libraryMs: number; generationMs: number; decisionMs: number; libraryCount?: number; candidateCount?: number; directoryMs?: number; recordsMs?: number; entries?: number }
  automaticCueIds?: string[]
  plannerProgress?: { stage: string; elapsedMs: number }
  hasMore?: boolean
  chunked?: boolean
  uploadId?: string
  downloadId?: string
  offset?: number
  error?: string
}

interface CommunitySnapshotPayload {
  type: 'chat_voice_community_snapshot_result'
  requestId: string
  items?: CommunityVoice[]
  voices: FavoriteVoice[]
  refreshedAt: string
  error?: string
}

/** Result of asking the backend for reviewed speaker assignments. */
interface SpeakerParseReview {
  segments: PlaybackSegment[]
  /** Whether Jev supplied the assignments; null when the backend did not say. */
  usedLlm: boolean | null
  /** True when the backend request failed and the message-local parser was used. */
  failed: boolean
}

interface PlaybackMessage {
  id: string
  is_user: boolean
  name: string
  content: string
  swipe_id?: number
  swipe_dates?: number[]
  extra?: Record<string, unknown>
}

interface SynthesizedVoiceSegment {
  data: ArrayBuffer
  mime: string
  /** Short content fingerprint used only for diagnostics across replays. */
  fingerprint?: string
  decodedBuffer?: AudioBuffer
  normalizationGain?: number
}

interface SavedAudioAttachment {
  type?: string
  image_id?: string
  swipe_id?: number
}

interface SavedMessageAudioResult {
  message?: {
    id?: string
    extra?: { attachments?: SavedAudioAttachment[] }
  }
  audio?: {
    id?: string
    mime_type?: string
    size_bytes?: number
  }
  muxed_with_ffmpeg?: boolean
  swipe_id?: number
}

interface PlaybackPreferences {
  eventSounds: boolean
  ambienceSounds: boolean
  suggestMissingSounds: boolean
  autoSoundLookup: boolean
  soundStartupWaitSeconds: number
  eventSoundVolume: number
  ambienceSoundVolume: number
  narratorVolume: number
  characterVolume: number
  globalSpeechVolume: number
  speechVolumes: Record<string, number>
  speed: number
  globalSpeechSpeed: number
  speechSpeedOffsets: Record<string, number>
  volume: number
  connectionId: string
  saveGeneratedAudio: boolean
  savedAudioLimit: number
  skippedTrackerTags: string
  explicitSpeakerTags: string
  customSpeechMarkings: string
  pronunciationRules: string
  speakerParsingMode: 'off' | 'ambiguous'
  ttsTagStyle: 'off' | 'gemini' | 'gemini38' | 'fish' | 'fish3'
  ttsTagPlacement: 'jev' | 'llm'
  tagLlmConnectionId: string
  tagLlmModel: string
  playbackBufferSegments: number
  concurrentGenerations: number
  rateLimitWaitSeconds: number
  ghostVoiceLifetime: number
  speakerLookback: number
  autoVoiceCasting: boolean
  autoPlayback: boolean
  autoPlaybackDelaySeconds: number
  speakerAssignmentDebug: boolean
  skipNarration: boolean
  defaultNarratorVoice: string
  defaultUserVoice: string
  lumiaOocVoice: string
  favoriteVoices: FavoriteVoice[]
  fishApiKey: string
  communityVoicePool: FavoriteVoice[]
  communityVoicePoolAt: string
  communityVoiceLanguage: string
  autoVoiceCastingPool: 'favorite' | 'community'
  /** Per-component token-reduction toggles; absent entries default to enabled (full reduction). */
  reductionComponents: ReductionComponentMap
}

function clampIntegerSetting(value: unknown, fallback: number, maximum: number): number {
  const numeric = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(numeric)) return fallback
  return Math.min(maximum, Math.max(1, Math.round(numeric)))
}

const VOICE_ICON = `
  <svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
    <path d="M5 10v4M9 7v10M13 4v16M17 8v8M21 10v4" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>
  </svg>
`

const MICROPHONE_ICON = `
  <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" xmlns="http://www.w3.org/2000/svg">
    <rect x="9" y="2" width="6" height="12" rx="3" stroke="currentColor" stroke-width="1.8"/>
    <path d="M5 11a7 7 0 0 0 14 0M12 18v4M9 22h6" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>
  </svg>
`

const STOP_ACTION_ICON = `<svg data-chat-voice-stop="true" viewBox="0 0 24 24" width="13" height="13" fill="currentColor" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="1"/></svg>`
const PLAY_TTS_ACTION_ICON = `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" aria-hidden="true"><path d="M11 5 6 9H3v6h3l5 4V5Z" fill="currentColor"/><path d="M15 9.5a4 4 0 0 1 0 5M18 7a7.5 7.5 0 0 1 0 10" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>`
const RENAME_ICON = `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" aria-hidden="true"><path d="M4 20h4l11-11-4-4L4 16v4Zm9.5-13.5 4 4" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>`

async function listAllTtsConnections(): Promise<TtsConnection[]> {
  const pageSize = 200
  const connections: TtsConnection[] = []
  let offset = 0
  while (true) {
    const response = await fetch(`/api/v1/tts-connections?limit=${pageSize}&offset=${offset}`, {
      credentials: 'same-origin',
      headers: { Accept: 'application/json' },
    })
    if (!response.ok) throw new Error(`Could not load TTS connections (${response.status}).`)
    const page = await response.json() as ConnectionPage
    const items = Array.isArray(page.data) ? page.data : []
    connections.push(...items)
    offset += items.length
    if (items.length === 0 || offset >= (page.total ?? items.length)) break
  }
  return connections
}

async function loadPlaybackPreferences(): Promise<PlaybackPreferences> {
  const response = await fetch('/api/v1/settings/voiceSettings', {
    credentials: 'same-origin',
    headers: { Accept: 'application/json' },
  })
  if (!response.ok) return {
    eventSounds: false,
    ambienceSounds: false,
    suggestMissingSounds: false,
    autoSoundLookup: false,
    soundStartupWaitSeconds: 0,
    eventSoundVolume: DEFAULT_EVENT_VOLUME,
    ambienceSoundVolume: DEFAULT_AMBIENCE_VOLUME,
    narratorVolume: 1,
    characterVolume: 1,
    globalSpeechVolume: 1,
    speechVolumes: {},
    speed: 1,
    globalSpeechSpeed: 0,
    speechSpeedOffsets: {},
    volume: 1,
    connectionId: '',
    saveGeneratedAudio: true,
    savedAudioLimit: DEFAULT_SAVED_AUDIO_LIMIT,
    skippedTrackerTags: '',
    explicitSpeakerTags: '',
    customSpeechMarkings: '',
    pronunciationRules: '',
    speakerParsingMode: 'ambiguous',
    ttsTagStyle: 'off',
    ttsTagPlacement: 'jev',
    tagLlmConnectionId: '',
    tagLlmModel: '',
    playbackBufferSegments: DEFAULT_PLAYBACK_BUFFER_SEGMENTS,
    concurrentGenerations: DEFAULT_CONCURRENT_GENERATIONS,
    rateLimitWaitSeconds: DEFAULT_RATE_LIMIT_WAIT_SECONDS,
    autoPlaybackDelaySeconds: 0,
    ghostVoiceLifetime: GHOST_VOICE_LIFETIME_MESSAGES,
    speakerLookback: DEFAULT_SPEAKER_LOOKBACK,
    ...readAutomaticVoicePreferences({}),
    speakerAssignmentDebug: false,
    skipNarration: false,
    defaultNarratorVoice: '',
    defaultUserVoice: '',
    lumiaOocVoice: '',
    favoriteVoices: [],
    fishApiKey: '',
    communityVoicePool: [],
    communityVoicePoolAt: '',
    communityVoiceLanguage: '',
    autoVoiceCastingPool: 'favorite',
    reductionComponents: { ...FULL_REDUCTION_COMPONENTS },
  }
  const row = await response.json() as { value?: Record<string, unknown> }
  const speed = typeof row.value?.ttsSpeed === 'number' ? row.value.ttsSpeed : 1
  const volume = typeof row.value?.ttsVolume === 'number' ? row.value.ttsVolume : 1
  const speakerParsingMode = row.value?.chatVoiceSpeakerParsingMode === 'off'
    ? 'off'
    : 'ambiguous'
  const savedTtsTagStyle = row.value?.chatVoiceTtsTagStyle
  const ttsTagStyle = savedTtsTagStyle === 'fish' ? 'fish3' : savedTtsTagStyle === 'gemini'
    || savedTtsTagStyle === 'gemini38'
    || savedTtsTagStyle === 'fish3'
    ? savedTtsTagStyle
    : 'off'
  const ttsTagPlacement = row.value?.chatVoiceTtsTagPlacement === 'llm' ? 'llm' : 'jev'
  return {
    eventSounds: row.value?.chatVoiceEventSounds === true,
    ambienceSounds: row.value?.chatVoiceAmbienceSounds === true,
    suggestMissingSounds: row.value?.chatVoiceSuggestMissingSounds === true,
    autoSoundLookup: row.value?.chatVoiceAutoSoundLookup === true,
    soundStartupWaitSeconds: Math.min(10, Math.max(0, Number.isFinite(Number(row.value?.chatVoiceSoundStartupWaitSeconds)) ? Number(row.value?.chatVoiceSoundStartupWaitSeconds) : 0)),
    eventSoundVolume: readSoundVolume(row.value?.chatVoiceEventSoundVolume, DEFAULT_EVENT_VOLUME),
    ambienceSoundVolume: readSoundVolume(row.value?.chatVoiceAmbienceSoundVolume, DEFAULT_AMBIENCE_VOLUME),
    narratorVolume: readSoundVolume(row.value?.chatVoiceNarratorVolume, 1),
    characterVolume: readSoundVolume(row.value?.chatVoiceCharacterVolume, 1),
    globalSpeechVolume: readSpeechVolume(row.value?.chatVoiceGlobalSpeechVolume),
    speechVolumes: readSpeechVolumes(row.value?.chatVoiceSpeechVolumes),
    speed: Math.min(4, Math.max(0.25, speed)),
    globalSpeechSpeed: readSpeechSpeedOffset(row.value?.chatVoiceGlobalSpeechSpeed),
    speechSpeedOffsets: readSpeechSpeedOffsets(row.value?.chatVoiceSpeechSpeedOffsets),
    volume: Math.min(1, Math.max(0, volume)),
    connectionId: globalTtsConnectionPreference(row.value ?? {}),
    saveGeneratedAudio: row.value?.chatVoiceSaveGeneratedAudio !== false,
    savedAudioLimit: clampSavedAudioLimit(row.value?.chatVoiceSavedAudioLimit),
    skippedTrackerTags: typeof row.value?.chatVoiceSkippedTrackerTags === 'string'
      ? row.value.chatVoiceSkippedTrackerTags.slice(0, 4_000)
      : '',
    explicitSpeakerTags: typeof row.value?.chatVoiceExplicitSpeakerTags === 'string' ? row.value.chatVoiceExplicitSpeakerTags.slice(0, 4_000) : '',
    customSpeechMarkings: typeof row.value?.chatVoiceCustomSpeechMarkings === 'string' ? row.value.chatVoiceCustomSpeechMarkings.slice(0, 4_000) : '',
    pronunciationRules: typeof row.value?.chatVoicePronunciationRules === 'string' ? row.value.chatVoicePronunciationRules.slice(0, 8_000) : '',
    speakerParsingMode,
    ttsTagStyle,
    ttsTagPlacement,
    tagLlmConnectionId: typeof row.value?.chatVoiceTagLlmConnectionId === 'string'
      ? row.value.chatVoiceTagLlmConnectionId.trim().slice(0, 128)
      : '',
    tagLlmModel: typeof row.value?.chatVoiceTagLlmModel === 'string'
      ? row.value.chatVoiceTagLlmModel.trim().slice(0, 256)
      : '',
    playbackBufferSegments: clampIntegerSetting(
      row.value?.chatVoicePlaybackBufferSegments,
      DEFAULT_PLAYBACK_BUFFER_SEGMENTS,
      MAX_PLAYBACK_BUFFER_SEGMENTS,
    ),
    concurrentGenerations: clampIntegerSetting(
      row.value?.chatVoiceConcurrentGenerations,
      DEFAULT_CONCURRENT_GENERATIONS,
      MAX_CONCURRENT_GENERATIONS,
    ),
    rateLimitWaitSeconds: clampIntegerSetting(
      row.value?.chatVoiceRateLimitWaitSeconds,
      DEFAULT_RATE_LIMIT_WAIT_SECONDS,
      MAX_RATE_LIMIT_WAIT_SECONDS,
    ),
    autoPlaybackDelaySeconds: readAutoplayDelaySeconds(row.value?.chatVoiceAutoPlaybackDelaySeconds),
    ghostVoiceLifetime: clampIntegerSetting(row.value?.chatVoiceGhostVoiceLifetime, GHOST_VOICE_LIFETIME_MESSAGES, 1000),
    speakerLookback: clampIntegerSetting(row.value?.chatVoiceSpeakerLookback, DEFAULT_SPEAKER_LOOKBACK, MAX_SPEAKER_LOOKBACK),
    ...readAutomaticVoicePreferences(row.value ?? {}),
    speakerAssignmentDebug: row.value?.chatVoiceSpeakerAssignmentDebug === true,
    skipNarration: row.value?.chatVoiceSkipNarration === true,
    defaultNarratorVoice: typeof row.value?.chatVoiceDefaultNarratorVoice === 'string'
      ? row.value.chatVoiceDefaultNarratorVoice.trim().slice(0, 512)
      : '',
    defaultUserVoice: typeof row.value?.chatVoiceDefaultUserVoice === 'string'
      ? row.value.chatVoiceDefaultUserVoice.trim().slice(0, 512)
      : '',
    lumiaOocVoice: typeof row.value?.chatVoiceLumiaOocVoice === 'string' ? row.value.chatVoiceLumiaOocVoice.trim().slice(0, 512) : '',
    favoriteVoices: readFavoriteVoices(row.value?.chatVoiceFavoriteVoices),
    fishApiKey: typeof row.value?.chatVoiceFishApiKey === 'string'
      ? row.value.chatVoiceFishApiKey.trim().slice(0, 512)
      : '',
    communityVoicePool: readFavoriteVoices(row.value?.chatVoiceCommunityVoicePool),
    communityVoicePoolAt: typeof row.value?.chatVoiceCommunityVoicePoolAt === 'string' ? row.value.chatVoiceCommunityVoicePoolAt.slice(0, 32) : '',
    communityVoiceLanguage: typeof row.value?.chatVoiceCommunityVoiceLanguage === 'string'
      ? row.value.chatVoiceCommunityVoiceLanguage.trim().slice(0, 32).toLowerCase()
      : '',
    autoVoiceCastingPool: row.value?.chatVoiceAutoCastPool === 'community' ? 'community' : 'favorite',
    reductionComponents: readReductionComponents(row.value?.chatVoiceReductionComponents),
  }
}

let voiceSettingsWriteQueue = Promise.resolve()

function updateVoiceSettings(
  update: (current: Record<string, unknown>) => Record<string, unknown>,
): Promise<void> {
  const task = voiceSettingsWriteQueue.then(async () => {
    const response = await fetch('/api/v1/settings/voiceSettings', {
      credentials: 'same-origin',
      headers: { Accept: 'application/json' },
    })
    if (!response.ok) throw new Error(`Could not load global voice settings (${response.status}).`)
    const row = await response.json() as { value?: Record<string, unknown> }
    const current = row.value && typeof row.value === 'object' ? row.value : {}
    const saved = await fetch('/api/v1/settings/voiceSettings', {
      method: 'PUT',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ value: update(current) }),
    })
    if (!saved.ok) throw new Error(`Could not save global voice settings (${saved.status}).`)
  })
  voiceSettingsWriteQueue = task.catch(() => undefined)
  return task
}

function saveGeneratedAudioPreference(enabled: boolean): Promise<void> {
  return updateVoiceSettings(current => ({
    ...current,
    chatVoiceSaveGeneratedAudio: enabled,
  }))
}

function saveGlobalTtsConnection(connectionId: string): Promise<void> {
  return updateVoiceSettings(current => ({ ...current, chatVoiceTtsConnectionId: connectionId.trim().slice(0, 128) }))
}

function saveGeneratedAudioLimit(limit: number): Promise<void> {
  return updateVoiceSettings(current => ({
    ...current,
    chatVoiceSavedAudioLimit: clampSavedAudioLimit(limit),
  }))
}

function saveSkippedTrackerTagsPreference(value: string): Promise<void> {
  return updateVoiceSettings(current => ({
    ...current,
    chatVoiceSkippedTrackerTags: value.slice(0, 4_000),
  }))
}

function saveLlmParsingPreferences(
  mode: 'off' | 'ambiguous',
): Promise<void> {
  return updateVoiceSettings(current => ({
    ...current,
    chatVoiceSpeakerParsingMode: mode,
  }))
}

function saveTtsTagPreferences(
  style: PlaybackPreferences['ttsTagStyle'],
  placement: 'jev' | 'llm',
  connectionId: string,
  model: string,
): Promise<void> {
  return updateVoiceSettings(current => ({
    ...current,
    chatVoiceTtsTagStyle: style,
    chatVoiceTtsTagPlacement: placement,
    chatVoiceTagLlmConnectionId: connectionId.trim().slice(0, 128),
    chatVoiceTagLlmModel: model.trim().slice(0, 256),
  }))
}

function saveAdvancedPlaybackPreferences(
  bufferSegments: number,
  concurrentGenerations: number,
  rateLimitWaitSeconds: number,
  speakerAssignmentDebug: boolean,
  ghostVoiceLifetime: number,
  autoVoiceCasting: boolean,
  autoPlayback: boolean,
  autoPlaybackDelaySeconds: number,
  speakerLookback: number,
  skipNarration: boolean,
  autoVoiceCastingPool: 'favorite' | 'community',
  reductionComponents: ReductionComponentMap,
): Promise<void> {
  return updateVoiceSettings(current => ({
    ...current,
    chatVoicePlaybackBufferSegments: clampIntegerSetting(
      bufferSegments,
      DEFAULT_PLAYBACK_BUFFER_SEGMENTS,
      MAX_PLAYBACK_BUFFER_SEGMENTS,
    ),
    chatVoiceConcurrentGenerations: clampIntegerSetting(
      concurrentGenerations,
      DEFAULT_CONCURRENT_GENERATIONS,
      MAX_CONCURRENT_GENERATIONS,
    ),
    chatVoiceRateLimitWaitSeconds: clampIntegerSetting(
      rateLimitWaitSeconds,
      DEFAULT_RATE_LIMIT_WAIT_SECONDS,
      MAX_RATE_LIMIT_WAIT_SECONDS,
    ),
    chatVoiceSpeakerAssignmentDebug: speakerAssignmentDebug,
    chatVoiceSkipNarration: skipNarration,
    chatVoiceAutoCasting: autoVoiceCasting,
    chatVoiceAutoPlayback: autoPlayback,
    chatVoiceAutoPlaybackDelaySeconds: readAutoplayDelaySeconds(autoPlaybackDelaySeconds),
    chatVoiceAutoCastPool: autoVoiceCastingPool,
    chatVoiceGhostVoiceLifetime: clampIntegerSetting(ghostVoiceLifetime, GHOST_VOICE_LIFETIME_MESSAGES, 1000),
    chatVoiceSpeakerLookback: clampIntegerSetting(speakerLookback, DEFAULT_SPEAKER_LOOKBACK, MAX_SPEAKER_LOOKBACK),
    chatVoiceReductionComponents: { ...readReductionComponents(reductionComponents) },
  }))
}

function saveDefaultRoleVoice(role: 'narrator' | 'user', voice: string): Promise<void> {
  const key = role === 'narrator'
    ? 'chatVoiceDefaultNarratorVoice'
    : 'chatVoiceDefaultUserVoice'
  return updateVoiceSettings((current) => {
    const next = { ...current }
    next[key] = voice.trim().slice(0, 512)
    return next
  })
}

async function deleteSavedAudioRecord(record: SavedAudioRecord): Promise<boolean> {
  const response = await fetch(
    `/api/v1/chats/${encodeURIComponent(record.chatId)}/messages/${encodeURIComponent(record.messageId)}/attachments/${encodeURIComponent(record.audioId)}`,
    { method: 'DELETE', credentials: 'same-origin', headers: { Accept: 'application/json' } },
  )
  return response.ok || response.status === 404
}

async function enforceSavedAudioRetention(nextRecord?: SavedAudioRecord): Promise<number> {
  let expired: SavedAudioRecord[] = []
  await updateVoiceSettings(current => {
    const limit = clampSavedAudioLimit(current.chatVoiceSavedAudioLimit)
    const history = nextRecord
      ? upsertSavedAudioRecord(readSavedAudioHistory(current.chatVoiceSavedAudioHistory), nextRecord)
      : readSavedAudioHistory(current.chatVoiceSavedAudioHistory)
    expired = expiredSavedAudioRecords(history, limit)
    return { ...current, chatVoiceSavedAudioHistory: history }
  })
  if (expired.length === 0) return 0

  const deletedAudioIds: string[] = []
  for (const record of expired) {
    if (await deleteSavedAudioRecord(record)) deletedAudioIds.push(record.audioId)
  }
  if (deletedAudioIds.length > 0) {
    const deleted = new Set(deletedAudioIds)
    await updateVoiceSettings(current => ({
      ...current,
      chatVoiceSavedAudioHistory: readSavedAudioHistory(current.chatVoiceSavedAudioHistory)
        .filter(record => !deleted.has(record.audioId)),
    }))
  }
  if (deletedAudioIds.length !== expired.length) {
    throw new Error('Some older recordings could not be removed; cleanup will retry after the next save.')
  }
  return deletedAudioIds.length
}

function abortableDelay(milliseconds: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(new DOMException('Playback stopped.', 'AbortError'))
  if (milliseconds <= 0) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const timer = window.setTimeout(() => {
      signal.removeEventListener('abort', abort)
      resolve()
    }, milliseconds)
    const abort = () => {
      window.clearTimeout(timer)
      reject(new DOMException('Playback stopped.', 'AbortError'))
    }
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
  })
}

function retryAfterMilliseconds(value: string | null): number | null {
  if (!value) return null
  const seconds = Number(value)
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1_000
  const timestamp = Date.parse(value)
  return Number.isFinite(timestamp) ? Math.max(0, timestamp - Date.now()) : null
}

function normalizedVoiceGain(
  buffer: AudioBuffer,
  voiceKey: string,
  profiles: Map<string, number>,
): number {
  let peak = 0
  let gatedSquareSum = 0
  let gatedSampleCount = 0
  let activeFrames = 0
  const channels = Array.from(
    { length: buffer.numberOfChannels },
    (_, channel) => buffer.getChannelData(channel),
  )
  for (let frame = 0; frame < buffer.length; frame += 1) {
    let framePeak = 0
    let frameSquareSum = 0
    for (const channel of channels) {
      const sample = channel[frame] ?? 0
      const magnitude = Math.abs(sample)
      framePeak = Math.max(framePeak, magnitude)
      peak = Math.max(peak, magnitude)
      frameSquareSum += sample * sample
    }
    if (framePeak < NORMALIZATION_SILENCE_GATE) continue
    activeFrames += 1
    gatedSquareSum += frameSquareSum
    gatedSampleCount += channels.length
  }

  const measuredRms = gatedSampleCount > 0 ? Math.sqrt(gatedSquareSum / gatedSampleCount) : 0
  const substantial = buffer.duration >= NORMALIZATION_MIN_DURATION_SECONDS
    && activeFrames >= buffer.sampleRate * NORMALIZATION_MIN_ACTIVE_SECONDS
    && measuredRms > 0
  const previousRms = profiles.get(voiceKey)
  if (substantial) {
    profiles.set(
      voiceKey,
      previousRms === undefined
        ? measuredRms
        : previousRms * NORMALIZATION_PROFILE_WEIGHT + measuredRms * (1 - NORMALIZATION_PROFILE_WEIGHT),
    )
  }

  const referenceRms = profiles.get(voiceKey)
  let gain = referenceRms === undefined
    ? 1
    : Math.min(NORMALIZATION_MAX_GAIN, Math.max(NORMALIZATION_MIN_GAIN, NORMALIZATION_TARGET_RMS / referenceRms))
  if (peak > 0) gain = Math.min(gain, NORMALIZATION_PEAK_CEILING / peak)
  return Math.max(0, gain)
}

function activePacerWindowLimit(pacer: SynthesisPacer, now: number): number | null {
  const limit = activeRequestWindowLimit(pacer.windowRequestLimit, pacer.windowLimitExpiresAt, now)
  if (limit === null && pacer.windowRequestLimit !== null) {
    pacer.windowRequestLimit = null
    pacer.windowLimitExpiresAt = 0
  }
  return limit
}

async function waitForSynthesisSlot(pacer: SynthesisPacer, signal: AbortSignal): Promise<void> {
  const turn = pacer.startQueue.then(async () => {
    while (true) {
      const now = Date.now()
      pacer.recentStarts = pacer.recentStarts.filter(start => start > now - SYNTHESIS_REQUEST_WINDOW_MS)
      const windowLimit = activePacerWindowLimit(pacer, now)
      const windowDelay = windowLimit === null ? 0 : rollingRequestWindowDelay(
        pacer.recentStarts,
        now,
        windowLimit,
        SYNTHESIS_REQUEST_WINDOW_MS,
      )
      const delay = Math.max(0, pacer.nextStartAt - now, windowDelay)
      await abortableDelay(delay, signal)
      const readyAt = Date.now()
      if (readyAt < pacer.nextStartAt) continue
      const readyWindowLimit = activePacerWindowLimit(pacer, readyAt)
      if (readyWindowLimit !== null && rollingRequestWindowDelay(
        pacer.recentStarts,
        readyAt,
        readyWindowLimit,
        SYNTHESIS_REQUEST_WINDOW_MS,
      ) > 0) continue
      pacer.recentStarts.push(readyAt)
      pacer.nextStartAt = readyAt + MIN_SYNTHESIS_START_INTERVAL_MS
      return
    }
  })
  pacer.startQueue = turn.catch(() => undefined)
  await turn
}

async function acquireRateLimitRecoverySlot(
  budget: RateLimitBudget,
  signal: AbortSignal,
): Promise<() => void> {
  if (!budget.recovering) return () => undefined
  let releaseSlot!: () => void
  const slot = new Promise<void>((resolve) => { releaseSlot = resolve })
  const previous = budget.recoveryTail
  budget.recoveryTail = previous.catch(() => undefined).then(() => slot)
  try {
    await new Promise<void>((resolve, reject) => {
      const abort = () => reject(new DOMException('Playback stopped.', 'AbortError'))
      if (signal.aborted) {
        abort()
        return
      }
      signal.addEventListener('abort', abort, { once: true })
      void previous.catch(() => undefined).then(() => {
        signal.removeEventListener('abort', abort)
        resolve()
      })
    })
  } catch (error) {
    releaseSlot()
    throw error
  }
  if (signal.aborted) {
    releaseSlot()
    throw new DOMException('Playback stopped.', 'AbortError')
  }
  let released = false
  return () => {
    if (released) return
    released = true
    releaseSlot()
  }
}

async function synthesizeVoiceSegment(
  connectionId: string,
  text: string,
  voice: string,
  speed: number,
  signal: AbortSignal,
  pacer: SynthesisPacer,
  rateLimitBudget: RateLimitBudget,
  voiceGate: ConnectionVoiceGate | null,
  onRateLimit: (delayMs: number, cumulativeWaitMs: number) => void,
  onAttemptTiming?: (timing: { attempt: number; recoveryMs: number; voiceGateMs: number; pacingMs: number; responseMs: number; bodyMs: number; status: number }) => void,
): Promise<SynthesizedVoiceSegment> {
  let attempt = 0
  while (true) {
    attempt++
    const recoveryStarted = Date.now()
    const releaseRecovery = await acquireRateLimitRecoverySlot(rateLimitBudget, signal)
    const recoveryMs = Date.now() - recoveryStarted
    let releaseVoice: (() => void) | null = null
    let response: Response
    let audioData: ArrayBuffer | null = null
    try {
      const voiceGateStarted = Date.now()
      releaseVoice = voiceGate ? await voiceGate.acquire(voice, signal) : null
      const voiceGateMs = Date.now() - voiceGateStarted
      const pacingStarted = Date.now()
      await waitForSynthesisSlot(pacer, signal)
      const pacingMs = Date.now() - pacingStarted
      const requestStarted = Date.now()
      response = await fetch('/api/v1/tts/synthesize', {
        method: 'POST',
        credentials: 'same-origin',
        signal,
        headers: { 'Content-Type': 'application/json', Accept: 'audio/*' },
        body: JSON.stringify({
          connectionId,
          text: expandSpokenTitles(text),
          voice: voice || undefined,
          parameters: { speed },
        }),
      })
      const responseMs = Date.now() - requestStarted
      const bodyStarted = Date.now()
      if (response.ok) audioData = await response.arrayBuffer()
      onAttemptTiming?.({ attempt, recoveryMs, voiceGateMs, pacingMs, responseMs, bodyMs: Date.now() - bodyStarted, status: response.status })
    } finally {
      releaseVoice?.()
      releaseRecovery()
    }
    if (response.ok) {
      if (!rateLimitBudget.recovering) rateLimitBudget.consecutiveResponses = 0
      return {
        data: audioData!,
        mime: response.headers.get('content-type') || 'audio/mpeg',
        fingerprint: fingerprintAudio(audioData!),
      }
    }
    const detail = await response.text().catch(() => '')
    if (isTtsRateLimited(response.status, detail)) {
      rateLimitBudget.recovering = true
      const now = Date.now()
      const reducedLimit = reducedRequestWindowLimit(
        activePacerWindowLimit(pacer, now) ?? DEFAULT_SYNTHESIS_REQUESTS_PER_WINDOW,
        MIN_SYNTHESIS_REQUESTS_PER_WINDOW,
      )
      pacer.windowRequestLimit = reducedLimit
      pacer.windowLimitExpiresAt = now + SYNTHESIS_REQUEST_WINDOW_MS
      const rollingDelay = rollingRequestWindowDelay(
        pacer.recentStarts,
        now,
        reducedLimit,
        SYNTHESIS_REQUEST_WINDOW_MS,
      )
      const requestedDelay = Math.max(
        retryAfterMilliseconds(response.headers.get('Retry-After')) ?? 0,
        Math.min(15_000, 2_000 * (2 ** rateLimitBudget.consecutiveResponses)),
        rollingDelay,
      )
      rateLimitBudget.consecutiveResponses += 1
      const currentBlockEnd = Math.max(now, rateLimitBudget.blockedUntil)
      const desiredBlockEnd = now + requestedDelay
      const requestedExtension = Math.max(0, desiredBlockEnd - currentBlockEnd)
      const remainingBudget = rateLimitBudget.maximumWaitMs - rateLimitBudget.cumulativeWaitMs
      if (remainingBudget <= 0 && requestedExtension > 0) {
        throw new Error('TTS rate limiting reached the configured wait limit. Try playback again in a moment.')
      }
      const addedWait = Math.min(requestedExtension, Math.max(0, remainingBudget))
      rateLimitBudget.cumulativeWaitMs += addedWait
      rateLimitBudget.blockedUntil = currentBlockEnd + addedWait
      const retryDelay = Math.max(0, rateLimitBudget.blockedUntil - now)
      pacer.nextStartAt = Math.max(pacer.nextStartAt, rateLimitBudget.blockedUntil)
      onRateLimit(retryDelay, rateLimitBudget.cumulativeWaitMs)
      continue
    }
    throw new Error(detail || `TTS synthesis failed (${response.status}).`)
  }
}

async function saveMessageAudio(
  chatId: string,
  messageId: string,
  swipeId: number | undefined,
  segments: SynthesizedVoiceSegment[],
  signal: AbortSignal,
): Promise<SavedMessageAudioResult> {
  const form = new FormData()
  form.append('chatId', chatId)
  form.append('messageId', messageId)
  if (!Number.isInteger(swipeId) || (swipeId ?? -1) < 0) throw new Error('Cannot safely save audio: the target swipe ID is unavailable.')
  form.append('swipeId', String(swipeId))
  segments.forEach((segment, index) => {
    const blob = new Blob([segment.data], { type: segment.mime || 'audio/mpeg' })
    form.append('segment', blob, `seg-${String(index).padStart(4, '0')}`)
  })
  const response = await fetch('/api/v1/tts/save-message-audio', {
    method: 'POST',
    credentials: 'same-origin',
    signal,
    body: form,
  })
  const responseText = await response.text()
  if (!response.ok) {
    let body: { error?: string } | null = null
    try { body = JSON.parse(responseText) as { error?: string } } catch { /* non-JSON server error */ }
    throw new Error(body?.error || `Could not save generated audio (${response.status}).`)
  }

  let result: SavedMessageAudioResult
  try {
    result = JSON.parse(responseText) as SavedMessageAudioResult
  } catch {
    throw new Error('Lumiverse returned an invalid response after saving generated audio.')
  }
  if (typeof swipeId !== 'number' || !savedAudioMatchesSwipe(result, messageId, swipeId)) {
    const error = new Error('Lumiverse did not confirm the generated audio attachment on the requested swipe.')
    error.name = 'AudioSaveVerificationError'
    throw error
  }
  return result
}

/** Force the host TTS parser to route only quoted text to character voices. */
async function ensureQuotationRouting(): Promise<void> {
  await updateVoiceSettings(current => {
    const currentRules = current.speechDetectionRules && typeof current.speechDetectionRules === 'object'
      ? current.speechDetectionRules as Record<string, unknown>
      : {}
    return {
      ...current,
      speechDetectionRules: {
        ...currentRules,
        quoted: 'speech',
        undecorated: 'narration',
        asterisked: 'narration',
      },
    }
  })
}

export function setup(ctx: SpindleFrontendContext) {
  const removeStyle = ctx.dom.addStyle(`
    .chat-voice-panel { display:flex; flex-direction:column; gap:16px; padding:16px; }
    .chat-voice-context, .chat-voice-hint, .chat-voice-status {
      color:var(--lumiverse-text-muted); font-size:12px; line-height:1.45;
    }
    .chat-voice-context { min-height:18px; }
    .chat-voice-field { display:flex; flex-direction:column; gap:7px; }
    .chat-voice-scan-row { display:grid; grid-template-columns:minmax(0, 1fr) auto; gap:8px; align-items:center; }
    .chat-voice-scan-button {
      min-height:36px; padding:0 14px; border:1px solid var(--lumiverse-border);
      border-radius:var(--lumiverse-radius); background:var(--lumiverse-accent, #7c6df2);
      color:#fff; font:inherit; font-size:12px; font-weight:700; cursor:pointer;
    }
    .chat-voice-scan-button:hover:not(:disabled) { filter:brightness(1.08); }
    .chat-voice-scan-button:disabled { cursor:not-allowed; opacity:.5; }
    .chat-voice-label { color:var(--lumiverse-text); font-size:12px; font-weight:600; }
    .chat-voice-role-heading { display:flex; align-items:center; justify-content:space-between; gap:10px; }
    .chat-voice-role-default {
      display:flex; align-items:center; gap:5px; color:var(--lumiverse-text-muted);
      font-size:11px; font-weight:400; cursor:pointer;
    }
    .chat-voice-role-default input { margin:0; accent-color:var(--lumiverse-accent, #7c6df2); }
    .chat-voice-role-default:has(input:disabled) { cursor:not-allowed; opacity:.55; }
    .chat-voice-toggle {
      display:flex; align-items:flex-start; gap:9px; color:var(--lumiverse-text); font-size:12px;
      cursor:pointer;
    }
    .chat-voice-toggle input { margin:2px 0 0; accent-color:var(--lumiverse-accent, #7c6df2); }
    .chat-voice-toggle-copy { display:flex; flex-direction:column; gap:2px; }
    .chat-voice-toggle-hint { color:var(--lumiverse-text-muted); font-size:11px; line-height:1.4; }
    .chat-voice-debug-output {
      width:100%; min-height:220px; box-sizing:border-box; resize:vertical; padding:9px 10px;
      border:1px solid var(--lumiverse-border); border-radius:var(--lumiverse-radius);
      background:var(--lumiverse-fill-subtle); color:var(--lumiverse-text); font:11px/1.45 monospace;
      white-space:pre; overflow:auto;
    }
    .chat-voice-debug-output[hidden] { display:none; }
    .chat-voice-storage { display:flex; flex-direction:column; gap:9px; }
    .chat-voice-retention { display:flex; align-items:center; justify-content:space-between; gap:12px; }
    .chat-voice-retention-copy { color:var(--lumiverse-text-muted); font-size:11px; line-height:1.4; }
    .chat-voice-retention-input {
      width:82px; min-height:34px; box-sizing:border-box; padding:6px 9px;
      border:1px solid var(--lumiverse-border); border-radius:var(--lumiverse-radius);
      background:var(--lumiverse-fill-subtle); color:var(--lumiverse-text); font:inherit;
    }
    .chat-voice-section-title {
      margin:2px 0 0; color:var(--lumiverse-text); font-size:13px; font-weight:700;
    }
    .chat-voice-character-list, .chat-voice-favorite-list {
      display:flex; flex-direction:column; gap:10px; max-height:320px; overflow-y:auto;
      box-sizing:border-box; padding:9px; border:1px solid var(--lumiverse-border);
      border-radius:var(--lumiverse-radius); background:var(--lumiverse-fill-subtle);
    }
    .chat-voice-character {
      display:flex; flex-direction:column; gap:7px; padding:11px;
      border:1px solid var(--lumiverse-border); border-radius:var(--lumiverse-radius);
      background:var(--lumiverse-fill-subtle);
    }
    .chat-voice-character-temporary { border:1px dashed #e05b5b; }
    .chat-voice-character-heading { display:flex; justify-content:space-between; gap:8px; align-items:baseline; }
    .chat-voice-character-title { display:flex; align-items:center; gap:6px; min-width:0; }
    .chat-voice-cast-preview { display:inline-flex; flex:none; align-items:center; justify-content:center; width:24px; height:24px; padding:3px; border:1px solid var(--lumiverse-border); border-radius:6px; background:var(--lumiverse-fill-subtle); color:var(--lumiverse-text); cursor:pointer; }
    .chat-voice-cast-preview svg { width:100%; height:100%; }
    .chat-voice-favorite-picker { position:relative; width:100%; }
    .chat-voice-favorite-picker summary { display:flex; align-items:center; justify-content:space-between; cursor:pointer; list-style:none; }
    .chat-voice-favorite-picker summary::-webkit-details-marker { display:none; }
    .chat-voice-favorite-picker summary::after { content:'\u2304'; font-size:16px; }
    .chat-voice-favorite-picker[aria-disabled="true"] summary { opacity:.55; cursor:not-allowed; }
    .chat-voice-favorite-options { max-height:240px; overflow:auto; border:1px solid var(--lumiverse-border); border-radius:var(--lumiverse-radius); background:var(--lumiverse-bg-secondary, #222); }
    .chat-voice-favorite-category { padding:7px 9px 3px; color:var(--lumiverse-text-muted); font-size:11px; font-weight:700; }
    .chat-voice-favorite-option { display:flex; align-items:center; gap:4px; padding:2px 4px; }
    .chat-voice-favorite-option:hover, .chat-voice-favorite-option:focus-within { background:var(--lumiverse-fill-subtle); }
    .chat-voice-favorite-option-name { flex:1; min-width:0; border:0; background:transparent; color:var(--lumiverse-text); font:inherit; font-size:12px; text-align:left; padding:7px; cursor:pointer; overflow-wrap:anywhere; }
    .chat-voice-favorite-option .chat-voice-cast-preview { opacity:0; pointer-events:none; }
    .chat-voice-favorite-option:hover .chat-voice-cast-preview, .chat-voice-favorite-option:focus-within .chat-voice-cast-preview { opacity:1; pointer-events:auto; }
    @media (hover:none) { .chat-voice-favorite-option .chat-voice-cast-preview { opacity:1; pointer-events:auto; } }
    .chat-voice-character-meta { display:flex; align-items:center; gap:6px; }
    .chat-voice-character-name { color:var(--lumiverse-text); font-size:12px; font-weight:600; }
    .chat-voice-character-count { color:var(--lumiverse-text-muted); font-size:11px; white-space:nowrap; }
    .chat-voice-speaker-tuning { border-top:1px solid var(--lumiverse-border); padding-top:6px; }
    .chat-voice-speaker-tuning-summary {
      display:flex; align-items:center; justify-content:space-between; gap:8px;
      cursor:pointer; list-style:none; color:var(--lumiverse-text-muted);
      font-size:11px; font-weight:600; padding:2px 0;
    }
    .chat-voice-speaker-tuning-summary::-webkit-details-marker { display:none; }
    .chat-voice-speaker-tuning-summary::after { content:'>'; transform:rotate(90deg); transition:transform .15s ease; }
    .chat-voice-speaker-tuning[open] > .chat-voice-speaker-tuning-summary::after { transform:rotate(-90deg); }
    .chat-voice-speaker-tuning-summary:focus-visible { outline:2px solid var(--lumiverse-accent, #7a68f4); outline-offset:2px; }
    .chat-voice-speaker-tuning-body { display:flex; flex-direction:column; gap:7px; padding-top:7px; }
    .chat-voice-selected-voice { width:100%; min-height:36px; padding:7px 9px; text-align:left;
      border:1px solid var(--lumiverse-border); border-radius:var(--lumiverse-radius);
      background:var(--lumiverse-fill-subtle); color:var(--lumiverse-text); font:inherit; font-size:12px;
      cursor:text; overflow-wrap:anywhere; }
    .chat-voice-empty {
      padding:12px; text-align:center; color:var(--lumiverse-text-muted); font-size:12px;
      border:1px dashed var(--lumiverse-border); border-radius:var(--lumiverse-radius);
    }
    .chat-voice-add-row { display:grid; grid-template-columns:minmax(0, 1fr) auto; gap:8px; }
    .chat-voice-favorites { display:flex; flex-direction:column; gap:8px; }
    .chat-voice-favorite-form { display:grid; grid-template-columns:1fr 1fr; gap:8px; padding:12px; border:1px solid var(--lumiverse-border); border-radius:var(--lumiverse-radius); background:var(--lumiverse-fill-subtle); box-sizing:border-box; }
    .chat-voice-favorite-form input, .chat-voice-rename-input, .chat-voice-favorite-select, .chat-voice-favorite-form select {
      min-width:0; width:100%; box-sizing:border-box; min-height:36px; padding:7px 9px;
      border:1px solid var(--lumiverse-border); border-radius:var(--lumiverse-radius);
      background:var(--lumiverse-bg-secondary, #222); color:var(--lumiverse-text); font:inherit; font-size:12px;
    }
    .chat-voice-favorite-span { grid-column: 1 / -1; }
    .chat-voice-favorite-add { grid-column: 1 / -1; justify-self: center; min-width: 168px; min-height: 42px; padding: 10px 28px; font-size: 13px; }
    .chat-voice-favorite-row { display:flex; flex-wrap:wrap; align-items:center; gap:8px;
      padding:8px; border:1px solid var(--lumiverse-border); border-radius:var(--lumiverse-radius); }
    .chat-voice-favorite-edit { flex:1 0 100%; display:flex; flex-wrap:wrap; gap:6px; }
    .chat-voice-favorite-edit[hidden] { display:none; }
    .chat-voice-favorite-edit input, .chat-voice-favorite-edit textarea { box-sizing:border-box; width:100%; min-width:0; padding:7px 9px; border:1px solid var(--lumiverse-border); border-radius:var(--lumiverse-radius); background:var(--lumiverse-bg-secondary, #222); color:var(--lumiverse-text); font:inherit; font-size:12px; }
    .chat-voice-favorite-edit textarea { min-height:72px; resize:vertical; }
    .chat-voice-favorite-copy { flex:1 1 100px; min-width:0; overflow-wrap:anywhere; color:var(--lumiverse-text); font-size:12px; }
    .chat-voice-favorite-copy small { display:block; color:var(--lumiverse-text-muted); }
    .chat-voice-favorite-basics { flex:1 0 100%; display:flex; flex-wrap:wrap; gap:8px; align-items:flex-end; }
    .chat-voice-favorite-basic { display:flex; flex-direction:column; gap:2px; flex:1 1 110px; min-width:0; }
    .chat-voice-favorite-basic > span { color:var(--lumiverse-text-muted); font-size:11px; font-weight:700; letter-spacing:.04em; text-transform:uppercase; }
    .chat-voice-favorite-basic select { min-width:0; width:100%; box-sizing:border-box; min-height:32px; padding:5px 7px; border:1px solid var(--lumiverse-border); border-radius:var(--lumiverse-radius); background:var(--lumiverse-bg-secondary, #222); color:var(--lumiverse-text); font:inherit; font-size:12px; }
    .chat-voice-favorite-details { flex:1 0 100%; display:flex; flex-direction:column; gap:10px; border-top:1px solid var(--lumiverse-border); padding-top:8px; }
    .chat-voice-favorite-details[hidden] { display:none; }
    .chat-voice-favorite-details input { min-width:0; width:100%; box-sizing:border-box; min-height:34px; padding:6px 9px; border:1px solid var(--lumiverse-border); border-radius:var(--lumiverse-radius); background:var(--lumiverse-bg-secondary, #222); color:var(--lumiverse-text); font:inherit; font-size:12px; }
    .chat-voice-preview-button { min-height:28px; padding:0 8px; border:1px solid var(--lumiverse-border);
      border-radius:6px; background:var(--lumiverse-fill-subtle); color:var(--lumiverse-text); font:inherit; font-size:11px; cursor:pointer; }
    .chat-voice-add-button, .chat-voice-rename-button, .chat-voice-delete-button {
      border:1px solid var(--lumiverse-border); border-radius:6px; background:var(--lumiverse-fill-subtle);
      color:var(--lumiverse-text); font:inherit; cursor:pointer;
    }
    .chat-voice-add-button { min-width:58px; padding:0 12px; font-size:12px; font-weight:600; }
    .chat-voice-rename-button, .chat-voice-delete-button {
      display:inline-flex; align-items:center; justify-content:center; width:24px; height:24px; padding:0;
    }
    .chat-voice-delete-button { font-size:16px; line-height:1; }
    .chat-voice-add-button:disabled, .chat-voice-rename-button:disabled, .chat-voice-delete-button:disabled {
      opacity:.5; cursor:not-allowed;
    }
    .chat-voice-status { min-height:18px; }
    .chat-voice-status[data-state="saved"] { color:var(--lumiverse-success, #65b97a); }
    .chat-voice-status[data-state="error"] { color:var(--lumiverse-danger, #ef6464); }
    .chat-voice-advanced-section { border-top:1px solid var(--lumiverse-border); padding-top:12px; }
    .chat-voice-advanced-summary {
      display:flex; align-items:center; justify-content:space-between; cursor:pointer;
      font-weight:700; list-style:none; user-select:none;
    }
    .chat-voice-advanced-summary::-webkit-details-marker { display:none; }
    .chat-voice-advanced-summary::after { content:'›'; color:var(--lumiverse-text-muted); transform:rotate(90deg); }
    .chat-voice-advanced-section[open] .chat-voice-advanced-summary::after { transform:rotate(-90deg); }
    .chat-voice-advanced { display:flex; flex-direction:column; gap:12px; padding-top:16px; }
    .chat-voice-primary-section { border:1px solid var(--lumiverse-border); border-radius:var(--lumiverse-radius, 8px); overflow:hidden; }
    .chat-voice-primary-summary { position:relative; display:flex; align-items:center; justify-content:center; min-height:48px; padding:0 36px; text-align:center;
      color:var(--lumiverse-text-primary, var(--lumiverse-text)); background:var(--lumiverse-fill-subtle); font-size:15px; font-weight:700;
      cursor:pointer; list-style:none; user-select:none; }
    .chat-voice-primary-summary::-webkit-details-marker { display:none; }
    .chat-voice-primary-summary::after { content:'›'; position:absolute; right:14px; color:var(--lumiverse-text-muted); font-size:20px; transform:rotate(90deg); }
    .chat-voice-primary-section[open] > .chat-voice-primary-summary::after { transform:rotate(-90deg); }
    .chat-voice-primary-summary:focus-visible { outline:2px solid var(--lumiverse-accent, #7a68f4); outline-offset:-2px; }
    .chat-voice-primary-body { display:flex; flex-direction:column; gap:12px; padding:14px; min-width:0; }
    details.chat-voice-field { display:block; }
    details.chat-voice-field[open] > .chat-voice-collapsible-label { margin-bottom:7px; }
    .chat-voice-collapsible-label { cursor:pointer; user-select:none; }
    .chat-voice-collapsible-label:focus-visible { outline:2px solid var(--lumiverse-accent, #7a68f4); outline-offset:2px; }
    .chat-voice-number-input {
      box-sizing:border-box; width:100%; min-height:36px; padding:7px 10px;
      border:1px solid var(--lumiverse-border); border-radius:var(--lumiverse-radius);
      background:var(--lumiverse-bg-secondary, transparent); color:var(--lumiverse-text-primary); font:inherit;
    }
    .chat-voice-debug-actions { display:flex; gap:8px; }
    .chat-voice-copy-report-button {
      min-height:30px; padding:0 12px; border:1px solid var(--lumiverse-border);
      border-radius:6px; background:var(--lumiverse-fill-subtle); color:var(--lumiverse-text);
      font:inherit; font-size:12px; font-weight:600; cursor:pointer;
    }
    .chat-voice-copy-report-button:hover:not(:disabled) { filter:brightness(1.08); }
    .chat-voice-copy-report-button:disabled { cursor:not-allowed; opacity:.5; }
    .chat-voice-voices-tabs { display:flex; gap:4px; }
    .chat-voice-voices-tabs[hidden], .chat-voice-favorites[hidden], .chat-voice-community[hidden] { display:none; }
    .chat-voice-advanced[hidden] { display:none; }
    .chat-voice-voices-tab { flex:1; min-height:36px; padding:7px 10px; border:1px solid var(--lumiverse-border);
      border-radius:var(--lumiverse-radius); background:var(--lumiverse-fill-subtle); color:var(--lumiverse-text);
      font:inherit; font-size:12px; font-weight:600; cursor:pointer; }
    .chat-voice-voices-tab[aria-selected="true"] { background:var(--lumiverse-accent, #7a68f4); color:#fff; }
    .chat-voice-community { display:flex; flex-direction:column; gap:8px; }
    .chat-voice-community-toolbar { display:grid; grid-template-columns:minmax(0, 2fr) minmax(0, 1fr) auto; gap:8px; }
    .chat-voice-community-toolbar input, .chat-voice-community-toolbar select {
      min-width:0; width:100%; box-sizing:border-box; min-height:36px; padding:7px 9px;
      border:1px solid var(--lumiverse-border); border-radius:var(--lumiverse-radius);
      background:var(--lumiverse-bg-secondary, #222); color:var(--lumiverse-text); font:inherit; font-size:12px;
    }
    .chat-voice-community-subtoolbar { display:grid; grid-template-columns:minmax(0, 1fr) minmax(0, 1fr) auto auto; gap:8px; align-items:center; }
    .chat-voice-community-subtoolbar input, .chat-voice-community-subtoolbar select {
      min-width:0; width:100%; box-sizing:border-box; min-height:36px; padding:7px 9px;
      border:1px solid var(--lumiverse-border); border-radius:var(--lumiverse-radius);
      background:var(--lumiverse-bg-secondary, #222); color:var(--lumiverse-text); font:inherit; font-size:12px;
    }
    .chat-voice-community-row { display:flex; flex-wrap:wrap; align-items:center; gap:8px;
      padding:8px; border:1px solid var(--lumiverse-border); border-radius:var(--lumiverse-radius); }
    .chat-voice-community-copy { flex:1 1 220px; min-width:0; overflow-wrap:anywhere; color:var(--lumiverse-text); font-size:12px; }
    .chat-voice-community-copy small { display:block; color:var(--lumiverse-text-muted); }
    .chat-voice-community-stats { color:var(--lumiverse-text-muted); font-size:11px; white-space:nowrap; }
    .chat-voice-pool-row { display:grid; grid-template-columns:minmax(0, 1fr) auto; gap:8px; align-items:center; }
    .chat-voice-pool-refresh-row { display:flex; align-items:center; flex-wrap:wrap; gap:8px; }
    .chat-voice-pool-language-row { display:grid; grid-template-columns:auto minmax(0, 1fr); gap:8px; align-items:center; }
    .chat-voice-pool-language-row .chat-voice-toggle-hint { grid-column: 1 / -1; }
    .chat-voice-key-row { display:flex; flex-wrap:wrap; gap:8px; align-items:center; }
    .chat-voice-key-row > span:first-child { flex:1 0 100%; }
    .chat-voice-key-row input { flex:1 0 100%; min-width:0; box-sizing:border-box; min-height:34px; padding:6px 9px; border:1px solid var(--lumiverse-border); border-radius:var(--lumiverse-radius); background:var(--lumiverse-bg-secondary, #222); color:var(--lumiverse-text); font:inherit; font-size:12px; }
    .chat-voice-key-row .chat-voice-toggle-hint { flex:1 0 100%; }
    .chat-voice-filter-panel { display:flex; flex-direction:column; gap:10px; }
    .chat-voice-filter-panel[hidden] { display:none; }
    .chat-voice-filter-group { display:flex; flex-direction:column; gap:6px; }
    .chat-voice-filter-title { color:var(--lumiverse-text-muted); font-size:11px; font-weight:700; letter-spacing:.04em; text-transform:uppercase; }
    .chat-voice-filter-chips { display:flex; flex-wrap:wrap; gap:6px; }
    .chat-voice-filter-chip { border-radius:999px !important; font-size:11px !important; }
    .chat-voice-filter-chip[aria-pressed="true"] { background:var(--lumiverse-accent, #7a68f4); color:#fff; }
    .chat-voice-expand-more { border:0; background:transparent; color:var(--lumiverse-text-muted); font:inherit; font-size:11px; cursor:pointer; align-self:flex-start; }
    .chat-voice-community-pager { display:flex; align-items:center; gap:8px; }
    .chat-voice-community-pager .chat-voice-add-button { min-width:48px; }
    @media (max-width: 560px) {
      .chat-voice-favorite-form { grid-template-columns: minmax(0, 1fr); }
      .chat-voice-community-toolbar { grid-template-columns: minmax(0, 1fr) minmax(0, auto); }
      .chat-voice-community-toolbar .chat-voice-add-button { grid-column: 1 / -1; }
      .chat-voice-community-subtoolbar { grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); }
      .chat-voice-community-stats { white-space: normal; overflow-wrap: anywhere; }
    }
    .chat-voice-pool-row select {
      min-width:0; min-height:36px; padding:7px 9px; border:1px solid var(--lumiverse-border);
      border-radius:var(--lumiverse-radius); background:var(--lumiverse-bg-secondary, #222); color:var(--lumiverse-text); font:inherit; font-size:12px;
    }
  `)

  const tab = ctx.ui.registerDrawerTab({
    id: 'chat-voice',
    title: 'Chat Voice',
    shortName: 'Voice',
    headerTitle: 'Chat Voice',
    description: 'Assign one TTS connection and individual voices to detected chat characters',
    keywords: ['tts', 'speech', 'narrator', 'characters', 'custom voice'],
    iconSvg: VOICE_ICON,
  })
  const hostDocument = tab.root.ownerDocument
  const hostWindow = hostDocument.defaultView ?? window
  const autoplayIndicatorStyle = hostDocument.createElement('style')
  autoplayIndicatorStyle.textContent = `button[data-chat-voice-autoplay="true"] { color: #a89bff !important; background-color: rgba(122, 104, 244, .2) !important; box-shadow: inset 0 0 0 1px rgba(168, 155, 255, .8), 0 0 8px rgba(122, 104, 244, .35) !important; border-radius: 6px; }`
  hostDocument.head.appendChild(autoplayIndicatorStyle)

  const panel = document.createElement('div')
  panel.className = 'chat-voice-panel'
  const context = document.createElement('div')
  context.className = 'chat-voice-context'
  context.textContent = 'Open a chat to configure its voices.'

  function createField(labelText: string) {
    const field = document.createElement('div')
    field.className = 'chat-voice-field'
    const label = document.createElement('div')
    label.className = 'chat-voice-label'
    label.textContent = labelText
    const slot = document.createElement('div')
    field.append(label, slot)
    return { field, label, slot }
  }

  function createCollapsibleField(labelText: string) {
    const field = document.createElement('details')
    field.className = 'chat-voice-field'
    const label = document.createElement('summary')
    label.className = 'chat-voice-label chat-voice-collapsible-label'
    label.textContent = labelText
    const slot = document.createElement('div')
    field.append(label, slot)
    return { field, label, slot }
  }

  const connectionField = createField('TTS connection (global)')
  const saveAudioField = createField('Audio storage')
  saveAudioField.slot.className = 'chat-voice-storage'
  const saveAudioLabel = document.createElement('label')
  saveAudioLabel.className = 'chat-voice-toggle'
  const saveAudioToggle = document.createElement('input')
  saveAudioToggle.type = 'checkbox'
  saveAudioToggle.checked = true
  saveAudioToggle.setAttribute('aria-label', 'Save generated audio to messages')
  const saveAudioCopy = document.createElement('span')
  saveAudioCopy.className = 'chat-voice-toggle-copy'
  const saveAudioText = document.createElement('span')
  saveAudioText.textContent = 'Save generated audio'
  const saveAudioHint = document.createElement('span')
  saveAudioHint.className = 'chat-voice-toggle-hint'
  saveAudioHint.textContent = 'Attach completed assistant-message recordings. User-message audio is never saved.'
  saveAudioCopy.append(saveAudioText, saveAudioHint)
  saveAudioLabel.append(saveAudioToggle, saveAudioCopy)
  const saveAudioRetention = document.createElement('label')
  saveAudioRetention.className = 'chat-voice-retention'
  const saveAudioRetentionCopy = document.createElement('span')
  saveAudioRetentionCopy.className = 'chat-voice-retention-copy'
  saveAudioRetentionCopy.textContent = 'Maximum saved recordings'
  const saveAudioLimitInput = document.createElement('input')
  saveAudioLimitInput.className = 'chat-voice-retention-input'
  saveAudioLimitInput.type = 'number'
  saveAudioLimitInput.min = '1'
  saveAudioLimitInput.max = '10000'
  saveAudioLimitInput.step = '1'
  saveAudioLimitInput.value = String(DEFAULT_SAVED_AUDIO_LIMIT)
  saveAudioLimitInput.setAttribute('aria-label', 'Maximum saved recordings')
  saveAudioRetention.append(saveAudioRetentionCopy, saveAudioLimitInput)
  saveAudioField.slot.append(saveAudioLabel, saveAudioRetention)
  const scanField = createField('Character card cast')
  const scanRow = scanField.slot
  scanRow.className = 'chat-voice-scan-row'
  const scanButton = document.createElement('button')
  scanButton.type = 'button'
  scanButton.className = 'chat-voice-scan-button'
  scanButton.textContent = 'Scan'
  scanButton.disabled = true
  scanRow.append(scanButton)
  const skippedTagsField = createCollapsibleField('Skipped text and tags (global)')
  const explicitSpeakerTagsField = createCollapsibleField('Explicit speaker tags (global)')
  const customSpeechMarkingsField = createCollapsibleField('Custom speech markings (global)')
  const pronunciationField = createCollapsibleField('Pronunciation rules (global)')
  const speakerParsingField = createField('Jev speaker assignment (global)')
  const ttsTagField = createField('TTS vocal tags (global)')
  const ttsTagPlacementField = createField('Vocal tag placement')
  const tagLlmConnectionField = createField('Vocal tag LLM connection')
  const tagLlmModelField = createField('Vocal tag model (optional)')
  const narratorField = createField('Narrator voice')
  const userVoiceField = createField('User voice')
  const lumiaOocVoiceField = createField('Lumia / OOC voice')

  function addDefaultRoleToggle(
    field: ReturnType<typeof createField>,
    titleText: string,
    ariaLabel: string,
  ): HTMLInputElement {
    field.label.textContent = ''
    field.label.classList.add('chat-voice-role-heading')
    const title = document.createElement('span')
    title.textContent = titleText
    const titleGroup = document.createElement('span')
    titleGroup.className = 'chat-voice-character-title'
    const preview = createCastPreviewButton(() => titleText, () => titleText === 'Narrator voice' ? narratorInput.getValue() : titleText === 'User voice' ? userVoiceInput.getValue() : lumiaOocInput.getValue(), () => titleText === 'Narrator voice' ? '@narrator' : titleText === 'User voice' ? USER_SPEAKER_ID : LUMIA_OOC_SPEAKER_ID)
    titleGroup.append(preview, title)
    const toggle = document.createElement('label')
    toggle.className = 'chat-voice-role-default'
    const checkbox = document.createElement('input')
    checkbox.type = 'checkbox'
    checkbox.setAttribute('aria-label', ariaLabel)
    const copy = document.createElement('span')
    copy.textContent = 'Use global'
    toggle.append(checkbox, copy)
    field.label.append(titleGroup, toggle)
    return checkbox
  }

  const narratorDefaultToggle = addDefaultRoleToggle(
    narratorField,
    'Narrator voice',
    'Use the global narrator voice for this chat',
  )
  const userDefaultToggle = addDefaultRoleToggle(
    userVoiceField,
    'User voice',
    'Use the global user voice for this chat',
  )
  const lumiaOocDefaultToggle = addDefaultRoleToggle(lumiaOocVoiceField, 'Lumia / OOC voice', 'Use the global Lumia OOC voice for this chat')
  const routingHint = document.createElement('div')
  routingHint.className = 'chat-voice-hint'
  routingHint.textContent = 'Scan reads the character card, not chat history. During playback, Jev uses Lumiverse’s default Decision connection to classify paragraph and dialogue identities; everything outside quotes uses the narrator voice.'
  const addNpcField = createField('Add NPC manually')
  addNpcField.slot.className = 'chat-voice-add-row'
  const addNpcInputSlot = document.createElement('div')
  const addNpcButton = document.createElement('button')
  addNpcButton.type = 'button'
  addNpcButton.className = 'chat-voice-add-button'
  addNpcButton.textContent = 'Add'
  addNpcButton.disabled = true
  addNpcField.slot.append(addNpcInputSlot, addNpcButton)
  const characterTitle = document.createElement('div')
  characterTitle.className = 'chat-voice-section-title'
  characterTitle.textContent = 'Detected voices'
  const characterList = document.createElement('div')
  characterList.className = 'chat-voice-character-list'
  characterList.setAttribute('role', 'region')
  characterList.setAttribute('aria-label', 'Detected voices')
  characterList.tabIndex = 0
  const favoritesTitle = document.createElement('div')
  favoritesTitle.className = 'chat-voice-section-title'
  favoritesTitle.textContent = 'Favorite voices'
  const voicesTabStrip = document.createElement('div')
  voicesTabStrip.className = 'chat-voice-voices-tabs'
  voicesTabStrip.setAttribute('role', 'tablist')
  voicesTabStrip.setAttribute('aria-label', 'Voice library')
  const communityTabButton = document.createElement('button')
  communityTabButton.type = 'button'
  communityTabButton.className = 'chat-voice-voices-tab'
  communityTabButton.textContent = 'Community'
  communityTabButton.setAttribute('role', 'tab')
  const favoriteTabButton = document.createElement('button')
  favoriteTabButton.type = 'button'
  favoriteTabButton.className = 'chat-voice-voices-tab'
  favoriteTabButton.textContent = 'Favorite'
  favoriteTabButton.setAttribute('role', 'tab')
  voicesTabStrip.append(communityTabButton, favoriteTabButton)
  const communitySection = document.createElement('div')
  communitySection.className = 'chat-voice-community'
  const communityKeyRow = document.createElement('div')
  communityKeyRow.className = 'chat-voice-invisible'
  communityKeyRow.hidden = true
  const communityKeyInput = document.createElement('input')
  communityKeyInput.type = 'password'
  communityKeyInput.autocomplete = 'off'
  communityKeyInput.spellcheck = false
  communityKeyInput.placeholder = 'Fish Audio API key'
  communityKeyInput.setAttribute('aria-label', 'Fish Audio API key')
  const communityKeySave = document.createElement('button')
  communityKeySave.type = 'button'
  communityKeySave.className = 'chat-voice-add-button'
  communityKeySave.textContent = 'Save key'
  communityKeyRow.append(communityKeyInput, communityKeySave)
  communitySection.appendChild(communityKeyRow)
  const communityError = document.createElement('div')
  communityError.className = 'chat-voice-status'
  communityError.dataset.state = 'error'
  communityError.setAttribute('role', 'alert')
  communityError.hidden = true
  communitySection.appendChild(communityError)
  const communityToolbar = document.createElement('div')
  communityToolbar.className = 'chat-voice-community-toolbar'
  const communitySearch = document.createElement('input')
  communitySearch.placeholder = 'Search community voices'
  communitySearch.setAttribute('aria-label', 'Search community voices')
  const communitySort = document.createElement('select')
  communitySort.setAttribute('aria-label', 'Sort community voices')
  for (const [value, label] of [['score', 'Best score'], ['task_count', 'Most played'], ['created_at', 'Newest']] as const) {
    const option = document.createElement('option')
    option.value = value
    option.textContent = label
    communitySort.appendChild(option)
  }
  const communitySearchButton = document.createElement('button')
  communitySearchButton.type = 'button'
  communitySearchButton.className = 'chat-voice-add-button'
  communitySearchButton.textContent = 'Search'
  communityToolbar.append(communitySearch, communitySort, communitySearchButton)
  const communityPrev = document.createElement('button')
  communityPrev.type = 'button'
  communityPrev.className = 'chat-voice-add-button'
  communityPrev.textContent = '←'
  communityPrev.setAttribute('aria-label', 'Previous results page')
  const communityNext = document.createElement('button')
  communityNext.type = 'button'
  communityNext.className = 'chat-voice-add-button'
  communityNext.textContent = '→'
  communityNext.setAttribute('aria-label', 'Next results page')
  const communityPageLabel = document.createElement('span')
  communityPageLabel.className = 'chat-voice-community-stats'
  communityPageLabel.textContent = ''
  const communityPager = document.createElement('div')
  communityPager.className = 'chat-voice-community-pager'
  communityPager.append(communityPrev, communityPageLabel, communityNext)
  const communityTags = document.createElement('input')
  communityTags.placeholder = 'Tags (comma-separated)'
  communityTags.setAttribute('aria-label', 'Community voice tags')
  const communityFilterPanel = document.createElement('div')
  communityFilterPanel.className = 'chat-voice-filter-panel'
  const communityLanguagesSection = document.createElement('div')
  communityLanguagesSection.className = 'chat-voice-filter-group'
  const communityLanguagesTitle = document.createElement('div')
  communityLanguagesTitle.className = 'chat-voice-filter-title'
  communityLanguagesTitle.textContent = 'Languages'
  const communityLanguagesHint = document.createElement('div')
  communityLanguagesHint.className = 'chat-voice-hint'
  communityLanguagesHint.textContent = 'Models must match the selected language.'
  const communityLanguage = document.createElement('select')
  communityLanguage.setAttribute('aria-label', 'Community voice language')
  for (const [value, label] of [['', 'Any language'], ['en', '🇺🇸 English'], ['es', '🇪🇸 Spanish'], ['ar', '🇸🇦 Arabic'], ['ru', '🇷🇺 Russian'], ['ja', '🇯🇵 Japanese'], ['pt', '🇧🇷 Portuguese'], ['zh', '🇨🇳 Chinese'], ['fr', '🇫🇷 French'], ['it', '🇮🇹 Italian']] as const) {
    const option = document.createElement('option')
    option.value = value
    option.textContent = label
    communityLanguage.appendChild(option)
  }
  communityLanguagesSection.append(communityLanguagesTitle, communityLanguagesHint, communityLanguage)
  const communityFilterTags = document.createElement('div')
  communityFilterTags.className = 'chat-voice-filter-group'
  const communityFilterTagsTitle = document.createElement('div')
  communityFilterTagsTitle.className = 'chat-voice-filter-title'
  communityFilterTagsTitle.textContent = 'Tags'
  communityTags.placeholder = 'Tags (comma-separated)'
  communityTags.setAttribute('aria-label', 'Community voice tags')
  communityFilterTags.append(communityFilterTagsTitle, communityTags)
  const communityFilterGroups: Array<{ title?: string; tags: Array<[string, string]>; exclusive?: boolean }> = [    { title: 'Gender', tags: [['male', 'Male'], ['female', 'Female']], exclusive: true },
    { title: 'Age', tags: [['young', 'Young'], ['middle aged', 'Middle Aged'], ['old', 'Old']], exclusive: true },
    { title: 'Use Case', tags: [['conversational', 'Conversational'], ['narration', 'Narration'], ['character voice', 'Character Voice'], ['social media', 'Social Media'], ['educational', 'Educational'], ['advertisement', 'Advertisement'], ['entertainment', 'Entertainment']] },
    { title: 'Voice Qualities', tags: [['deep', 'Deep'], ['low', 'Low'], ['medium', 'Medium'], ['high', 'High'], ['soft', 'Soft'], ['bright', 'Bright']] },
  ]
  const communityFilterQualityExtended: Array<[string, string]> = [
    ['warm', 'Warm'], ['dark', 'Dark'], ['raspy', 'Raspy'], ['smooth', 'Smooth'], ['breathy', 'Breathy'], ['husky', 'Husky'],
    ['energetic', 'Energetic'], ['calm', 'Calm'], ['relaxed', 'Relaxed'], ['fast', 'Fast'], ['slow', 'Slow'], ['measured', 'Measured'],
    ['dynamic', 'Dynamic'], ['sexy', 'Sexy'], ['friendly', 'Friendly'], ['professional', 'Professional'], ['serious', 'Serious'],
    ['cheerful', 'Cheerful'], ['enthusiastic', 'Enthusiastic'], ['confident', 'Confident'], ['authoritative', 'Authoritative'], ['gentle', 'Gentle'],
    ['empathetic', 'Empathetic'], ['playful', 'Playful'], ['dramatic', 'Dramatic'], ['intimate', 'Intimate'], ['mysterious', 'Mysterious'],
    ['sad', 'Sad'], ['angry', 'Angry'], ['clear', 'Clear'], ['crisp', 'Crisp'], ['neutral tone', 'Neutral Tone'],
    ['expressive', 'Expressive'], ['monotone', 'Monotone'], ['animated', 'Animated'], ['storytelling', 'Storytelling'], ['narrative', 'Narrative'],
    ['character', 'Character'], ['announcer', 'Announcer'], ['host', 'Host'], ['teacher', 'Teacher'], ['coach', 'Coach'],
    ['anime', 'Anime'], ['gaming', 'Gaming'], ['cinematic', 'Cinematic'], ['documentary', 'Documentary'], ['radio', 'Radio'], ['podcast', 'Podcast'],
  ]
  const communityAdvancedFilters = document.createElement('div')
  communityAdvancedFilters.className = 'chat-voice-filter-advanced'
  communityAdvancedFilters.hidden = true
  communityFilterPanel.append(communityLanguagesSection, communityFilterTags, communityAdvancedFilters)
  const communityExpandMore = document.createElement('button')
  communityExpandMore.type = 'button'
  communityExpandMore.className = 'chat-voice-expand-more'
  communityExpandMore.textContent = '⋯ More filters'
  const communityBestButton = document.createElement('button')
  communityBestButton.type = 'button'
  communityBestButton.className = 'chat-voice-add-button'
  communityBestButton.textContent = 'Community Best'
  communityBestButton.title = 'Load the cached top community voices for browsing'
  communityFilterPanel.append(communityLanguagesSection, communityFilterTags, communityBestButton)
  for (const group of communityFilterGroups) {
    const section = document.createElement('div')
    section.className = 'chat-voice-filter-group'
    const title = document.createElement('div')
    title.className = 'chat-voice-filter-title'
    title.textContent = group.title ?? ''
    section.appendChild(title)
    const chips = document.createElement('div')
    chips.className = 'chat-voice-filter-chips'
    for (const [tag, label] of group.tags) {
      const chip = document.createElement('button')
      chip.type = 'button'
      chip.className = 'chat-voice-add-button chat-voice-filter-chip'
      chip.dataset.tag = tag
      chip.dataset.group = group.title ?? ''
      chip.setAttribute('aria-pressed', 'false')
      chip.textContent = `+ ${label}`
      chip.addEventListener('click', () => {
        const engaged = chip.getAttribute('aria-pressed') === 'true'
        if (group.exclusive) {
          for (const other of chips.querySelectorAll<HTMLButtonElement>('.chat-voice-filter-chip')) {
            other.setAttribute('aria-pressed', 'false')
            other.textContent = other.textContent.replace(/^✓ /, '+ ')
          }
        }
        chip.setAttribute('aria-pressed', String(!engaged))
        chip.textContent = `${engaged ? '+' : '✓'} ${label}`
      })
      chips.appendChild(chip)
    }
    if (group.title === 'Voice Qualities') {
      for (const [tag, label] of communityFilterQualityExtended) {
        const chip = document.createElement('button')
        chip.type = 'button'
        chip.className = 'chat-voice-add-button chat-voice-filter-chip'
        chip.dataset.tag = tag
        chip.dataset.group = group.title
        chip.hidden = true
        chip.setAttribute('aria-pressed', 'false')
        chip.textContent = `+ ${label}`
        chip.addEventListener('click', () => {
          const engaged = chip.getAttribute('aria-pressed') === 'true'
          chip.setAttribute('aria-pressed', String(!engaged))
          chip.textContent = `${engaged ? '+' : '✓'} ${label}`
        })
        chips.appendChild(chip)
      }
      const more = document.createElement('button')
      more.type = 'button'
      more.className = 'chat-voice-expand-more'
      more.textContent = `+ ${communityFilterQualityExtended.length} more`
      let qualityExpanded = false
      more.addEventListener('click', () => {
        qualityExpanded = !qualityExpanded
        for (const chip of chips.querySelectorAll<HTMLButtonElement>('.chat-voice-filter-chip')) {
          if ((chip.dataset.group ?? '') !== 'Voice Qualities') continue
          if (qualityExpanded) chip.hidden = false
          else if (!['deep', 'low', 'medium', 'high', 'soft', 'bright'].includes(chip.dataset.tag ?? '')) chip.hidden = true
        }
        more.textContent = qualityExpanded ? 'Show less' : `+ ${communityFilterQualityExtended.length} more`
      })
      chips.appendChild(more)
    }
    section.appendChild(chips)
    communityAdvancedFilters.appendChild(section)
  }
  communityExpandMore.addEventListener('click', () => {
    communityAdvancedFilters.hidden = !communityAdvancedFilters.hidden
    communityExpandMore.textContent = communityAdvancedFilters.hidden ? '⋯ More filters' : 'Show less'
  })
  communityFilterPanel.appendChild(communityExpandMore)
  communitySection.append(communityToolbar, communityFilterPanel, communityPager)
  const communityList = document.createElement('div')
  communityList.className = 'chat-voice-favorite-list'
  communityList.setAttribute('role', 'region')
  communityList.setAttribute('aria-label', 'Community voices')
  communityList.tabIndex = 0
  communitySection.appendChild(communityList)
  const favoritesSection = document.createElement('div')
  favoritesSection.className = 'chat-voice-favorites'
  const favoriteForm = document.createElement('div')
  favoriteForm.className = 'chat-voice-favorite-form'
  const favoriteName = document.createElement('input')
  favoriteName.placeholder = 'Name (optional)'
  favoriteName.setAttribute('aria-label', 'Favorite voice name')
  const favoriteId = document.createElement('input')
  favoriteId.placeholder = 'Voice ID'
  favoriteId.maxLength = 512
  favoriteId.setAttribute('aria-label', 'Favorite voice ID')
  const favoriteGender = document.createElement('select')
  favoriteGender.className = 'chat-voice-favorite-select'
  favoriteGender.setAttribute('aria-label', 'Favorite voice gender (required)')
  favoriteGender.setAttribute('aria-required', 'true')
  for (const [value, label] of [['', 'Gender (required)'], ['male', 'Male'], ['female', 'Female']] as const) {
    const option = document.createElement('option')
    option.value = value
    option.textContent = label
    option.disabled = value === ''
    favoriteGender.appendChild(option)
  }
  const favoriteDescription = document.createElement('input')
  favoriteDescription.placeholder = 'Description (e.g. gentle, tired)'
  favoriteDescription.maxLength = 500
  favoriteDescription.setAttribute('aria-label', 'Favorite voice description')
  const favoriteMetaExpand = document.createElement('button')
  favoriteMetaExpand.type = 'button'
  favoriteMetaExpand.className = 'chat-voice-expand-more'
  favoriteMetaExpand.textContent = '⋯ Metadata'
  const favoriteMetaPanel = document.createElement('div')
  favoriteMetaPanel.className = 'chat-voice-filter-panel'
  favoriteMetaPanel.hidden = true
  favoriteMetaPanel.classList.add('chat-voice-favorite-span')
  const favoriteLanguages = document.createElement('select')
  favoriteLanguages.className = 'chat-voice-favorite-select'
  favoriteLanguages.setAttribute('aria-label', 'Favorite voice language')
  for (const [value, label] of [['', 'Any language'], ['en', '🇺🇸 English'], ['es', '🇪🇸 Spanish'], ['ar', '🇸🇦 Arabic'], ['ru', '🇷🇺 Russian'], ['ja', '🇯🇵 Japanese'], ['pt', '🇧🇷 Portuguese'], ['zh', '🇨🇳 Chinese'], ['fr', '🇫🇷 French'], ['it', '🇮🇹 Italian']] as const) {
    const option = document.createElement('option')
    option.value = value
    option.textContent = label
    favoriteLanguages.appendChild(option)
  }
  const favoriteMetaGroups: Array<{ title?: string; tags: Array<[string, string]>; exclusive?: boolean }> = [
    { title: 'Age', tags: [['young', 'Young'], ['middle aged', 'Middle Aged'], ['old', 'Old']], exclusive: true },
    { title: 'Use Case', tags: [['conversational', 'Conversational'], ['narration', 'Narration'], ['character voice', 'Character Voice'], ['social media', 'Social Media'], ['educational', 'Educational'], ['advertisement', 'Advertisement'], ['entertainment', 'Entertainment']] },
    { title: 'Voice Qualities', tags: [['deep', 'Deep'], ['low', 'Low'], ['medium', 'Medium'], ['high', 'High'], ['soft', 'Soft'], ['bright', 'Bright']] },
  ]
  for (const group of favoriteMetaGroups) {
    const section = document.createElement('div')
    section.className = 'chat-voice-filter-group'
    const title = document.createElement('div')
    title.className = 'chat-voice-filter-title'
    title.textContent = group.title ?? ''
    section.appendChild(title)
    const chips = document.createElement('div')
    chips.className = 'chat-voice-filter-chips'
    for (const [tag, label] of group.tags) {
      const chip = document.createElement('button')
      chip.type = 'button'
      chip.className = 'chat-voice-add-button chat-voice-filter-chip'
      chip.dataset.tag = tag
      chip.dataset.group = group.title ?? ''
      chip.setAttribute('aria-pressed', 'false')
      chip.textContent = `+ ${label}`
      chip.addEventListener('click', () => {
        const engaged = chip.getAttribute('aria-pressed') === 'true'
        if (group.exclusive) {
          for (const other of chips.querySelectorAll<HTMLButtonElement>('.chat-voice-filter-chip')) {
            other.setAttribute('aria-pressed', 'false')
            other.textContent = other.textContent.replace(/^✓ /, '+ ')
          }
        }
        chip.setAttribute('aria-pressed', String(!engaged))
        chip.textContent = `${engaged ? '+' : '✓'} ${label}`
      })
      chips.appendChild(chip)
    }
    if (group.title === 'Voice Qualities') {
      for (const [tag, label] of communityFilterQualityExtended) {
        const chip = document.createElement('button')
        chip.type = 'button'
        chip.className = 'chat-voice-add-button chat-voice-filter-chip'
        chip.dataset.tag = tag
        chip.dataset.group = group.title
        chip.hidden = true
        chip.setAttribute('aria-pressed', 'false')
        chip.textContent = `+ ${label}`
        chip.addEventListener('click', () => {
          const engaged = chip.getAttribute('aria-pressed') === 'true'
          chip.setAttribute('aria-pressed', String(!engaged))
          chip.textContent = `${engaged ? '+' : '✓'} ${label}`
        })
        chips.appendChild(chip)
      }
      const more = document.createElement('button')
      more.type = 'button'
      more.className = 'chat-voice-expand-more'
      more.textContent = `+ ${communityFilterQualityExtended.length} more`
      let qualityExpanded = false
      more.addEventListener('click', () => {
        qualityExpanded = !qualityExpanded
        for (const chip of chips.querySelectorAll<HTMLButtonElement>('.chat-voice-filter-chip')) {
          if ((chip.dataset.group ?? '') !== 'Voice Qualities') continue
          if (qualityExpanded) chip.hidden = false
          else if (!['deep', 'low', 'medium', 'high', 'soft', 'bright'].includes(chip.dataset.tag ?? '')) chip.hidden = true
        }
        more.textContent = qualityExpanded ? 'Show less' : `+ ${communityFilterQualityExtended.length} more`
      })
      chips.appendChild(more)
    }
    section.appendChild(chips)
    favoriteMetaPanel.appendChild(section)
  }
  const favoriteLanguageSection = document.createElement('div')
  favoriteLanguageSection.className = 'chat-voice-filter-group'
  const favoriteLanguageTitle = document.createElement('div')
  favoriteLanguageTitle.className = 'chat-voice-filter-title'
  favoriteLanguageTitle.textContent = 'Languages'
  const favoriteLanguageHint = document.createElement('div')
  favoriteLanguageHint.className = 'chat-voice-hint'
  favoriteLanguageHint.textContent = 'Models must match the selected language.'
  favoriteLanguageSection.append(favoriteLanguageTitle, favoriteLanguageHint, favoriteLanguages)
  favoriteMetaPanel.prepend(favoriteLanguageSection)
  favoriteMetaExpand.addEventListener('click', () => {
    favoriteMetaPanel.hidden = !favoriteMetaPanel.hidden
    favoriteMetaExpand.textContent = favoriteMetaPanel.hidden ? '⋯ Metadata' : 'Show less'
  })
  const favoriteAdd = document.createElement('button')
  favoriteAdd.type = 'button'
  favoriteAdd.className = 'chat-voice-add-button chat-voice-favorite-add'
  favoriteAdd.textContent = 'Add favorite'
  favoriteForm.append(favoriteName, favoriteId, favoriteGender, favoriteDescription, favoriteMetaExpand, favoriteMetaPanel, favoriteAdd)
  const favoriteFilter = document.createElement('select')
  favoriteFilter.className = 'chat-voice-favorite-select'
  favoriteFilter.setAttribute('aria-label', 'Filter favorite voices')
  for (const [value, label] of [['unspecified', 'All voices'], ['male', 'Male'], ['female', 'Female']]) {
    const option = document.createElement('option')
    option.value = value
    option.textContent = label
    favoriteFilter.appendChild(option)
  }
  favoriteFilter.addEventListener('change', () => renderFavoriteVoices())
  const favoriteList = document.createElement('div')
  favoriteList.className = 'chat-voice-favorite-list'
  favoriteList.setAttribute('role', 'region')
  favoriteList.setAttribute('aria-label', 'Favorite voices')
  favoriteList.tabIndex = 0
  const favoriteError = document.createElement('div')
  favoriteError.className = 'chat-voice-status'
  favoriteError.dataset.state = 'error'
  favoriteError.setAttribute('role', 'alert')
  favoriteError.hidden = true
  favoritesSection.append(favoriteForm, favoriteError, favoriteFilter, favoriteList)
  const soundsSection = document.createElement('details')
  soundsSection.className = 'chat-voice-primary-section'
  const soundsSummary = document.createElement('summary')
  soundsSummary.className = 'chat-voice-primary-summary'
  soundsSummary.textContent = 'Sounds'
  const soundsBody = document.createElement('div')
  soundsBody.className = 'chat-voice-primary-body'
  const soundsHint = document.createElement('div')
  soundsHint.className = 'chat-voice-hint'
  soundsHint.textContent = 'Manage your per-user sound library. Audio must be at most 48 MiB and 3 minutes; larger files may take longer to load.'
  const soundTabs = document.createElement('div')
  soundTabs.className = 'chat-voice-voices-tabs'
  soundTabs.setAttribute('role', 'tablist')
  soundTabs.setAttribute('aria-label', 'Sound effects settings')
  const soundEffectsPanel = document.createElement('div')
  const soundLibraryPanel = document.createElement('div')
  const soundAdvancedPanel = document.createElement('div')
  for (const panel of [soundEffectsPanel, soundLibraryPanel, soundAdvancedPanel]) {
    panel.className = 'chat-voice-advanced'
    panel.setAttribute('role', 'tabpanel')
  }
  const effectsNote = document.createElement('div')
  effectsNote.className = 'chat-voice-hint'
  effectsNote.textContent = 'Events play between clips; ambience continues underneath speech and buffering. When enabled, the current message and favorite sound metadata are sent to your selected LLM connection, with a separate opening-scene request. Competing cues may be sent to the default Decision connection. Late or ambiguous effects may be skipped.'
  const eventSoundsLabel = document.createElement('label')
  eventSoundsLabel.className = 'chat-voice-toggle'
  const eventSoundsToggle = document.createElement('input')
  eventSoundsToggle.type = 'checkbox'
  const eventSoundsText = document.createElement('span')
  eventSoundsText.textContent = 'Enable event sounds'
  eventSoundsLabel.append(eventSoundsToggle, eventSoundsText)
  const ambienceSoundsLabel = document.createElement('label')
  ambienceSoundsLabel.className = 'chat-voice-toggle'
  const ambienceSoundsToggle = document.createElement('input')
  ambienceSoundsToggle.type = 'checkbox'
  const ambienceSoundsText = document.createElement('span')
  ambienceSoundsText.textContent = 'Enable ambience'
  ambienceSoundsLabel.append(ambienceSoundsToggle, ambienceSoundsText)
  const soundStartupWaitLabel = document.createElement('label'); soundStartupWaitLabel.className = 'chat-voice-advanced'
  const soundStartupWaitText = document.createElement('span'); soundStartupWaitText.textContent = 'Wait for opening sound plan (seconds)'
  const soundStartupWaitInput = document.createElement('input'); soundStartupWaitInput.type = 'number'; soundStartupWaitInput.min = '0'; soundStartupWaitInput.max = '10'; soundStartupWaitInput.step = '1'; soundStartupWaitInput.value = '0'; soundStartupWaitInput.setAttribute('aria-label', 'Wait for opening sound plan in seconds')
  const soundStartupWaitHint = document.createElement('div'); soundStartupWaitHint.className = 'chat-voice-hint'; soundStartupWaitHint.textContent = 'Optional extra wait after the voice buffer is ready. Default 0; maximum 10 seconds. Playback starts sooner if the sound plan is ready.'
  soundStartupWaitLabel.append(soundStartupWaitText, soundStartupWaitInput, soundStartupWaitHint)
  const missingSoundsLabel = document.createElement('label'); missingSoundsLabel.className = 'chat-voice-toggle'
  const missingSoundsToggle = document.createElement('input'); missingSoundsToggle.type = 'checkbox'
  const missingSoundsText = document.createElement('span'); missingSoundsText.textContent = 'Suggest missing sounds'
  missingSoundsLabel.append(missingSoundsToggle, missingSoundsText)
  const autoSoundLookupLabel = document.createElement('label'); autoSoundLookupLabel.className = 'chat-voice-toggle'
  const autoSoundLookupToggle = document.createElement('input'); autoSoundLookupToggle.type = 'checkbox'
  const autoSoundLookupText = document.createElement('span'); autoSoundLookupText.textContent = 'Automatically find missing sounds on Freesound'
  autoSoundLookupLabel.append(autoSoundLookupToggle, autoSoundLookupText)
  const autoSoundLookupHint = document.createElement('div'); autoSoundLookupHint.className = 'chat-voice-hint'
  autoSoundLookupHint.textContent = 'Sends short sound search terms to Freesound and downloads matching previews. Sounds are cached separately from favorites. Requires a Freesound API key.'
  const missingSoundsHint = document.createElement('div'); missingSoundsHint.className = 'chat-voice-hint'
  missingSoundsHint.textContent = 'When sound effects are enabled, the scene planner may suggest search terms for sounds missing from favorites. Suggestions appear in Library → Freesound; Freesound is contacted only when you search.'
  function makeSpeechSpeedControl(label: string): { container: HTMLElement; input: HTMLInputElement; value: HTMLElement } {
    const container = document.createElement('label')
    container.className = 'chat-voice-advanced'
    const value = document.createElement('span')
    value.textContent = `${label}: 0%`
    const input = document.createElement('input')
    input.type = 'range'; input.min = '-50'; input.max = '50'; input.step = '5'; input.value = '0'
    input.setAttribute('aria-label', label)
    container.append(value, input)
    return { container, input, value }
  }
  function makeSpeechVolumeControl(label: string): { container: HTMLElement; input: HTMLInputElement; value: HTMLElement } {
    const control = makeSpeechSpeedControl(label)
    control.input.min = '0'; control.input.max = '200'; control.input.step = '5'; control.input.value = '100'
    control.value.textContent = `${label}: 100%`
    return control
  }
  const globalSpeechVolumeControl = makeSpeechVolumeControl('Global speech volume')
  const eventSoundVolumeControl = makeSpeechVolumeControl('Event volume')
  const ambienceSoundVolumeControl = makeSpeechVolumeControl('Ambience volume')
  const globalSpeechSpeedControl = makeSpeechSpeedControl('Global speech speed')
  const volumeHint = document.createElement('div')
  volumeHint.className = 'chat-voice-hint'
  volumeHint.textContent = 'Global and individual voice levels combine. Above 100% amplifies audio and may cause distortion. Changes affect previews and newly generated audio; saved recordings are unchanged until regenerated.'
  const speedHint = document.createElement('div')
  speedHint.className = 'chat-voice-hint'
  speedHint.textContent = 'Speech speed combines the global adjustment with each voice’s adjustment. Changes apply to previews and newly generated audio; saved recordings are unchanged.'
  soundEffectsPanel.append(eventSoundsLabel, ambienceSoundsLabel, globalSpeechVolumeControl.container, eventSoundVolumeControl.container, ambienceSoundVolumeControl.container, globalSpeechSpeedControl.container, speedHint, volumeHint, soundStartupWaitLabel, missingSoundsLabel, missingSoundsHint, autoSoundLookupLabel, autoSoundLookupHint, effectsNote)
  const soundTabButtons: HTMLButtonElement[] = []
  const soundPanels = [soundEffectsPanel, soundLibraryPanel, soundAdvancedPanel]
  for (const [index, label] of ['Effects', 'Library', 'Advanced'].entries()) {
    const button = document.createElement('button')
    button.type = 'button'; button.className = 'chat-voice-voices-tab'; button.textContent = label
    button.id = `chat-voice-sound-tab-${index}`; button.setAttribute('role', 'tab')
    soundPanels[index].id = `chat-voice-sound-panel-${index}`
    button.setAttribute('aria-controls', soundPanels[index].id)
    soundPanels[index].setAttribute('aria-labelledby', button.id)
    button.addEventListener('click', () => {
      for (let n = 0; n < soundPanels.length; n++) {
        soundPanels[n].hidden = n !== index
        soundTabButtons[n].setAttribute('aria-selected', String(n === index))
        soundTabButtons[n].tabIndex = n === index ? 0 : -1
      }
    })
    soundTabButtons.push(button); soundTabs.append(button)
  }
  soundTabButtons[0].setAttribute('aria-selected', 'true')
  soundTabButtons[1].setAttribute('aria-selected', 'false'); soundTabButtons[1].tabIndex = -1
  soundTabButtons[2].setAttribute('aria-selected', 'false'); soundTabButtons[2].tabIndex = -1
  soundLibraryPanel.hidden = true; soundAdvancedPanel.hidden = true
  const freesoundHint = document.createElement('div')
  freesoundHint.className = 'chat-voice-hint'
  freesoundHint.textContent = 'Your API key is stored encrypted per user and is never shown again after saving. Freesound’s free API is for non-commercial use; individual sounds have their own licenses.'
  const freesoundLink = document.createElement('a')
  freesoundLink.href = 'https://freesound.org/apiv2/apply/'; freesoundLink.target = '_blank'; freesoundLink.rel = 'noopener noreferrer'; freesoundLink.textContent = 'Get a Freesound API key'
  const freesoundKey = document.createElement('input')
  freesoundKey.type = 'password'; freesoundKey.placeholder = 'Freesound API key'; freesoundKey.autocomplete = 'off'; freesoundKey.maxLength = 512
  freesoundKey.setAttribute('aria-label', 'Freesound API key')
  const freesoundShow = document.createElement('button')
  freesoundShow.type = 'button'; freesoundShow.className = 'chat-voice-add-button'; freesoundShow.textContent = 'Show key'
  freesoundShow.addEventListener('click', () => { const show = freesoundKey.type === 'password'; freesoundKey.type = show ? 'text' : 'password'; freesoundShow.textContent = show ? 'Hide key' : 'Show key' })
  const freesoundSave = document.createElement('button')
  freesoundSave.type = 'button'; freesoundSave.className = 'chat-voice-add-button'; freesoundSave.textContent = 'Save key'
  const freesoundRemove = document.createElement('button')
  freesoundRemove.type = 'button'; freesoundRemove.className = 'chat-voice-add-button'; freesoundRemove.textContent = 'Remove key'
  const freesoundStatus = document.createElement('div')
  freesoundStatus.className = 'chat-voice-hint'; freesoundStatus.textContent = 'Key status not loaded.'
  soundAdvancedPanel.append(freesoundHint, freesoundLink, freesoundKey, freesoundShow, freesoundSave, freesoundRemove, freesoundStatus)
  const soundFile = document.createElement('input')
  soundFile.type = 'file'
  soundFile.accept = 'audio/mpeg,audio/wav,audio/ogg,audio/mp4,audio/webm,.mp3,.wav,.ogg,.m4a,.webm'
  soundFile.setAttribute('aria-label', 'Audio file to add')
  const soundName = document.createElement('input')
  soundName.placeholder = 'Sound name'
  soundName.maxLength = 120
  soundName.setAttribute('aria-label', 'Sound name')
  const soundTags = document.createElement('input')
  soundTags.placeholder = 'Trigger words, comma separated'
  soundTags.setAttribute('aria-label', 'Sound trigger words')
  const soundKind = document.createElement('select')
  soundKind.setAttribute('aria-label', 'Sound type')
  for (const [value, label] of [['event', 'Event sound'], ['ambience', 'Ambience']]) {
    const option = document.createElement('option'); option.value = value; option.textContent = label; soundKind.appendChild(option)
  }
  const soundAdd = document.createElement('button')
  soundAdd.type = 'button'; soundAdd.className = 'chat-voice-add-button'; soundAdd.textContent = 'Add sound'
  const soundList = document.createElement('div')
  soundList.className = 'chat-voice-favorite-list'
  soundList.setAttribute('aria-label', 'Favorite sound effects')
  const soundSearch = document.createElement('input')
  soundSearch.placeholder = 'Search favorite sounds'; soundSearch.setAttribute('aria-label', 'Search favorite sounds')
  const soundFilter = document.createElement('select')
  soundFilter.setAttribute('aria-label', 'Filter favorite sounds')
  for (const [value, label] of [['all', 'All sounds'], ['ambience', 'Ambience'], ['event', 'Events']]) {
    const option = document.createElement('option'); option.value = value; option.textContent = label; soundFilter.append(option)
  }
  const freesoundSearchHint = document.createElement('div')
  freesoundSearchHint.className = 'chat-voice-hint'
  freesoundSearchHint.textContent = 'Search terms are sent to Freesound. Previews and imports connect your browser to Freesound’s audio server. CC0 and CC BY previews can be imported; credits are saved with recordings. Other licenses are not supported.'
  const freesoundQuery = document.createElement('input')
  freesoundQuery.placeholder = 'Search Freesound'; freesoundQuery.maxLength = 120; freesoundQuery.setAttribute('aria-label', 'Search Freesound')
  const missingSoundSuggestions = document.createElement('div'); missingSoundSuggestions.className = 'chat-voice-hint'; missingSoundSuggestions.textContent = 'No missing-sound suggestions for the current playback.'
  let suggestionPlayback: object | null = null
  const freesoundSearchButton = document.createElement('button')
  freesoundSearchButton.type = 'button'; freesoundSearchButton.className = 'chat-voice-add-button'; freesoundSearchButton.textContent = 'Search Freesound'
  const licenseFilter = document.createElement('select'); licenseFilter.setAttribute('aria-label', 'Filter licenses on this results page')
  for (const [value, label] of [['all', 'All licenses'], ['supported', 'Importable licenses on this page'], ['cc0', 'CC0 on this page'], ['by', 'CC BY on this page']]) {
    const option = document.createElement('option'); option.value = value; option.textContent = label; licenseFilter.append(option)
  }
  const freesoundResults = document.createElement('div')
  freesoundResults.className = 'chat-voice-favorite-list'; freesoundResults.setAttribute('aria-live', 'polite')
  const freesoundMore = document.createElement('button'); freesoundMore.type = 'button'; freesoundMore.className = 'chat-voice-add-button'; freesoundMore.textContent = 'Next results'; freesoundMore.hidden = true
  const libraryTabs = document.createElement('div')
  libraryTabs.className = 'chat-voice-voices-tabs'; libraryTabs.setAttribute('role', 'tablist'); libraryTabs.setAttribute('aria-label', 'Sound library sources')
  const ownSoundsPanel = document.createElement('div')
  const freesoundPanel = document.createElement('div')
  const automaticCacheHeading = document.createElement('div'); automaticCacheHeading.className = 'chat-voice-hint'; automaticCacheHeading.textContent = 'Automatically cached sounds'
  const automaticCacheRefresh = document.createElement('button'); automaticCacheRefresh.type = 'button'; automaticCacheRefresh.className = 'chat-voice-add-button'; automaticCacheRefresh.textContent = 'Show cached sounds'
  const automaticCacheClear = document.createElement('button'); automaticCacheClear.type = 'button'; automaticCacheClear.className = 'chat-voice-add-button'; automaticCacheClear.textContent = 'Clear automatic cache'
  const automaticCacheList = document.createElement('div'); automaticCacheList.className = 'chat-voice-favorite-list'
  const libraryPanels = [ownSoundsPanel, freesoundPanel]
  const libraryTabButtons: HTMLButtonElement[] = []
  const selectLibraryTab = (index: number, focus = false) => selectSoundLibraryTab(libraryPanels, libraryTabButtons, index, focus)
  for (const [index, label] of ['My sounds', 'Freesound'].entries()) {
    const panel = libraryPanels[index]
    panel.className = 'chat-voice-advanced'; panel.id = `chat-voice-library-source-panel-${index}`; panel.setAttribute('role', 'tabpanel')
    const button = document.createElement('button')
    button.type = 'button'; button.className = 'chat-voice-voices-tab'; button.textContent = label
    button.id = `chat-voice-library-source-tab-${index}`; button.setAttribute('role', 'tab'); button.setAttribute('aria-controls', panel.id)
    panel.setAttribute('aria-labelledby', button.id)
    button.addEventListener('click', () => selectLibraryTab(index))
    button.addEventListener('keydown', event => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight' && event.key !== 'Home' && event.key !== 'End') return
      event.preventDefault()
      selectLibraryTab(event.key === 'Home' ? 0 : event.key === 'End' ? libraryPanels.length - 1 : (index + 1) % libraryPanels.length, true)
    })
    libraryTabButtons.push(button); libraryTabs.append(button)
  }
  selectLibraryTab(0)
  ownSoundsPanel.append(soundsHint, soundFile, soundName, soundTags, soundKind, soundAdd, soundSearch, soundFilter, soundList)
  freesoundPanel.append(freesoundSearchHint, missingSoundSuggestions, freesoundQuery, licenseFilter, freesoundSearchButton, freesoundResults, freesoundMore, automaticCacheHeading, automaticCacheRefresh, automaticCacheClear, automaticCacheList)
  soundLibraryPanel.append(libraryTabs, ownSoundsPanel, freesoundPanel)
  const creditsButton = document.createElement('button')
  creditsButton.type = 'button'; creditsButton.className = 'chat-voice-add-button'; creditsButton.textContent = 'Show saved recording credits'
  const creditsList = document.createElement('div')
  creditsList.setAttribute('aria-live', 'polite')
  ownSoundsPanel.append(creditsButton, creditsList)
  creditsButton.addEventListener('click', () => { void (async () => {
    creditsButton.disabled = true
    try {
      const response = await fetch('/api/v1/settings/voiceSettings', { credentials: 'same-origin', headers: { Accept: 'application/json' } })
      if (!response.ok) throw new Error('Could not load recording credits.')
      const settings = await response.json() as { value?: Record<string, unknown> }
      const records = readSavedAudioHistory(settings.value?.chatVoiceSavedAudioHistory).filter(record => record.soundCredits?.length).reverse()
      creditsList.replaceChildren()
      if (!records.length) creditsList.textContent = 'No saved recording credits.'
      for (const record of records) {
        const group = document.createElement('div'); group.className = 'chat-voice-favorite-row'
        const label = document.createElement('div'); label.textContent = `Recording ${new Date(record.savedAt).toLocaleString()} · message ${record.messageId} · swipe ${record.swipeId + 1}`
        const text = record.soundCredits!.map(credit => `“${credit.title}” by ${credit.creator} · https://freesound.org/s/${credit.soundId}/ · ${credit.license} · Modified: trimmed, volume adjusted and mixed with other audio.`).join('\n')
        const details = document.createElement('div'); details.className = 'chat-voice-hint'; details.textContent = text
        const copy = document.createElement('button'); copy.type = 'button'; copy.className = 'chat-voice-add-button'; copy.textContent = 'Copy credits'
        copy.addEventListener('click', () => { void navigator.clipboard.writeText(text).then(() => setStatus('Credits copied.', 'saved')).catch(() => setStatus('Could not copy credits.', 'error')) })
        group.append(label, details, copy); creditsList.append(group)
      }
    } catch (error) { creditsList.textContent = error instanceof Error ? error.message : 'Could not load recording credits.' }
    finally { creditsButton.disabled = false }
  })() })
  soundsBody.append(soundTabs, soundEffectsPanel, soundLibraryPanel, soundAdvancedPanel)
  soundsSection.append(soundsSummary, soundsBody)
  const status = document.createElement('div')
  status.className = 'chat-voice-status'
  status.setAttribute('role', 'status')
  status.setAttribute('aria-live', 'polite')
  const advancedSection = document.createElement('details')
  advancedSection.className = 'chat-voice-primary-section'
  const advancedSummary = document.createElement('summary')
  advancedSummary.className = 'chat-voice-primary-summary'
  advancedSummary.textContent = 'Advanced'
  const advancedBody = document.createElement('div')
  advancedBody.className = 'chat-voice-primary-body'
  advancedSection.append(advancedSummary, advancedBody)

  function createPrimarySection(title: string): { section: HTMLDetailsElement; body: HTMLDivElement } {
    const section = document.createElement('details')
    section.className = 'chat-voice-primary-section'
    const summary = document.createElement('summary')
    summary.className = 'chat-voice-primary-summary'
    summary.textContent = title
    const body = document.createElement('div')
    body.className = 'chat-voice-primary-body'
    section.append(summary, body)
    return { section, body }
  }
  const mainSection = createPrimarySection('Main')
  const castSection = createPrimarySection('Cast')
  const catalogSection = createPrimarySection('Catalog')
  mainSection.body.append(
    context,
    connectionField.field,
    speakerParsingField.field,
    ttsTagField.field,
    ttsTagPlacementField.field,
    tagLlmConnectionField.field,
    tagLlmModelField.field,
    skippedTagsField.field,
    explicitSpeakerTagsField.field,
    customSpeechMarkingsField.field,
    pronunciationField.field,
  )
  castSection.body.append(
    scanField.field,
    narratorField.field,
    userVoiceField.field,
    lumiaOocVoiceField.field,
    routingHint,
    addNpcField.field,
    characterTitle,
    characterList,
  )
  catalogSection.body.append(
    favoritesTitle,
    voicesTabStrip,
    favoritesSection,
    communitySection,
  )
  panel.append(
    mainSection.section,
    castSection.section,
    catalogSection.section,
    soundsSection,
    advancedSection,
    status,
  )
  tab.root.appendChild(panel)

  const playbackBufferField = createField('Playback buffer segments')
  const concurrentGenerationField = createField('Maximum concurrent generations')
  const rateLimitWaitField = createField('Rate-limit wait budget (seconds)')
  const autoPlaybackDelayField = createField('Autoplay delay (seconds)')
  const ghostLifetimeField = createField('Uncast voice lifetime (assistant messages)')
  const speakerLookbackField = createField('Global speaker context (messages)')
  const autoCastingLabel = document.createElement('label')
  autoCastingLabel.className = 'chat-voice-toggle'
  const autoCastingToggle = document.createElement('input')
  autoCastingToggle.type = 'checkbox'
  autoCastingToggle.checked = true
  const autoCastingText = document.createElement('span')
  autoCastingText.textContent = 'Automatically cast voices'
  autoCastingLabel.append(autoCastingToggle, autoCastingText)
  const autoVoicePoolField = createField('Auto-cast voice pool')
  const autoVoicePoolText = document.createElement('span')
  autoVoicePoolText.textContent = 'Auto-cast voice pool'
  const autoVoicePoolSelect = document.createElement('select')
  autoVoicePoolSelect.className = 'chat-voice-favorite-select'
  autoVoicePoolSelect.setAttribute('aria-label', 'Auto-cast voice pool')
  for (const [value, label] of [['favorite', 'Favorites'], ['community', 'Community snapshot']] as const) {
    const option = document.createElement('option')
    option.value = value
    option.textContent = label
    autoVoicePoolSelect.appendChild(option)
  }
  const autoVoicePoolHint = document.createElement('span')
  autoVoicePoolHint.className = 'chat-voice-hint'
  autoVoicePoolHint.textContent = 'Choose Favorites or the cached Fish community snapshot when auto-casting. The Community tab is available with Fish vocal tags; this pool only samples snapshot voices.'
  autoVoicePoolField.slot.append(autoVoicePoolSelect, autoVoicePoolHint)
  const autoVoicePoolActions = document.createElement('div')
  autoVoicePoolActions.className = 'chat-voice-pool-refresh-row'
  const autoVoicePoolRefresh = document.createElement('button')
  autoVoicePoolRefresh.type = 'button'
  autoVoicePoolRefresh.className = 'chat-voice-add-button'
  autoVoicePoolRefresh.textContent = 'Refresh snapshot'
  const communityPoolStatus = document.createElement('span')
  communityPoolStatus.className = 'chat-voice-hint'
  communityPoolStatus.textContent = ''
  const snapshotLanguageRow = document.createElement('label')
  snapshotLanguageRow.className = 'chat-voice-pool-language-row'
  const snapshotLanguageText = document.createElement('span')
  snapshotLanguageText.textContent = 'Snapshot language'
  const snapshotLanguageSelect = document.createElement('select')
  snapshotLanguageSelect.className = 'chat-voice-favorite-select'
  snapshotLanguageSelect.setAttribute('aria-label', 'Community snapshot language')
  for (const [value, label] of [['', 'All languages'], ['en', '🇺🇸 English'], ['es', '🇪🇸 Spanish'], ['ar', '🇸🇦 Arabic'], ['ru', '🇷🇺 Russian'], ['ja', '🇯🇵 Japanese'], ['pt', '🇧🇷 Portuguese'], ['zh', '🇨🇳 Chinese'], ['fr', '🇫🇷 French'], ['it', '🇮🇹 Italian']] as const) {
    const option = document.createElement('option')
    option.value = value
    option.textContent = label
    snapshotLanguageSelect.appendChild(option)
  }
  const snapshotLanguageHint = document.createElement('span')
  snapshotLanguageHint.className = 'chat-voice-toggle-hint'
  snapshotLanguageHint.textContent = 'Top-100 snapshot is drawn only from voices matching this language (all = any language).'
  snapshotLanguageRow.append(snapshotLanguageText, snapshotLanguageSelect, snapshotLanguageHint)
  autoVoicePoolActions.append(autoVoicePoolRefresh, communityPoolStatus)
  const fishKeyRow = document.createElement('div')
  fishKeyRow.className = 'chat-voice-key-row'
  const fishKeyText = document.createElement('span')
  fishKeyText.textContent = 'Fish API key'
  const fishKeyInput = document.createElement('input')
  fishKeyInput.type = 'password'
  fishKeyInput.autocomplete = 'off'
  fishKeyInput.spellcheck = false
  fishKeyInput.placeholder = 'New Fish Audio API key'
  fishKeyInput.setAttribute('aria-label', 'New Fish Audio API key')
  const fishKeySave = document.createElement('button')
  fishKeySave.type = 'button'
  fishKeySave.className = 'chat-voice-add-button'
  fishKeySave.textContent = 'Save key'
  const fishKeyRemove = document.createElement('button')
  fishKeyRemove.type = 'button'
  fishKeyRemove.className = 'chat-voice-add-button'
  fishKeyRemove.textContent = 'Remove'
  fishKeyRemove.hidden = true
  const fishKeyStatus = document.createElement('span')
  fishKeyStatus.className = 'chat-voice-toggle-hint'
  fishKeyStatus.textContent = 'No Fish API key stored'
  const fishKeyHint = document.createElement('span')
  fishKeyHint.className = 'chat-voice-toggle-hint'
  fishKeyHint.textContent = 'The key is stored only in your global voice settings and is never shown again; only its last four characters identify it here.'
  fishKeyRow.append(fishKeyText, fishKeyInput, fishKeySave, fishKeyRemove, fishKeyStatus, fishKeyHint)
  const autoPlaybackLabel = document.createElement('label')
  autoPlaybackLabel.className = 'chat-voice-toggle'
  const autoPlaybackToggle = document.createElement('input')
  autoPlaybackToggle.type = 'checkbox'
  const autoPlaybackCopy = document.createElement('span')
  autoPlaybackCopy.className = 'chat-voice-toggle-copy'
  const autoPlaybackText = document.createElement('span')
  autoPlaybackText.textContent = 'Automatically play new messages and rerolls'
  const autoPlaybackHint = document.createElement('span')
  autoPlaybackHint.className = 'chat-voice-toggle-hint'
  autoPlaybackHint.textContent = 'Play new assistant messages and foreground rerolls as they arrive. You can also hold a message play button to toggle this. Your browser may require a click before audio can start.'
  autoPlaybackCopy.append(autoPlaybackText, autoPlaybackHint)
  autoPlaybackLabel.append(autoPlaybackToggle, autoPlaybackCopy)
  const speakerDebugLabel = document.createElement('label')
  speakerDebugLabel.className = 'chat-voice-toggle'
  const speakerDebugToggle = document.createElement('input')
  speakerDebugToggle.type = 'checkbox'
  speakerDebugToggle.setAttribute('aria-label', 'Show speaker assignment debug log')
  const speakerDebugCopy = document.createElement('span')
  speakerDebugCopy.className = 'chat-voice-toggle-copy'
  const speakerDebugText = document.createElement('span')
  speakerDebugText.textContent = 'Speaker assignment debug'
  const speakerDebugHint = document.createElement('span')
  speakerDebugHint.className = 'chat-voice-toggle-hint'
  speakerDebugHint.textContent = 'Records both Jev passes, the turn matrix, narrative cues, dialogue-run review, inheritance, fallbacks, aliases, and the final voice route for every segment.'
  speakerDebugCopy.append(speakerDebugText, speakerDebugHint)
  speakerDebugLabel.append(speakerDebugToggle, speakerDebugCopy)
  const skipNarrationLabel = document.createElement('label')
  skipNarrationLabel.className = 'chat-voice-toggle'
  const skipNarrationToggle = document.createElement('input')
  skipNarrationToggle.type = 'checkbox'
  const skipNarrationCopy = document.createElement('span')
  skipNarrationCopy.className = 'chat-voice-toggle-copy'
  const skipNarrationText = document.createElement('span')
  skipNarrationText.textContent = 'Skip narration audio'
  const skipNarrationHint = document.createElement('span')
  skipNarrationHint.className = 'chat-voice-toggle-hint'
  skipNarrationHint.textContent = 'Generate dialogue only. Narration still provides speaker context; existing saved audio is unchanged until regenerated.'
  skipNarrationCopy.append(skipNarrationText, skipNarrationHint)
  skipNarrationLabel.append(skipNarrationToggle, skipNarrationCopy)
  const speakerDebugOutput = document.createElement('textarea')
  speakerDebugOutput.className = 'chat-voice-debug-output'
  speakerDebugOutput.readOnly = true
  speakerDebugOutput.hidden = true
  speakerDebugOutput.placeholder = 'Generate TTS to see the turn matrix, discourse review, inheritance, and voice-route trace.'
  speakerDebugOutput.setAttribute('aria-label', 'Speaker assignment debug log')
  const debugActions = document.createElement('div')
  debugActions.className = 'chat-voice-debug-actions'
  const copyReportButton = document.createElement('button')
  copyReportButton.type = 'button'
  copyReportButton.className = 'chat-voice-copy-report-button'
  copyReportButton.textContent = 'Copy Report'
  copyReportButton.addEventListener('click', () => { void copyDebugReport() })
  const downloadReportButton = document.createElement('button')
  downloadReportButton.type = 'button'
  downloadReportButton.className = 'chat-voice-copy-report-button'
  downloadReportButton.textContent = 'Download Report'
  downloadReportButton.addEventListener('click', () => {
    try {
      setStatus(downloadDebugReport(speakerDebugOutput.value, hostDocument) ? 'Debug report download started.' : 'The debug log is empty.')
    } catch (error) {
      setStatus(error instanceof Error ? `Could not download debug report: ${error.message}` : 'Could not download debug report.', 'error')
    }
  })
  debugActions.append(copyReportButton, downloadReportButton)
  // Reduction components stay conditional in the backend (global voice settings honor
  // chatVoiceReductionComponents); no toggle UI is exposed to end users.
  let reductionComponents: ReductionComponentMap = { ...FULL_REDUCTION_COMPONENTS }
  const advancedHint = document.createElement('div')
  advancedHint.className = 'chat-voice-hint'
  advancedHint.textContent = 'Concurrency starts at one and adapts up to the selected maximum. Dense short-segment runs stay at one request at a time, while sustained long runs increase gradually. Larger buffers reduce pauses but delay playback. The wait budget controls cumulative rate-limit cooldowns.'
  advancedBody.append(
    saveAudioField.field,
    playbackBufferField.field,
    concurrentGenerationField.field,
    rateLimitWaitField.field,
    ghostLifetimeField.field,
    speakerLookbackField.field,
    autoCastingLabel,
    autoVoicePoolField.field,
    snapshotLanguageRow,
    autoVoicePoolActions,
    fishKeyRow,
    autoPlaybackLabel,
    autoPlaybackDelayField.field,
    skipNarrationLabel,
    speakerDebugLabel,
    debugActions,
    speakerDebugOutput,
    advancedHint,
  )

  let applyingState = false
  let activeChat: ActiveChatState | null = null
  const autoPlaybackSeenGenerations = new Set<string>()
  const autoPlaybackSeenMessages = new Set<string>()
  let autoPlaybackQueue: Promise<void> = Promise.resolve()
  const autoPlaybackRequests = new AutoplayRequestRegistry()
  let autoPlaybackDisposed = false
  let autoPlaybackEpoch = 0
  let connections: TtsConnection[] = []
  let lumiverseConnectionId = ''
  let savingGlobalConnection = false
  let globalConnectionVersion = 0
  let defaultNarratorVoice = ''
  let defaultUserVoice = ''
  let localLumiaOocVoice = ''
  let useGlobalLumiaOocVoice = true
  let lumiaOocVoice = ''
  let lumiaOocVoiceDirty = false
  let lumiaOocVoiceSaveTimer: ReturnType<typeof setTimeout> | null = null
  let favoriteVoices: FavoriteVoice[] = []
  let favoritesSaving = false
  let editingFavoriteVoiceId: string | null = null
  // Which favorite rows have their metadata details panel expanded.
  // Kept across re-renders (which happen on every save) so editing
  // metadata does not collapse the panel under the user.
  const favoriteDetailsOpen = new Set<string>()
  // Fish community voices. The pool dropdown is only visible when the
  // user has chosen Fish vocal tags; otherwise the UI stays as it was.
  let fishApiKey = ''
  let communityVoiceLanguage = ''
  let autoVoiceCastingPool: 'favorite' | 'community' = 'favorite'
  let communityVoices: FavoriteVoice[] = []
  let communityVoicesAt = ''
  let voicesTab: 'community' | 'favorite' = 'community'
  let communitySearchTitle = ''
  let communitySearchTags: string[] = []
  let communitySearchLanguage: string[] = []
  let communitySortBy: 'score' | 'task_count' | 'created_at' = 'score'
  let communityPage = 1
  let communityItems: CommunityVoice[] = []
  let communityTotal = 0
  let communityHasMore = false
  let communityLoading = false
  let communityBest = false
  let communityBestItems: CommunityVoice[] = []
  let communityAutoSeeded = false
  let previewController: AbortController | null = null
  let previewAudio: HTMLAudioElement | null = null
  let voicePreviewContext: AudioContext | null = null
  let previewUrl: string | null = null
  const favoritePickers = new Set<HTMLSelectElement>()
  const favoritePickerViews = new WeakMap<HTMLSelectElement, { details: HTMLDetailsElement; summary: HTMLElement; options: HTMLDivElement }>()
  let openFavoritePicker: HTMLDetailsElement | null = null
  const closeFavoritePickerOnOutsideClick = (event: Event) => {
    if (openFavoritePicker && !event.composedPath().includes(openFavoritePicker)) openFavoritePicker.open = false
  }
  const closeFavoritePickerOnEscape = (event: KeyboardEvent) => {
    if (event.key !== 'Escape' || !openFavoritePicker) return
    const summary = openFavoritePicker.querySelector<HTMLElement>('summary')
    openFavoritePicker.open = false
    summary?.focus()
  }
  hostDocument.addEventListener('pointerdown', closeFavoritePickerOnOutsideClick)
  hostDocument.addEventListener('keydown', closeFavoritePickerOnEscape)
  let localNarratorVoice = ''
  let localUserVoice = ''
  let useGlobalNarratorVoice = true
  let useGlobalUserVoice = true
  let narratorGlobalSaveTimer: ReturnType<typeof setTimeout> | null = null
  let userGlobalSaveTimer: ReturnType<typeof setTimeout> | null = null
  let savingNarratorGlobalVoice = false
  let savingUserGlobalVoice = false
  let saveGeneratedAudio = true
  let savedAudioLimit = DEFAULT_SAVED_AUDIO_LIMIT
  let savingAudioPreference = false
  let savingAudioLimit = false
  let skippedTrackerTags = ''
  let skippedTrackerTagsDirty = false
  let savingSkippedTrackerTags = false
  let skippedTrackerTagsSaveTimer: ReturnType<typeof setTimeout> | null = null
  let explicitSpeakerTags = ''
  let customSpeechMarkings = ''
  let customSpeechMarkingsDirty = false
  let customSpeechMarkingsSaveTimer: ReturnType<typeof setTimeout> | null = null
  let pronunciationRules = ''
  let pronunciationDirty = false
  let pronunciationSaveTimer: ReturnType<typeof setTimeout> | null = null
  let explicitSpeakerTagsDirty = false
  let explicitSpeakerTagsSaveTimer: ReturnType<typeof setTimeout> | null = null
  let speakerParsingMode: 'off' | 'ambiguous' = 'ambiguous'
  let ttsTagStyle: PlaybackPreferences['ttsTagStyle'] = 'off'
  let ttsTagPlacement: 'jev' | 'llm' = 'jev'
  let tagLlmConnectionId = ''
  let tagLlmModel = ''
  let llmConnections: LlmConnection[] = []
  /** Connection the vocal-tag model combobox is currently bound to. */
  let tagLlmModelConnectionId = ''
  let tagLlmModelComboboxEnabled = false
  const tagPlacementCache = new Map<string, string>()
  let decisionConnectionsKnown = false
  let decisionConnectionAvailable = false
  let decisionConnectionName = ''
  let decisionStatusFailed = false
  let llmSettingsSaveTimer: ReturnType<typeof setTimeout> | null = null
  let savingLlmSettings = false
  let playbackBufferSegments = DEFAULT_PLAYBACK_BUFFER_SEGMENTS
  let concurrentGenerationLimit = DEFAULT_CONCURRENT_GENERATIONS
  let rateLimitWaitSeconds = DEFAULT_RATE_LIMIT_WAIT_SECONDS
  let autoVoiceCasting = true
  let autoPlayback = false
  let autoPlaybackDelaySeconds = 0
  const playbackStartup = new PlaybackStartupGuard()
  let ghostVoiceLifetime = GHOST_VOICE_LIFETIME_MESSAGES
  let speakerLookback = DEFAULT_SPEAKER_LOOKBACK
  let ghostLifetimeLoaded = false
  let speakerAssignmentDebug = false
  let skipNarration = false
  let advancedSettingsSaveTimer: ReturnType<typeof setTimeout> | null = null
  let savingAdvancedSettings = false
  let saveTimer: ReturnType<typeof setTimeout> | null = null
  let editRevision = 0
  let dirty = false
  let scanning = false
  let activePlayback: {
    messageId: string
    controller: AbortController
    synthesisController: AbortController | null
    context: AudioContext
    source: AudioBufferSourceNode | null
    persistenceState: 'disabled' | 'not-started' | 'pending' | 'saved' | 'failed'
    persistenceError: string | null
    playbackStopped: boolean
    playbackFinished: boolean
    audibleDone: Promise<void>
    finishAudible: () => void
  } | null = null
  const backgroundSynthesisControllers = new Set<AbortController>()
  const backgroundSynthesisByMessage = new Map<string, AbortController>()
  const synthesisPacers = new Map<string, SynthesisPacer>()
  function synthesisPacerFor(connectionId: string): SynthesisPacer {
    let pacer = synthesisPacers.get(connectionId)
    if (!pacer) {
      pacer = {
        nextStartAt: 0,
        startQueue: Promise.resolve(),
        recentStarts: [],
        windowRequestLimit: null,
        windowLimitExpiresAt: 0,
      }
      synthesisPacers.set(connectionId, pacer)
    }
    return pacer
  }
  const connectionVoiceGates = new Map<string, ConnectionVoiceGate>()
  type SynthesisTask = () => Promise<void>
  const foregroundSynthesisQueue: SynthesisTask[] = []
  const backgroundSynthesisQueue: SynthesisTask[] = []
  const adaptiveSynthesisLimits = new Map<symbol, number>()
  let activeSynthesisTasks = 0

  function effectiveSynthesisLimit(): number {
    return adaptiveSynthesisLimits.size > 0
      ? Math.max(...adaptiveSynthesisLimits.values())
      : concurrentGenerationLimit
  }

  function drainSynthesisQueue(): void {
    while (activeSynthesisTasks < effectiveSynthesisLimit()) {
      const next = foregroundSynthesisQueue.shift() ?? backgroundSynthesisQueue.shift()
      if (!next) return
      activeSynthesisTasks += 1
      void next().finally(() => {
        activeSynthesisTasks -= 1
        drainSynthesisQueue()
      })
    }
  }

  function runSynthesisTask<T>(task: () => Promise<T>, foreground: boolean): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const queued = async () => {
        try {
          resolve(await task())
        } catch (error) {
          reject(error)
        }
      }
      const queue = foreground ? foregroundSynthesisQueue : backgroundSynthesisQueue
      queue.push(queued)
      drainSynthesisQueue()
    })
  }
  const inFlight = new Set<number>()
  const characterInputs = new Map<string, SpindleTextInputHandle>()
  const characterVoiceDisplays = new Map<string, HTMLButtonElement>()
  const ghostVoiceEditors = new Map<string, { input: SpindleTextInputHandle; display: HTMLButtonElement }>()
  let editingCharacterVoiceId: string | null = null
  let lastContextMessageId: string | null = null
  const nativeButtonStates = new Map<HTMLButtonElement, PlaybackButtonState>()
  const pendingMessageRequests = new Map<string, {
    resolve: (message: PlaybackMessage) => void
    reject: (error: Error) => void
    timer: ReturnType<typeof setTimeout>
  }>()
  const pendingSoundLibrary = new Map<string, { resolve: (value: SoundLibraryPayload) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout>; onProgress?: (progress: NonNullable<SoundLibraryPayload['plannerProgress']>) => void }>()
  let soundLibrarySequence = 0
  let soundPreviewContext: AudioContext | null = null
  let soundPreviewSource: AudioBufferSourceNode | null = null
  let externalSoundPreview: HTMLAudioElement | null = null
  let externalSoundPreviewObjectUrl: string | null = null
  let soundPreviewId: string | null = null
  let soundPreviewProgress = ''
  const soundPreviewButtons = new Map<string, HTMLButtonElement>()
  const externalSoundPreviewButtons = new Map<string, HTMLButtonElement>()
  let soundPreviewGeneration = 0
  let soundLibraryDisposed = false
  const soundPreviewCache = new SoundPreviewCache()
  const pendingStateRequests = new Map<string, {
    chatId: string | null
    resolve: (chat: ActiveChatState | null) => void
    reject: (error: Error) => void
    timer: ReturnType<typeof setTimeout>
  }>()
  const pendingSpeakerParseRequests = new Map<string, {
    resolve: (review: SpeakerParseReview) => void
    reject: (error: Error) => void
    timer: ReturnType<typeof setTimeout>
  }>()
  const pendingDecisionStatusRequests = new Map<string, {
    resolve: (status: DecisionConnectionStatus) => void
    reject: (error: Error) => void
    timer: ReturnType<typeof setTimeout>
  }>()
  const pendingLlmConnectionRequests = new Map<string, {
    resolve: (connections: LlmConnection[]) => void
    reject: (error: Error) => void
    timer: ReturnType<typeof setTimeout>
  }>()
  const pendingTagPlacementRequests = new Map<string, {
    resolve: (placements: Array<{
      id: string
      text: string
      emotionTag?: string
      modulationTag?: string
    }>) => void
    reject: (error: Error) => void
    timer: ReturnType<typeof setTimeout>
  }>()
  const pendingUncastRequests = new Map<string, {
    resolve: (assignments: UncastVoiceAssignment[]) => void
    reject: (error: Error) => void
    timer: ReturnType<typeof setTimeout>
  }>()
  let uncastRequestSequence = 0
  let messageRequestSequence = 0
  let stateRequestSequence = 0
  let speakerParseRequestSequence = 0
  let decisionStatusRequestSequence = 0
  let llmConnectionRequestSequence = 0
  let tagPlacementRequestSequence = 0

  const setStatus = (message: string, state: 'normal' | 'saved' | 'error' = 'normal') => {
    status.textContent = message
    status.dataset.state = state
  }

  let savingEventSounds = false
  let savingAmbienceSounds = false
  let savingMissingSounds = false
  let savingAutoSoundLookup = false
  let savingSoundStartupWait = false
  let savingSoundVolumes = 0
  let eventSoundVolume = DEFAULT_EVENT_VOLUME
  let ambienceSoundVolume = DEFAULT_AMBIENCE_VOLUME
  let narratorVolume = 1
  let characterVolume = 1
  let globalSpeechVolume = 1
  let speechVolumes: Record<string, number> = {}
  let volumeSettingsDirty = false
  let volumeSettingsRevision = 0
  const roleVolumeControls = new Map<string, ReturnType<typeof makeSpeechVolumeControl>>()
  let globalSpeechSpeed = 0
  let speechSpeedOffsets: Record<string, number> = {}
  let previewBaseSpeed = 1
  let speedSettingsDirty = false
  let speedSettingsRevision = 0
  const roleSpeedControls = new Map<string, ReturnType<typeof makeSpeechSpeedControl>>()
  // Persisted open/closed state for the collapsible speed & volume sections, so
  // a cast re-render (which rebuilds each card) does not re-collapse them.
  const openSpeakerTuning = new Set<string>()
  const speedLabel = (label: string, value: number) => `${label}: ${value > 0 ? '+' : ''}${value}%`
  function updateSpeechSpeedControl(control: ReturnType<typeof makeSpeechSpeedControl>, label: string, value: number): void {
    control.input.value = String(value)
    control.value.textContent = speedLabel(label, value)
  }
  function refreshRoleSpeedControls(): void {
    for (const [id, control] of roleSpeedControls) {
      const value = activeChat ? speechSpeedOffsets[speechSpeedKey(activeChat.id, id)] ?? 0 : 0
      control.input.disabled = !activeChat
      updateSpeechSpeedControl(control, 'Voice speed', value)
    }
  }
  function makeIndividualSpeedControl(id: string, label: string, role = false): HTMLElement {
    const control = makeSpeechSpeedControl('Voice speed')
    control.input.setAttribute('aria-label', `${label} speed adjustment`)
    const chatId = activeChat?.id ?? ''
    const getKey = () => speechSpeedKey(role ? activeChat?.id ?? '' : chatId, id)
    control.input.disabled = !(role ? activeChat?.id : chatId)
    updateSpeechSpeedControl(control, 'Voice speed', speechSpeedOffsets[getKey()] ?? 0)
    if (role) roleSpeedControls.set(id, control)
    control.input.addEventListener('input', () => {
      const value = readSpeechSpeedOffset(control.input.valueAsNumber)
      speechSpeedOffsets[getKey()] = value
      speedSettingsDirty = true
      speedSettingsRevision++
      updateSpeechSpeedControl(control, 'Voice speed', value)
    })
    control.input.addEventListener('change', () => {
      const key = getKey()
      const value = speechSpeedOffsets[key] ?? 0
      const revision = speedSettingsRevision
      void updateVoiceSettings(current => ({ ...current, chatVoiceSpeechSpeedOffsets: { ...readSpeechSpeedOffsets(current.chatVoiceSpeechSpeedOffsets), [key]: value } }))
        .then(() => { if (revision === speedSettingsRevision) speedSettingsDirty = false })
        .catch(error => setStatus(error instanceof Error ? error.message : 'Could not save voice speed.', 'error'))
    })
    return control.container
  }
  globalSpeechSpeedControl.input.addEventListener('input', () => {
    globalSpeechSpeed = readSpeechSpeedOffset(globalSpeechSpeedControl.input.valueAsNumber)
    speedSettingsDirty = true
    speedSettingsRevision++
    updateSpeechSpeedControl(globalSpeechSpeedControl, 'Global speech speed', globalSpeechSpeed)
  })
  globalSpeechSpeedControl.input.addEventListener('change', () => {
    const value = globalSpeechSpeed
    const revision = speedSettingsRevision
    void updateVoiceSettings(current => ({ ...current, chatVoiceGlobalSpeechSpeed: value }))
      .then(() => { if (revision === speedSettingsRevision) speedSettingsDirty = false })
      .catch(error => setStatus(error instanceof Error ? error.message : 'Could not save speech speed.', 'error'))
  })
  function updateSoundVolumeControl(control: { input: HTMLInputElement; value: HTMLElement }, label: string, volume: number): void {
    const percent = Math.round(volume * 100)
    control.input.value = String(percent)
    control.value.textContent = `${label}: ${percent}%`
  }
  function individualSpeechVolume(chatId: string, id: string): number {
    return speechVolumes[speechSpeedKey(chatId, id)] ?? (id === '@narrator' ? narratorVolume : characterVolume)
  }
  function refreshRoleVolumeControls(): void {
    for (const [id, control] of roleVolumeControls) {
      control.input.disabled = !activeChat
      updateSoundVolumeControl(control, 'Voice volume', activeChat ? individualSpeechVolume(activeChat.id, id) : 1)
    }
  }
  function makeIndividualVolumeControl(id: string, label: string, role = false): HTMLElement {
    const control = makeSpeechVolumeControl('Voice volume')
    control.input.setAttribute('aria-label', `${label} volume`)
    const chatId = activeChat?.id ?? ''
    const getChatId = () => role ? activeChat?.id ?? '' : chatId
    control.input.disabled = !getChatId()
    updateSoundVolumeControl(control, 'Voice volume', individualSpeechVolume(getChatId(), id))
    if (role) roleVolumeControls.set(id, control)
    control.input.addEventListener('input', () => {
      const value = readSpeechVolume(control.input.valueAsNumber / 100)
      speechVolumes[speechSpeedKey(getChatId(), id)] = value
      volumeSettingsDirty = true
      volumeSettingsRevision++
      updateSoundVolumeControl(control, 'Voice volume', value)
    })
    control.input.addEventListener('change', () => {
      const key = speechSpeedKey(getChatId(), id)
      const value = speechVolumes[key] ?? 1
      const revision = volumeSettingsRevision
      void updateVoiceSettings(current => ({ ...current, chatVoiceSpeechVolumes: { ...readSpeechVolumes(current.chatVoiceSpeechVolumes), [key]: value } }))
        .then(() => { if (revision === volumeSettingsRevision) volumeSettingsDirty = false })
        .catch(error => setStatus(error instanceof Error ? error.message : 'Could not save voice volume.', 'error'))
    })
    return control.container
  }
  globalSpeechVolumeControl.input.addEventListener('input', () => {
    globalSpeechVolume = readSpeechVolume(globalSpeechVolumeControl.input.valueAsNumber / 100)
    volumeSettingsDirty = true
    volumeSettingsRevision++
    updateSoundVolumeControl(globalSpeechVolumeControl, 'Global speech volume', globalSpeechVolume)
  })
  globalSpeechVolumeControl.input.addEventListener('change', () => {
    const value = globalSpeechVolume
    const revision = volumeSettingsRevision
    void updateVoiceSettings(current => ({ ...current, chatVoiceGlobalSpeechVolume: value }))
      .then(() => { if (revision === volumeSettingsRevision) volumeSettingsDirty = false })
      .catch(error => setStatus(error instanceof Error ? error.message : 'Could not save speech volume.', 'error'))
  })
  for (const [control, kind, label] of [
    [eventSoundVolumeControl, 'event', 'Event volume'],
    [ambienceSoundVolumeControl, 'ambience', 'Ambience volume'],
  ] as const) {
    control.input.addEventListener('input', () => {
      const volume = readSoundVolume(control.input.valueAsNumber / 100, kind === 'event' ? DEFAULT_EVENT_VOLUME : DEFAULT_AMBIENCE_VOLUME)
      if (kind === 'event') eventSoundVolume = volume
      else if (kind === 'ambience') ambienceSoundVolume = volume
      updateSoundVolumeControl(control, label, volume)
    })
    control.input.addEventListener('change', () => {
      const volume = kind === 'event' ? eventSoundVolume : ambienceSoundVolume
      const key = kind === 'event' ? 'chatVoiceEventSoundVolume' : 'chatVoiceAmbienceSoundVolume'
      savingSoundVolumes++
      void updateVoiceSettings(current => ({ ...current, [key]: volume }))
        .catch(error => { setStatus(error instanceof Error ? error.message : 'Could not save sound volume.', 'error') })
        .finally(() => { savingSoundVolumes-- })
    })
  }
  eventSoundsToggle.addEventListener('change', () => {
    const enabled = eventSoundsToggle.checked
    savingEventSounds = true
    eventSoundsToggle.disabled = true
    void updateVoiceSettings(current => ({ ...current, chatVoiceEventSounds: enabled }))
      .catch(error => { eventSoundsToggle.checked = !enabled; setStatus(error instanceof Error ? error.message : 'Could not save sound settings.', 'error') })
      .finally(() => { savingEventSounds = false; eventSoundsToggle.disabled = false })
  })
  ambienceSoundsToggle.addEventListener('change', () => {
    const enabled = ambienceSoundsToggle.checked
    savingAmbienceSounds = true
    ambienceSoundsToggle.disabled = true
    void updateVoiceSettings(current => ({ ...current, chatVoiceAmbienceSounds: enabled }))
      .catch(error => { ambienceSoundsToggle.checked = !enabled; setStatus(error instanceof Error ? error.message : 'Could not save ambience settings.', 'error') })
      .finally(() => { savingAmbienceSounds = false; ambienceSoundsToggle.disabled = false })
  })
  missingSoundsToggle.addEventListener('change', () => {
    const enabled = missingSoundsToggle.checked
    savingMissingSounds = true; missingSoundsToggle.disabled = true
    void updateVoiceSettings(current => ({ ...current, chatVoiceSuggestMissingSounds: enabled }))
      .catch(error => { missingSoundsToggle.checked = !enabled; setStatus(error instanceof Error ? error.message : 'Could not save suggestion settings.', 'error') })
      .finally(() => { savingMissingSounds = false; missingSoundsToggle.disabled = false })
  })
  autoSoundLookupToggle.addEventListener('change', () => {
    const enabled = autoSoundLookupToggle.checked
    savingAutoSoundLookup = true; autoSoundLookupToggle.disabled = true
    void updateVoiceSettings(current => ({ ...current, chatVoiceAutoSoundLookup: enabled }))
      .catch(error => { autoSoundLookupToggle.checked = !enabled; setStatus(error instanceof Error ? error.message : 'Could not save automatic sound lookup.', 'error') })
      .finally(() => { savingAutoSoundLookup = false; autoSoundLookupToggle.disabled = false })
  })
  soundStartupWaitInput.addEventListener('change', () => {
    const seconds = Math.min(10, Math.max(0, Math.round(Number(soundStartupWaitInput.value) || 0)))
    soundStartupWaitInput.value = String(seconds)
    savingSoundStartupWait = true; soundStartupWaitInput.disabled = true
    void updateVoiceSettings(current => ({ ...current, chatVoiceSoundStartupWaitSeconds: seconds }))
      .catch(error => setStatus(error instanceof Error ? error.message : 'Could not save sound startup wait.', 'error'))
      .finally(() => { savingSoundStartupWait = false; soundStartupWaitInput.disabled = false })
  })

  function soundLibraryRequest(type: string, fields: Record<string, unknown> = {}, onProgress?: (progress: NonNullable<SoundLibraryPayload['plannerProgress']>) => void): Promise<SoundLibraryPayload> {
    const requestId = `sound-${Date.now().toString(36)}-${++soundLibrarySequence}`
    return new Promise((resolve, reject) => {
      const timeoutMs = soundRequestTimeoutMs(type)
      const timer = setTimeout(() => { pendingSoundLibrary.delete(requestId); reject(new Error(`${type === 'chat_voice_sound_scene_plan' ? 'Sound planner frontend request' : 'Sound library request'} timed out after ${timeoutMs}ms.`)) }, timeoutMs)
      pendingSoundLibrary.set(requestId, { resolve, reject, timer, onProgress })
      ctx.sendToBackend({ type, requestId, ...fields })
    })
  }

  async function uploadFavoriteSound(favorite: NewFavoriteSound, bytes: Uint8Array, automatic = false): Promise<FavoriteSound | undefined> {
    if (bytes.length <= 2 * 1024 * 1024) {
      let binary = ''
      for (let index = 0; index < bytes.length; index += 8192) binary += String.fromCharCode(...bytes.subarray(index, index + 8192))
      return (await soundLibraryRequest('chat_voice_sound_library_add', { favorite, audio: btoa(binary), automatic })).favorite
    }
    const begin = await soundLibraryRequest('chat_voice_sound_upload_begin', { size: bytes.length })
    if (!begin.uploadId) throw new Error('Could not start sound upload.')
    const uploadId = begin.uploadId
    try {
      for (let offset = 0; offset < bytes.length; offset += SOUND_TRANSFER_CHUNK_BYTES) {
        const part = bytes.subarray(offset, offset + SOUND_TRANSFER_CHUNK_BYTES)
        let binary = ''
        for (let index = 0; index < part.length; index += 8192) binary += String.fromCharCode(...part.subarray(index, index + 8192))
        await soundLibraryRequest('chat_voice_sound_upload_chunk', { uploadId, offset, audio: btoa(binary) })
      }
      return (await soundLibraryRequest('chat_voice_sound_upload_finish', { uploadId, favorite, automatic })).favorite
    } catch (error) {
      void soundLibraryRequest('chat_voice_sound_upload_cancel', { uploadId }).catch(() => undefined)
      throw error
    }
  }

  async function downloadFreesoundPreview(url: string): Promise<Uint8Array<ArrayBuffer>> {
    const cached = soundPreviewCache.get(url)
    if (cached) return cached
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 30_000)
    try {
      const response = await fetch(url, { credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', signal: controller.signal })
      if (!response.ok || !response.body) throw new Error('Freesound preview download is unavailable.')
      const size = Number(response.headers.get('content-length'))
      if (Number.isFinite(size) && size > MAX_FAVORITE_SOUND_BYTES) throw new Error('The preview exceeds 48 MiB.')
      const reader = response.body.getReader()
      const chunks: Uint8Array[] = []
      let total = 0
      try {
        while (true) {
          const { value, done } = await reader.read()
          if (done) break
          total += value.byteLength
          if (total > MAX_FAVORITE_SOUND_BYTES) throw new Error('The preview exceeds 48 MiB.')
          chunks.push(value)
        }
      } catch (error) { await reader.cancel().catch(() => undefined); throw error }
      if (!total) throw new Error('The Freesound preview was empty.')
      const bytes = new Uint8Array(total)
      let offset = 0
      for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length }
      return bytes
    } finally { clearTimeout(timer) }
  }

  let freesoundPage = 1
  let freesoundSearchQuery = ''
  let freesoundPageResults: FreesoundSearchResult[] = []
  async function searchFreesound(next: boolean): Promise<void> {
    const query = next ? freesoundSearchQuery : freesoundQuery.value.trim()
    if (!query) { setStatus('Enter a Freesound search first.', 'error'); return }
    if (!next) { freesoundPage = 1; freesoundSearchQuery = query }
    freesoundSearchButton.disabled = true
    freesoundMore.disabled = true
    stopSoundPreview()
    externalSoundPreviewButtons.clear()
    freesoundResults.replaceChildren()
    const loading = document.createElement('div'); loading.className = 'chat-voice-hint'; loading.textContent = 'Searching Freesound…'; freesoundResults.append(loading)
    try {
      const response = await soundLibraryRequest('chat_voice_freesound_search', { query, page: freesoundPage })
      if (soundLibraryDisposed) return
      freesoundResults.replaceChildren()
      freesoundPageResults = Array.isArray(response.results) ? response.results : []
      freesoundMore.hidden = !response.hasMore
      renderFreesoundPage()
    } catch (error) {
      if (!soundLibraryDisposed) { loading.textContent = error instanceof Error ? error.message : 'Could not search Freesound.'; freesoundResults.replaceChildren(loading); freesoundMore.hidden = true }
    } finally { freesoundSearchButton.disabled = false; freesoundMore.disabled = false }
  }
  function renderFreesoundPage(): void {
      freesoundResults.replaceChildren()
      const results = freesoundPageResults.filter(item => licenseFilter.value === 'all' || (licenseFilter.value === 'supported' ? isFreesoundImportLicense(item.license) : licenseFilter.value === 'cc0' ? isFreesoundCc0(item.license) : isFreesoundImportLicense(item.license) && !isFreesoundCc0(item.license)))
      if (!results.length) { const empty = document.createElement('div'); empty.className = 'chat-voice-hint'; empty.textContent = 'No matching results on this page.'; freesoundResults.append(empty) }
      for (const item of results) {
        if (!Number.isSafeInteger(item.id) || item.id < 1) continue
        const row = document.createElement('div'); row.className = 'chat-voice-favorite-row'
        const link = document.createElement('a')
        link.href = `https://freesound.org/s/${item.id}/`; link.target = '_blank'; link.rel = 'noopener noreferrer'; link.textContent = item.name
        const info = document.createElement('div'); info.className = 'chat-voice-hint'
        info.textContent = `By ${item.username} · ${item.duration.toFixed(1)} seconds · ${item.license}`
        row.append(link, info)
        const previewUrl = safeFreesoundPreviewUrl(item.previewUrl, item.id)
        if (previewUrl) {
          const id = `freesound:${item.id}`
          const preview = document.createElement('button'); preview.type = 'button'; preview.className = 'chat-voice-preview-button'
          externalSoundPreviewButtons.set(id, preview); updateSoundPreviewButton(id)
          preview.addEventListener('click', () => {
            if (soundPreviewId === id) { stopSoundPreview(); return }
            stopSoundPreview(); stopVoicePreview()
            const generation = soundPreviewGeneration
            soundPreviewId = id; soundPreviewProgress = 'Loading'; updateSoundPreviewButton(id)
            const cached = soundPreviewCache.get(previewUrl)
            externalSoundPreviewObjectUrl = cached ? URL.createObjectURL(new Blob([cached], { type: 'audio/mpeg' })) : null
            const audio = new Audio(externalSoundPreviewObjectUrl ?? previewUrl)
            externalSoundPreview = audio
            audio.onplaying = () => { if (generation === soundPreviewGeneration) { soundPreviewProgress = ''; updateSoundPreviewButton(id) } }
            audio.onended = () => { if (generation === soundPreviewGeneration) stopSoundPreview() }
            audio.onerror = () => { if (generation === soundPreviewGeneration) { stopSoundPreview(); setStatus('Could not play the Freesound preview.', 'error') } }
            void audio.play().catch(() => { if (generation === soundPreviewGeneration) { stopSoundPreview(); setStatus('Could not play the Freesound preview.', 'error') } })
          })
          row.append(preview)
          if (isFreesoundImportLicense(item.license)) {
            const category = document.createElement('select')
            category.setAttribute('aria-label', `Sound type for ${item.name}`)
            for (const [value, label] of [['event', 'Event sound'], ['ambience', 'Ambience']]) {
              const option = document.createElement('option'); option.value = value; option.textContent = label; category.append(option)
            }
            const add = document.createElement('button')
            add.type = 'button'; add.className = 'chat-voice-add-button'; add.textContent = 'Import preview'
            if (item.duration > MAX_FAVORITE_SOUND_SECONDS) { add.disabled = true; add.title = 'Import is limited to 3 minutes.'; const reason = document.createElement('div'); reason.className = 'chat-voice-hint'; reason.textContent = 'Import unavailable: this sound is longer than 3 minutes.'; row.append(reason) }
            add.addEventListener('click', () => { void (async () => {
              add.disabled = true; add.textContent = 'Importing…'
              try {
                const url = safeFreesoundPreviewUrl(item.previewUrl, item.id)
                if (!url || !isFreesoundImportLicense(item.license)) throw new Error('This preview is not available for import.')
                if (item.duration > MAX_FAVORITE_SOUND_SECONDS) throw new Error('Sound must be at most 3 minutes long.')
                const bytes = await downloadFreesoundPreview(url)
                const Context = window.AudioContext ?? (window as typeof window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
                if (!Context) throw new Error('This browser cannot validate audio files.')
                const context = new Context()
                try {
                  const decoded = await context.decodeAudioData(bytes.buffer.slice(0))
                  if (!isSupportedSoundDuration(decoded.duration) || decoded.numberOfChannels > 2) throw new Error('Preview must be mono or stereo and at most 3 minutes.')
                } finally { await context.close().catch(() => undefined) }
                if (!soundLibraryDisposed) soundPreviewCache.put(url, bytes)
                await uploadFavoriteSound({ name: item.name.trim().slice(0, 120), description: '', tags: item.tags ?? [], kind: category.value === 'ambience' ? 'ambience' : 'event', mime: 'audio/mpeg', provenance: { provider: 'freesound', soundId: item.id, title: item.name, creator: item.username, license: item.license, sourceUrl: `https://freesound.org/s/${item.id}/` } }, bytes)
                await refreshSoundLibrary()
                setStatus('Freesound preview imported to favorites.', 'saved')
              } catch (error) {
                setStatus(error instanceof Error && error.name === 'AbortError' ? 'Freesound preview download timed out.' : error instanceof TypeError ? 'Could not download the preview; your browser or server may block cross-origin requests.' : error instanceof Error ? error.message : 'Could not import the Freesound preview.', 'error')
              } finally { add.disabled = false; add.textContent = 'Import preview' }
            })() })
            row.append(category, add)
          } else {
            const reason = document.createElement('div'); reason.className = 'chat-voice-hint'; reason.textContent = 'Import unavailable: this license is not supported.'; row.append(reason)
          }
        } else {
          const reason = document.createElement('div'); reason.className = 'chat-voice-hint'; reason.textContent = 'Preview and import are unavailable for this result.'; row.append(reason)
        }
        freesoundResults.append(row)
      }
  }
  freesoundSearchButton.addEventListener('click', () => { void searchFreesound(false) })
  freesoundMore.addEventListener('click', () => { freesoundPage++; void searchFreesound(true) })
  licenseFilter.addEventListener('change', renderFreesoundPage)

  async function readSoundAudio(id: string, isCancelled: () => boolean = () => false, onProgress: (received: number, total: number) => void = () => undefined, automatic = false, progressiveContext?: AudioContext, onFirstFrames?: (buffer: AudioBuffer, favorite: FavoriteSound) => void, onNextFrames?: (channels: Float32Array[], startFrame: number, sampleRate: number) => void): Promise<{ favorite: FavoriteSound; bytes: Uint8Array<ArrayBuffer>; decodedBuffer?: AudioBuffer; progressiveGain?: number }> {
    const result = await soundLibraryRequest('chat_voice_sound_library_read', { id, automatic })
    try {
    if (isCancelled()) throw new DOMException('Sound download stopped.', 'AbortError')
    if (!result.favorite || result.favorite.id !== id || !Number.isSafeInteger(result.favorite.bytes) || result.favorite.bytes < 1 || result.favorite.bytes > MAX_FAVORITE_SOUND_BYTES) throw new Error('Invalid sound record.')
    const bytes = new Uint8Array(result.favorite.bytes)
    let decodedBuffer: AudioBuffer | undefined
    let progressive: ProgressiveWavDecoder | undefined
    let progressiveLevel: SoundLevelAccumulator | undefined
    if (progressiveContext && result.favorite.kind === 'ambience' && result.favorite.mime === 'audio/wav' && result.chunked) {
      progressiveLevel = new SoundLevelAccumulator()
      progressive = new ProgressiveWavDecoder(bytes.length, format => {
        const frames = format.dataBytes / format.blockAlign
        if (frames * format.channels * 4 > 128 * 1024 * 1024) throw new Error('Progressive WAV exceeds memory limit.')
        decodedBuffer = progressiveContext.createBuffer(format.channels, frames, format.sampleRate)
      }, (channels, startFrame) => {
        if (!decodedBuffer) throw new Error('Progressive WAV format unavailable.')
        progressiveLevel!.add(channels)
        for (let channel = 0; channel < channels.length; channel++) decodedBuffer.copyToChannel(new Float32Array(channels[channel]), channel, startFrame)
        if (startFrame === 0 && onFirstFrames && channels[0].length < decodedBuffer.length && channels[0].length / decodedBuffer.sampleRate >= 0.3) {
          const first = progressiveContext.createBuffer(channels.length, channels[0].length, decodedBuffer.sampleRate)
          for (let channel = 0; channel < channels.length; channel++) first.copyToChannel(new Float32Array(channels[channel]), channel)
          onFirstFrames(first, result.favorite!)
        }
        if (startFrame > 0 && onNextFrames) onNextFrames(channels, startFrame, decodedBuffer.sampleRate)
      })
    }
    const decodePrefix = (length: number) => {
      if (!progressive) return
      try { progressive.push(bytes.subarray(0, length)) }
      catch { progressive = undefined; decodedBuffer = undefined; progressiveLevel = undefined }
    }
    onProgress(0, bytes.length)
    const decode = (audio: string, offset: number) => {
      const binary = atob(audio)
      if (!binary.length || offset + binary.length > bytes.length) throw new Error('Invalid sound download chunk.')
      for (let i = 0; i < binary.length; i++) bytes[offset + i] = binary.charCodeAt(i)
      return binary.length
    }
    if (!result.chunked) {
      if (!result.audio || decode(result.audio, 0) !== bytes.length) throw new Error('Incomplete sound download.')
      onProgress(bytes.length, bytes.length)
    } else {
      if (!result.downloadId) throw new Error('Sound download could not be started.')
      for (let offset = 0; offset < bytes.length;) {
        if (isCancelled()) throw new DOMException('Sound download stopped.', 'AbortError')
        const chunk = await soundLibraryRequest('chat_voice_sound_library_read_chunk', { downloadId: result.downloadId, offset })
        if (isCancelled()) throw new DOMException('Sound download stopped.', 'AbortError')
        if (!chunk.audio || chunk.offset !== offset || chunk.favorite?.id !== id || chunk.favorite.bytes !== bytes.length) throw new Error('Invalid sound download response.')
        const length = decode(chunk.audio, offset)
        if (length !== Math.min(SOUND_TRANSFER_CHUNK_BYTES, bytes.length - offset)) throw new Error('Incomplete sound download chunk.')
        offset += length
        decodePrefix(offset)
        onProgress(offset, bytes.length)
      }
    }
    if (progressive) {
      try { progressive.finish() }
      catch { decodedBuffer = undefined; progressiveLevel = undefined }
    }
    return { favorite: result.favorite, bytes, decodedBuffer, progressiveGain: progressiveLevel?.gain('ambience') }
    } finally {
      if (result.downloadId) void soundLibraryRequest('chat_voice_sound_download_release', { downloadId: result.downloadId }).catch(() => undefined)
    }
  }

  async function refreshAutomaticCache(): Promise<void> {
    const entries = (await soundLibraryRequest('chat_voice_sound_library_list', { automatic: true })).favorites ?? []
    automaticCacheList.replaceChildren()
    if (!entries.length) { automaticCacheList.textContent = 'No automatically cached sounds.'; return }
    for (const entry of entries) {
      const row = document.createElement('div'); row.className = 'chat-voice-favorite-row'
      const label = document.createElement('div'); label.textContent = `${entry.name} (${entry.kind})`
      const credit = document.createElement('div'); credit.className = 'chat-voice-hint'; credit.textContent = `Freesound · ${entry.provenance?.creator ?? ''} · ${entry.provenance?.license ?? ''}`
      const save = document.createElement('button'); save.type = 'button'; save.className = 'chat-voice-preview-button'; save.textContent = 'Add to favorites'
      save.addEventListener('click', () => { void (async () => {
        try {
          save.disabled = true
          const sound = await readSoundAudio(entry.id, undefined, undefined, true)
          await uploadFavoriteSound({ name: sound.favorite.name, description: '', tags: sound.favorite.tags, kind: sound.favorite.kind, mime: sound.favorite.mime, provenance: sound.favorite.provenance }, sound.bytes)
          await refreshSoundLibrary(); setStatus('Cached sound added to favorites.', 'saved')
        } catch (error) { setStatus(error instanceof Error ? error.message : 'Could not save sound.', 'error') } finally { save.disabled = false }
      })() })
      const remove = document.createElement('button'); remove.type = 'button'; remove.className = 'chat-voice-delete-button'; remove.textContent = '×'; remove.setAttribute('aria-label', `Remove cached ${entry.name}`)
      remove.addEventListener('click', () => { void (async () => {
        const { confirmed } = await ctx.ui.showConfirm({ title: 'Remove cached sound?', message: `Remove “${entry.name}” from the automatic cache? It may be found again later.`, confirmLabel: 'Remove', cancelLabel: 'Cancel', variant: 'warning' })
        if (!confirmed) return
        try { await soundLibraryRequest('chat_voice_sound_library_remove', { id: entry.id, automatic: true }); await refreshAutomaticCache() }
        catch (error) { setStatus(error instanceof Error ? error.message : 'Could not remove cached sound.', 'error') }
      })() })
      row.append(label, credit, save, remove); automaticCacheList.append(row)
    }
  }
  automaticCacheRefresh.addEventListener('click', () => { void refreshAutomaticCache().catch(error => setStatus(error instanceof Error ? error.message : 'Could not load cached sounds.', 'error')) })
  automaticCacheClear.addEventListener('click', () => { void (async () => {
    automaticCacheClear.disabled = true
    try {
      const entries = (await soundLibraryRequest('chat_voice_sound_library_list', { automatic: true })).favorites ?? []
      if (!entries.length) { await refreshAutomaticCache(); setStatus('Automatic sound cache is already empty.'); return }
      const { confirmed } = await ctx.ui.showConfirm({ title: 'Clear automatic sound cache?', message: `Remove ${entries.length} automatically cached sound${entries.length === 1 ? '' : 's'}? Favorites and saved recordings will not be affected. New sounds cached during this operation will remain.`, confirmLabel: 'Clear cache', cancelLabel: 'Cancel', variant: 'warning' })
      if (!confirmed) return
      const result = await clearAutomaticSoundCache(entries.map(entry => entry.id), id => soundLibraryRequest('chat_voice_sound_library_remove', { id, automatic: true }))
      await refreshAutomaticCache()
      setStatus(result.failed ? `Removed ${result.removed} cached sounds; ${result.failed} could not be removed.` : `Removed ${result.removed} cached sound${result.removed === 1 ? '' : 's'}.`, result.failed ? 'error' : 'saved')
    } catch (error) { setStatus(error instanceof Error ? error.message : 'Could not clear automatic sound cache.', 'error') }
    finally { automaticCacheClear.disabled = false }
  })() })

  async function updateFreesoundKey(action: 'status' | 'save' | 'remove'): Promise<void> {
    freesoundSave.disabled = true; freesoundRemove.disabled = true
    try {
      const result = await soundLibraryRequest('chat_voice_freesound_key', { action, ...(action === 'save' ? { key: freesoundKey.value } : {}) })
      if (soundLibraryDisposed) return
      freesoundKey.value = ''
      freesoundStatus.textContent = result.hasKey ? 'Freesound API key saved.' : 'No Freesound API key saved.'
    } catch (error) {
      freesoundStatus.textContent = error instanceof Error ? error.message : 'Could not update Freesound key.'
    } finally { freesoundSave.disabled = false; freesoundRemove.disabled = false }
  }
  freesoundSave.addEventListener('click', () => { void updateFreesoundKey('save') })
  freesoundRemove.addEventListener('click', () => { void updateFreesoundKey('remove') })

  function updateSoundPreviewButton(id: string): void {
    const button = soundPreviewButtons.get(id) ?? externalSoundPreviewButtons.get(id)
    if (!button) return
    const active = id === soundPreviewId
    button.innerHTML = active ? STOP_ACTION_ICON : PLAY_TTS_ACTION_ICON
    const label = active ? (soundPreviewProgress ? `Stop preview (${soundPreviewProgress})` : 'Stop preview') : 'Preview sound'
    button.setAttribute('aria-label', label)
    button.title = label
    button.setAttribute('aria-pressed', String(active))
    if (active && soundPreviewProgress) button.append(document.createTextNode(` ${soundPreviewProgress}`))
  }

  function stopSoundPreview(): void {
    const previous = soundPreviewId
    soundPreviewId = null
    soundPreviewProgress = ''
    soundPreviewGeneration += 1
    try { soundPreviewSource?.stop() } catch { /* already stopped */ }
    soundPreviewSource = null
    if (externalSoundPreview) { externalSoundPreview.pause(); externalSoundPreview.removeAttribute('src'); externalSoundPreview.load(); externalSoundPreview = null }
    if (externalSoundPreviewObjectUrl) { URL.revokeObjectURL(externalSoundPreviewObjectUrl); externalSoundPreviewObjectUrl = null }
    if (soundPreviewContext) void soundPreviewContext.close().catch(() => undefined)
    soundPreviewContext = null
    if (previous) updateSoundPreviewButton(previous)
  }

  let favoriteSounds: FavoriteSound[] = []
  async function refreshSoundLibrary(): Promise<void> {
    const response = await soundLibraryRequest('chat_voice_sound_library_list')
    if (soundLibraryDisposed) return
    favoriteSounds = response.favorites ?? []
    renderSoundLibrary()
  }

  function renderSoundLibrary(): void {
    soundList.replaceChildren()
    soundPreviewButtons.clear()
    const query = soundSearch.value.trim().toLocaleLowerCase()
    const visible = favoriteSounds.filter(favorite => (soundFilter.value === 'all' || soundFilter.value === favorite.kind)
      && (!query || [favorite.name, favorite.description, ...favorite.tags].some(text => text.toLocaleLowerCase().includes(query))))
    if (!visible.length) {
      const empty = document.createElement('div'); empty.className = 'chat-voice-hint'; empty.textContent = favoriteSounds.length ? 'No matching favorite sounds.' : 'No favorite sounds yet.'; soundList.appendChild(empty)
      return
    }
    for (const favorite of visible) {
      const row = document.createElement('div'); row.className = 'chat-voice-favorite-row'
      const name = document.createElement('input'); name.value = favorite.name; name.maxLength = 120; name.setAttribute('aria-label', 'Favorite sound name')
      const tags = document.createElement('input'); tags.value = favorite.tags.join(', '); tags.setAttribute('aria-label', `Trigger words for ${favorite.name}`)
      const kind = document.createElement('select'); kind.setAttribute('aria-label', `Sound type for ${favorite.name}`)
      for (const [value, label] of [['event', 'Event sound'], ['ambience', 'Ambience']]) {
        const option = document.createElement('option'); option.value = value; option.textContent = label; kind.appendChild(option)
      }
      kind.value = favorite.kind
      const preview = document.createElement('button'); preview.type = 'button'; preview.className = 'chat-voice-preview-button'
      soundPreviewButtons.set(favorite.id, preview); updateSoundPreviewButton(favorite.id)
      preview.addEventListener('click', () => { void (async () => {
        if (soundPreviewId === favorite.id) { stopSoundPreview(); setStatus('Sound preview stopped.'); return }
        stopSoundPreview(); stopVoicePreview()
        const generation = soundPreviewGeneration
        soundPreviewId = favorite.id
        soundPreviewProgress = 'Loading'
        updateSoundPreviewButton(favorite.id)
        try {
          const Context = window.AudioContext ?? (window as typeof window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
          if (!Context) throw new Error('Audio preview is unavailable in this browser.')
          const context = new Context()
          soundPreviewContext = context
          await context.resume()
          const result = await readSoundAudio(favorite.id, () => soundLibraryDisposed || generation !== soundPreviewGeneration, (received, total) => {
            if (generation !== soundPreviewGeneration) return
            soundPreviewProgress = `${Math.floor(received * 100 / total)}%`
            updateSoundPreviewButton(favorite.id)
          })
          if (soundLibraryDisposed || generation !== soundPreviewGeneration) return
          soundPreviewProgress = 'Decoding'; updateSoundPreviewButton(favorite.id)
          const decoded = await context.decodeAudioData(result.bytes.buffer)
          if (soundLibraryDisposed || generation !== soundPreviewGeneration) return
          if (!isSupportedSoundDuration(decoded.duration) || decoded.numberOfChannels > 2) throw new Error('Sound preview requires mono or stereo audio of at most 3 minutes.')
          const channels = Array.from({ length: decoded.numberOfChannels }, (_, index) => decoded.getChannelData(index))
          const source = context.createBufferSource()
          const gain = context.createGain()
          gain.gain.value = Math.min(4, soundCategoryGain(channels, result.favorite.kind) * (result.favorite.kind === 'ambience' ? ambienceSoundVolume : eventSoundVolume))
          source.buffer = decoded; source.connect(gain); gain.connect(context.destination)
          soundPreviewSource = source
          source.onended = () => { if (generation === soundPreviewGeneration) stopSoundPreview() }
          soundPreviewProgress = ''; updateSoundPreviewButton(favorite.id)
          source.start()
        } catch (error) { if (generation === soundPreviewGeneration) { stopSoundPreview(); setStatus(error instanceof Error ? error.message : 'Could not preview sound.', 'error') } }
      })() })
      const save = document.createElement('button'); save.type = 'button'; save.className = 'chat-voice-preview-button'; save.textContent = 'Save'
      save.addEventListener('click', () => { void (async () => {
        try {
          save.disabled = true
          await soundLibraryRequest('chat_voice_sound_library_edit', { id: favorite.id, favorite: { name: name.value, description: favorite.description, tags: tags.value.split(',').map(tag => tag.trim()).filter(Boolean), kind: kind.value } })
          await refreshSoundLibrary(); setStatus('Favorite sound saved.', 'saved')
        } catch (error) { setStatus(error instanceof Error ? error.message : 'Could not save sound.', 'error') } finally { save.disabled = false }
      })() })
      const remove = document.createElement('button'); remove.type = 'button'; remove.className = 'chat-voice-delete-button'; remove.textContent = '×'; remove.setAttribute('aria-label', `Delete ${favorite.name}`)
      remove.addEventListener('click', () => { void (async () => {
        const { confirmed } = await ctx.ui.showConfirm({ title: 'Delete favorite sound?', message: `Remove “${favorite.name}” and its stored audio?`, confirmLabel: 'Delete', cancelLabel: 'Cancel', variant: 'warning' })
        if (!confirmed) return
        try { await soundLibraryRequest('chat_voice_sound_library_remove', { id: favorite.id }); await refreshSoundLibrary(); setStatus('Favorite sound deleted.', 'saved') }
        catch (error) { setStatus(error instanceof Error ? error.message : 'Could not delete sound.', 'error') }
      })() })
      row.append(name, tags, kind, preview, save, remove)
      if (favorite.provenance?.provider === 'freesound' && Number.isSafeInteger(favorite.provenance.soundId) && favorite.provenance.soundId > 0) {
        const credit = document.createElement('div'); credit.className = 'chat-voice-hint'
        credit.textContent = `Freesound · ${favorite.provenance.creator} · ${favorite.provenance.license} `
        const source = document.createElement('a'); source.href = `https://freesound.org/s/${favorite.provenance.soundId}/`; source.target = '_blank'; source.rel = 'noopener noreferrer'; source.textContent = 'Source'
        credit.append(source); row.append(credit)
      }
      soundList.appendChild(row)
    }
  }
  soundSearch.addEventListener('input', renderSoundLibrary)
  soundFilter.addEventListener('change', renderSoundLibrary)

  soundsSection.addEventListener('toggle', () => {
    if (soundsSection.open) {
      void refreshSoundLibrary().catch(error => setStatus(error instanceof Error ? error.message : 'Could not load sounds.', 'error'))
      void updateFreesoundKey('status')
    }
  })
  soundFile.addEventListener('change', () => {
    if (!soundName.value && soundFile.files?.[0]) soundName.value = soundFile.files[0].name.replace(/\.[^.]+$/u, '').slice(0, 120)
  })
  soundAdd.addEventListener('click', () => { void (async () => {
    const file = soundFile.files?.[0]
    if (!file) { setStatus('Choose an audio file first.', 'error'); return }
    if (file.size > MAX_FAVORITE_SOUND_BYTES) { setStatus('Sound files must be at most 48 MiB.', 'error'); return }
    const types: Record<string, string> = { mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', m4a: 'audio/mp4', webm: 'audio/webm' }
    const mime = types[file.name.split('.').pop()?.toLowerCase() ?? ''] ?? file.type
    soundAdd.disabled = true
    try {
      const data = await file.arrayBuffer()
      const Context = window.AudioContext ?? (window as typeof window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
      if (!Context) throw new Error('This browser cannot validate audio files.')
      const audioContext = new Context()
      try {
        const audio = await audioContext.decodeAudioData(data.slice(0))
        if (!isSupportedSoundDuration(audio.duration)) throw new Error('Sound must be longer than 0 seconds and at most 3 minutes long.')
      } finally { await audioContext.close().catch(() => undefined) }
      const bytes = new Uint8Array(data)
      const favorite = { name: soundName.value, tags: soundTags.value.split(',').map(tag => tag.trim()).filter(Boolean), kind: soundKind.value, mime }
      await uploadFavoriteSound(favorite as NewFavoriteSound, bytes)
      soundFile.value = ''; soundName.value = ''; soundTags.value = ''
      await refreshSoundLibrary(); setStatus('Favorite sound added.', 'saved')
    } catch (error) { setStatus(error instanceof Error ? error.message : 'Could not add sound.', 'error') } finally { soundAdd.disabled = false }
  })() })

  function nativeTtsButtonLabel(button: HTMLButtonElement): string {
    return [
      button.getAttribute('title'),
      button.getAttribute('aria-label'),
      button.textContent,
    ].filter(Boolean).join(' ').toLowerCase()
  }

  function isExplicitTtsButton(button: HTMLButtonElement): boolean {
    const label = nativeTtsButtonLabel(button)
    const iconClass = button.querySelector('svg')?.getAttribute('class')?.toLowerCase() ?? ''
    return button.dataset.chatVoiceNativeTts === 'true'
      || iconClass.includes('volume-2')
      || iconClass.includes('volume2')
      || iconClass.includes('volume-high')
      || /\btts\b|text[ -]to[ -]speech|stop playback|regenerate.+audio/.test(label)
  }

  function preferredTtsActionIndex(): number {
    for (const actions of hostDocument.querySelectorAll<HTMLElement>('[data-component="BubbleActions"]')) {
      const buttons = [...actions.children].filter((child): child is HTMLButtonElement => child.tagName === 'BUTTON')
      const index = buttons.findIndex(button => isExplicitTtsButton(button))
      if (index >= 0) return index
    }
    return 3
  }

  function insertAtActionIndex(container: HTMLElement, action: HTMLElement, index: number): void {
    const actions = [...container.children].filter(child => (
      child.tagName === 'BUTTON' || child.getAttribute('role') === 'menuitem'
    ))
    container.insertBefore(action, actions[index] ?? null)
  }

  function nativeTtsMessageId(button: HTMLButtonElement): string | null {
    if (button.closest('[data-spindle-extension-root]')) return null
    const explicitTtsButton = isExplicitTtsButton(button)
    if (!explicitTtsButton) return null

    const messageElement = button.closest<HTMLElement>('[data-message-id]')
    if (messageElement?.dataset.messageId) return messageElement.dataset.messageId

    const isPortalMenuAction = button.parentElement?.parentElement === button.ownerDocument.body
      && !!button.querySelector(':scope > span')
    return isPortalMenuAction ? lastContextMessageId : null
  }

  const connectionPicker = ctx.components.mountSelect(connectionField.slot, {
    value: '', options: [], placeholder: 'Loading connections…',
    searchPlaceholder: 'Search TTS connections…', emptyMessage: 'No TTS connections found.',
    clearable: true, clearLabel: 'Use default TTS connection', ariaLabel: 'Global TTS connection',
    disabled: true,
    onChange: () => { void onGlobalConnectionChanged() },
  })

  async function onGlobalConnectionChanged(): Promise<void> {
    if (applyingState) return
    const previous = lumiverseConnectionId
    const selected = connectionPicker.getValue()
    const version = ++globalConnectionVersion
    lumiverseConnectionId = resolveGlobalTtsConnection(selected, connections)
    savingGlobalConnection = true
    setStatus('Saving global TTS connection…')
    try {
      await saveGlobalTtsConnection(selected)
      if (version === globalConnectionVersion) setStatus('Global TTS connection saved.', 'saved')
    } catch (error) {
      if (version === globalConnectionVersion) {
        lumiverseConnectionId = previous
        connectionPicker.update({ value: previous, options: connectionOptions(previous) })
        setStatus(error instanceof Error ? error.message : 'Could not save global TTS connection.', 'error')
      }
    } finally {
      if (version === globalConnectionVersion) savingGlobalConnection = false
    }
  }

  const narratorEditSlot = document.createElement('div')
  const userEditSlot = document.createElement('div')
  const lumiaOocEditSlot = document.createElement('div')
  narratorEditSlot.hidden = true
  userEditSlot.hidden = true
  lumiaOocEditSlot.hidden = true
  const narratorVoiceDisplay = document.createElement('button')
  const userVoiceDisplay = document.createElement('button')
  const lumiaOocDisplay = document.createElement('button')
  for (const [display, role] of [[narratorVoiceDisplay, 'narrator'], [userVoiceDisplay, 'user'], [lumiaOocDisplay, 'Lumia OOC']] as const) {
    display.type = 'button'
    display.className = 'chat-voice-selected-voice'
    display.setAttribute('aria-label', `Selected ${role} voice; press Enter to edit voice ID`)
    display.disabled = true
  }
  narratorField.slot.append(narratorVoiceDisplay, narratorEditSlot)
  userVoiceField.slot.append(userVoiceDisplay, userEditSlot)
  lumiaOocVoiceField.slot.append(lumiaOocDisplay, lumiaOocEditSlot)
  let editingRoleVoice: 'narrator' | 'user' | 'lumia' | null = null

  const narratorInput = ctx.components.mountTextInput(narratorEditSlot, {
    value: '', placeholder: 'Enter the narrator voice name or ID',
    ariaLabel: 'Narrator voice', disabled: true,
    onChange: () => {
      if (applyingState) return
      updateRoleVoiceDisplays()
      if (useGlobalNarratorVoice) {
        defaultNarratorVoice = narratorInput.getValue()
        scheduleGlobalRoleVoiceSave('narrator')
      } else {
        localNarratorVoice = narratorInput.getValue()
        markChanged()
      }
    },
  })

  const userVoiceInput = ctx.components.mountTextInput(userEditSlot, {
    value: '', placeholder: 'Enter the user voice name or ID',
    ariaLabel: 'User voice', disabled: true,
    onChange: () => {
      if (applyingState) return
      updateRoleVoiceDisplays()
      if (useGlobalUserVoice) {
        defaultUserVoice = userVoiceInput.getValue()
        scheduleGlobalRoleVoiceSave('user')
      } else {
        localUserVoice = userVoiceInput.getValue()
        markChanged()
      }
    },
  })

  const lumiaOocInput = ctx.components.mountTextInput(lumiaOocEditSlot, {
    value: '', placeholder: 'Enter the Lumia/OOC voice name or ID', ariaLabel: 'Lumia OOC voice', disabled: true,
    onChange: () => {
      if (applyingState) return
      updateRoleVoiceDisplays()
      if (useGlobalLumiaOocVoice) { lumiaOocVoice = lumiaOocInput.getValue(); scheduleLumiaOocSave() }
      else { localLumiaOocVoice = lumiaOocInput.getValue(); markChanged() }
    },
  })
  function scheduleLumiaOocSave(): void {
    lumiaOocVoiceDirty = true
    if (lumiaOocVoiceSaveTimer) clearTimeout(lumiaOocVoiceSaveTimer)
    lumiaOocVoiceSaveTimer = setTimeout(() => { lumiaOocVoiceSaveTimer = null; void saveLumiaOocVoice(lumiaOocVoice) }, 350)
  }
  async function saveLumiaOocVoice(value: string): Promise<void> {
    try {
      await updateVoiceSettings(current => ({ ...current, chatVoiceLumiaOocVoice: value.trim().slice(0, 512) }))
      if (lumiaOocVoice === value) lumiaOocVoiceDirty = false
      setStatus('Global Lumia/OOC voice saved.', 'saved')
    } catch (error) { setStatus(error instanceof Error ? error.message : 'Could not save Lumia/OOC voice.', 'error') }
  }

  function updateRoleVoiceDisplays(): void {
    for (const [display, input] of [[narratorVoiceDisplay, narratorInput], [userVoiceDisplay, userVoiceInput], [lumiaOocDisplay, lumiaOocInput]] as const) {
      const voiceId = input.getValue().trim()
      display.textContent = favoriteVoices.find(voice => voice.id === voiceId)?.name || voiceId || 'Connection default voice'
      display.title = voiceId ? `Voice ID: ${voiceId}. Click to edit.` : 'Click to enter a voice ID.'
      display.disabled = !activeChat
    }
  }

  function bindRoleVoiceEditor(role: 'narrator' | 'user' | 'lumia', display: HTMLButtonElement, slot: HTMLDivElement, input: SpindleTextInputHandle): void {
    const begin = () => {
      if (!activeChat) return
      editingRoleVoice = role
      display.hidden = true
      slot.hidden = false
      input.focus()
    }
    const end = () => {
      if (editingRoleVoice === role) editingRoleVoice = null
      slot.hidden = true
      display.hidden = false
      updateRoleVoiceDisplays()
    }
    display.addEventListener('click', begin)
    display.addEventListener('keydown', event => {
      if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); begin() }
    })
    slot.addEventListener('focusout', event => {
      if (event.relatedTarget && slot.contains(event.relatedTarget as Node)) return
      end()
    })
    slot.addEventListener('keydown', event => {
      if (event.key === 'Enter') { event.preventDefault(); input.blur(); end(); display.focus() }
    })
  }
  bindRoleVoiceEditor('narrator', narratorVoiceDisplay, narratorEditSlot, narratorInput)
  bindRoleVoiceEditor('user', userVoiceDisplay, userEditSlot, userVoiceInput)
  bindRoleVoiceEditor('lumia', lumiaOocDisplay, lumiaOocEditSlot, lumiaOocInput)

  function createRoleFavoritePicker(role: 'narrator' | 'user' | 'lumia'): HTMLSelectElement {
    const picker = document.createElement('select')
    picker.className = 'chat-voice-favorite-select'
    picker.style.marginTop = '7px'
    picker.setAttribute('aria-label', `Favorite voice for ${role}`)
    picker.disabled = true
    picker.addEventListener('change', () => {
      const voice = picker.value
      if (!voice || !activeChat) return
      const input = role === 'narrator' ? narratorInput : role === 'user' ? userVoiceInput : lumiaOocInput
      input.update({ value: voice })
      updateRoleVoiceDisplays()
      picker.value = ''
      if (role === 'narrator') {
        if (useGlobalNarratorVoice) { defaultNarratorVoice = voice; scheduleGlobalRoleVoiceSave('narrator') }
        else { localNarratorVoice = voice; markChanged() }
      } else if (role === 'user') {
        if (useGlobalUserVoice) { defaultUserVoice = voice; scheduleGlobalRoleVoiceSave('user') }
        else { localUserVoice = voice; markChanged() }
      } else {
        if (useGlobalLumiaOocVoice) { lumiaOocVoice = voice; scheduleLumiaOocSave() }
        else { localLumiaOocVoice = voice; markChanged() }
      }
    })
    return picker
  }
  /** Wrap a speaker's speed and volume under one collapsed disclosure. */
  function makeSpeakerTuningSection(id: string, label: string, role = false): HTMLElement {
    const details = document.createElement('details')
    details.className = 'chat-voice-speaker-tuning'
    details.open = openSpeakerTuning.has(id)
    const summary = document.createElement('summary')
    summary.className = 'chat-voice-speaker-tuning-summary'
    summary.textContent = 'Speed & volume'
    const body = document.createElement('div')
    body.className = 'chat-voice-speaker-tuning-body'
    body.append(makeIndividualSpeedControl(id, label, role), makeIndividualVolumeControl(id, label, role))
    details.append(summary, body)
    details.addEventListener('toggle', () => {
      if (details.open) openSpeakerTuning.add(id)
      else openSpeakerTuning.delete(id)
    })
    return details
  }
  const narratorFavoritePicker = createRoleFavoritePicker('narrator')
  const userFavoritePicker = createRoleFavoritePicker('user')
  const lumiaOocFavoritePicker = createRoleFavoritePicker('lumia')
  narratorField.slot.appendChild(narratorFavoritePicker)
  userVoiceField.slot.appendChild(userFavoritePicker)
  lumiaOocVoiceField.slot.appendChild(lumiaOocFavoritePicker)
  narratorField.slot.appendChild(makeSpeakerTuningSection('@narrator', 'Narrator', true))
  userVoiceField.slot.appendChild(makeSpeakerTuningSection(USER_SPEAKER_ID, 'User', true))
  lumiaOocVoiceField.slot.appendChild(makeSpeakerTuningSection(LUMIA_OOC_SPEAKER_ID, 'Lumia / OOC', true))
  const lumiaOocHint = document.createElement('div')
  lumiaOocHint.className = 'chat-voice-hint'
  lumiaOocHint.textContent = 'Used for unnamed <lumia_ooc> comments. A blank voice uses the TTS connection default.'
  lumiaOocVoiceField.slot.appendChild(lumiaOocHint)
  favoritePickers.add(narratorFavoritePicker)
  favoritePickers.add(userFavoritePicker)
  favoritePickers.add(lumiaOocFavoritePicker)
  narratorFavoritePicker.dataset.speakerSpeedId = '@narrator'
  userFavoritePicker.dataset.speakerSpeedId = USER_SPEAKER_ID
  lumiaOocFavoritePicker.dataset.speakerSpeedId = LUMIA_OOC_SPEAKER_ID

  const skippedTrackerTagsInput = ctx.components.mountTextArea(skippedTagsField.slot, {
    value: '',
    placeholder: 'tracker, state:, prefix:http:\nenclosed: ![ | ]',
    rows: 3,
    ariaLabel: 'Tags, prefixes, or enclosed text to skip globally',
    onChange: () => scheduleSkippedTrackerTagsSave(),
  })
  const skippedTagsHint = document.createElement('div')
  skippedTagsHint.className = 'chat-voice-hint'
  skippedTagsHint.textContent = 'Separate tag names, tag/comment marker pairs, and prefix rules with commas. A tag name ending in a colon, such as state:, skips matching blocks like <state:inv>...</state:inv>. A prefix rule such as prefix:http: skips whitespace-delimited text containing it. Put each enclosed rule on its own line without a trailing comma, for example: enclosed: ![ | ]. It skips text from the opening marker through the next closing marker. Markers are case-sensitive; use \\| for a literal pipe, or JSON-quoted markers to preserve surrounding spaces.'
  skippedTagsField.slot.append(skippedTagsHint)
  const explicitSpeakerTagsInput = ctx.components.mountTextArea(explicitSpeakerTagsField.slot, {
    value: '', placeholder: '<lumiaooc> : name', rows: 2,
    ariaLabel: 'Explicit speaker tag examples and name attributes',
    onChange: () => {
      explicitSpeakerTags = explicitSpeakerTagsInput.getValue().slice(0, 4_000)
      explicitSpeakerTagsDirty = true
      if (explicitSpeakerTagsSaveTimer) clearTimeout(explicitSpeakerTagsSaveTimer)
      explicitSpeakerTagsSaveTimer = setTimeout(() => { explicitSpeakerTagsSaveTimer = null; void saveExplicitSpeakerTags(explicitSpeakerTags) }, 500)
    },
  })
  const explicitSpeakerTagsHint = document.createElement('div')
  explicitSpeakerTagsHint.className = 'chat-voice-hint'
  explicitSpeakerTagsHint.textContent = 'Use these rules when a tag identifies who is speaking. The enclosed text is played in that speaker’s voice, without reading the tag aloud. For example, for <lumiaooc name="Lumia">Hello!</lumiaooc>, enter <lumiaooc> : name — the tag is lumiaooc and the attribute holding the speaker’s name is name. Separate multiple rules with commas. Standard closing tags and repeated opening tags are supported. <lumia_ooc> is built in and does not need a rule.'
  explicitSpeakerTagsField.slot.append(explicitSpeakerTagsHint)
  async function saveExplicitSpeakerTags(value: string): Promise<void> {
    try {
      await updateVoiceSettings(current => ({ ...current, chatVoiceExplicitSpeakerTags: value }))
      if (explicitSpeakerTags === value) explicitSpeakerTagsDirty = false
      setStatus('Explicit speaker tags saved.', 'saved')
    } catch (error) { setStatus(error instanceof Error ? error.message : 'Could not save explicit speaker tags.', 'error') }
  }

  const customSpeechMarkingsInput = ctx.components.mountTextArea(customSpeechMarkingsField.slot, {
    value: '', placeholder: '`', rows: 2,
    ariaLabel: 'Custom speech markings, separated by commas',
    onChange: () => {
      customSpeechMarkings = customSpeechMarkingsInput.getValue().slice(0, 4_000)
      customSpeechMarkingsDirty = true
      if (customSpeechMarkingsSaveTimer) clearTimeout(customSpeechMarkingsSaveTimer)
      customSpeechMarkingsSaveTimer = setTimeout(() => { customSpeechMarkingsSaveTimer = null; void saveCustomSpeechMarkings(customSpeechMarkings) }, 500)
    },
  })
  const customSpeechMarkingsHint = document.createElement('div')
  customSpeechMarkingsHint.className = 'chat-voice-hint'
  customSpeechMarkingsHint.textContent = 'Separate speech markings with commas. Text wrapped between matching markings is played as speech in the character\u2019s voice, without reading the markings aloud. For example, enter ` to treat `Hey you are finally here!` as speech. Standard quotation marks always work.'
  customSpeechMarkingsField.slot.append(customSpeechMarkingsHint)
  async function saveCustomSpeechMarkings(value: string): Promise<void> {
    try {
      await updateVoiceSettings(current => ({ ...current, chatVoiceCustomSpeechMarkings: value }))
      if (customSpeechMarkings === value) customSpeechMarkingsDirty = false
      setStatus('Custom speech markings saved.', 'saved')
    } catch (error) { setStatus(error instanceof Error ? error.message : 'Could not save custom speech markings.', 'error') }
  }

  const pronunciationInput = ctx.components.mountTextArea(pronunciationField.slot, {
    value: '', placeholder: 'Naruto : na-ROO-to\n(eBay) : ee-bay', rows: 3,
    ariaLabel: 'Pronunciation rules, separated by commas or line breaks',
    onChange: () => {
      pronunciationRules = pronunciationInput.getValue().slice(0, 8_000)
      pronunciationDirty = true
      updatePronunciationPreview()
      if (pronunciationSaveTimer) clearTimeout(pronunciationSaveTimer)
      pronunciationSaveTimer = setTimeout(() => { pronunciationSaveTimer = null; void savePronunciationRules(pronunciationRules) }, 500)
    },
  })
  const pronunciationHint = document.createElement('div')
  pronunciationHint.className = 'chat-voice-hint'
  pronunciationHint.textContent = 'Separate rules with commas or line breaks: Naruto : na-ROO-to, (eBay) : ee-bay. Unmarked terms ignore case; parentheses require exact capitalization. Separate alternatives with /; one is chosen per playback. For Fish, an entirely uppercase syllable marks stress: cat-DOG. Unambiguous dictionary syllables are converted to English phonemes; otherwise the original respelling is used. Conversion is shown below and depends on provider phoneme support. You can also enter phoneme: N AH0 R UW1 T OW0 explicitly. Rules affect audio only.'
  const pronunciationPreview = document.createElement('div')
  pronunciationPreview.className = 'chat-voice-hint'
  pronunciationField.slot.append(pronunciationHint, pronunciationPreview)
  function updatePronunciationPreview(): void {
    if (!pronunciationRules.trim()) { pronunciationPreview.textContent = ''; return }
    const fish = ttsTagStyle === 'fish' || ttsTagStyle === 'fish3'
    const lines: string[] = []
    for (const entry of pronunciationRules.split(/[,\r\n]+/u).slice(0, 200)) {
      const colon = entry.indexOf(':')
      if (colon < 1) continue
      const term = entry.slice(0, colon).trim()
      for (const variant of entry.slice(colon + 1).split('/').map(item => item.trim()).filter(Boolean)) {
        if (/^phoneme\s*:/iu.test(variant)) { lines.push(`${term}: explicit phonemes`); continue }
        const converted = fish ? convertRespellingToPhonemes(variant) : null
        lines.push(converted ? `${term} (${variant}): ${converted}` : `${term} (${variant}): original spelling (not converted${fish ? ': ambiguous or unavailable' : ': Fish tags not selected'})`)
      }
    }
    pronunciationPreview.textContent = lines.join(' • ')
  }
  async function savePronunciationRules(value: string): Promise<void> {
    try {
      await updateVoiceSettings(current => ({ ...current, chatVoicePronunciationRules: value }))
      if (pronunciationRules === value) pronunciationDirty = false
      setStatus('Pronunciation rules saved.', 'saved')
    } catch (error) { setStatus(error instanceof Error ? error.message : 'Could not save pronunciation rules.', 'error') }
  }

  const speakerParsingPicker = ctx.components.mountSelect(speakerParsingField.slot, {
    value: 'ambiguous',
    options: [
      { value: 'off', label: 'Off', sublabel: 'Use the local parser only' },
      {
        value: 'ambiguous',
        label: 'On',
        sublabel: 'Checking for a Decision model connection…',
        disabled: true,
      },
    ],
    ariaLabel: 'Jev speaker assignment mode',
    onChange: value => onSpeakerParsingModeChanged(value),
  })
  const speakerParsingHint = document.createElement('div')
  speakerParsingHint.className = 'chat-voice-hint'
  speakerParsingHint.hidden = true
  speakerParsingField.slot.append(speakerParsingHint)

  const ttsTagPicker = ctx.components.mountSelect(ttsTagField.slot, {
    value: 'off',
    options: [
      { value: 'off', label: 'Off', sublabel: 'Do not add inline vocal tags' },
      { value: 'gemini', label: 'Gemini', sublabel: 'Bracketed cues, for example [happy] and [gasp]' },
      { value: 'gemini38', label: 'Gemini 3.8', sublabel: 'Angle-bracket events, for example <sigh> and <short pause>' },
      { value: 'fish3', label: 'Fish S2.1 / S3 / Drama 3', sublabel: 'Fish cues with optional scoped delivery' },
    ],
    ariaLabel: 'TTS vocal tag style',
    onChange: value => onTtsTagStyleChanged(value),
  })
  const ttsTagHint = document.createElement('div')
  ttsTagHint.className = 'chat-voice-hint'
  ttsTagHint.textContent = 'Every speech gets one or two leading emotions. Up to two sounds and two pauses may be added; all cues for a speech share the same grouped placement request.'
  ttsTagField.slot.append(ttsTagHint)

  const ttsTagPlacementPicker = ctx.components.mountSelect(ttsTagPlacementField.slot, {
    value: 'jev',
    options: [
      { value: 'jev', label: 'Jev sentence boundaries', sublabel: 'Fast, approximate placement' },
      { value: 'llm', label: 'LLM exact placement', sublabel: 'Place each chosen tag at the exact word' },
    ],
    ariaLabel: 'Vocal tag placement',
    onChange: value => onTtsTagPlacementChanged(value),
  })

  const tagLlmConnectionPicker = ctx.components.mountSelect(tagLlmConnectionField.slot, {
    value: '',
    options: [],
    placeholder: 'Use the active Lumiverse LLM connection',
    searchPlaceholder: 'Search LLM connections…',
    emptyMessage: 'No LLM connections found.',
    clearable: true,
    clearLabel: 'Use the active LLM connection',
    ariaLabel: 'Vocal tag LLM connection',
    disabled: true,
    onChange: value => onTagLlmConnectionChanged(value),
  })

  const tagLlmModelInput = ctx.components.mountModelCombobox(tagLlmModelField.slot, {
    value: '',
    connection: { kind: 'llm' },
    appearance: 'standard',
    placeholder: 'Use the connection model or search available models',
    emptyMessage: 'No models reported for this connection.',
    loadingMessage: 'Loading models for this connection…',
    browseHint: 'Search models available to the selected connection.',
    disabled: true,
    onChange: value => onTagLlmModelChanged(value),
  })

  function createNumberInput(value: number, maximum: number, ariaLabel: string): HTMLInputElement {
    const input = document.createElement('input')
    input.className = 'chat-voice-number-input'
    input.type = 'number'
    input.value = String(value)
    input.min = '1'
    input.max = String(maximum)
    input.step = '1'
    input.inputMode = 'numeric'
    input.setAttribute('aria-label', ariaLabel)
    return input
  }

  const playbackBufferInput = createNumberInput(
    DEFAULT_PLAYBACK_BUFFER_SEGMENTS,
    MAX_PLAYBACK_BUFFER_SEGMENTS,
    'Playback buffer segments',
  )
  const concurrentGenerationInput = createNumberInput(
    DEFAULT_CONCURRENT_GENERATIONS,
    MAX_CONCURRENT_GENERATIONS,
    'Maximum concurrent generations',
  )
  const rateLimitWaitInput = createNumberInput(
    DEFAULT_RATE_LIMIT_WAIT_SECONDS,
    MAX_RATE_LIMIT_WAIT_SECONDS,
    'Rate-limit wait budget in seconds',
  )
  const autoPlaybackDelayInput = createNumberInput(0, MAX_AUTOPLAY_DELAY_SECONDS, 'Autoplay delay in seconds')
  autoPlaybackDelayInput.min = '0'
  autoPlaybackDelayField.slot.appendChild(autoPlaybackDelayInput)
  const autoPlaybackDelayHint = document.createElement('div')
  autoPlaybackDelayHint.className = 'chat-voice-hint'
  autoPlaybackDelayHint.textContent = 'Wait this long after a message or reroll finishes before starting automatic playback. Default: 0 seconds.'
  autoPlaybackDelayField.slot.appendChild(autoPlaybackDelayHint)
  const onAutoPlaybackDelayInput = () => {
    autoPlaybackDelaySeconds = readAutoplayDelaySeconds(autoPlaybackDelayInput.valueAsNumber)
    autoPlaybackDelayInput.value = String(autoPlaybackDelaySeconds)
    scheduleAdvancedSettingsSave()
  }
  autoPlaybackDelayInput.addEventListener('change', onAutoPlaybackDelayInput)
  const ghostLifetimeInput = createNumberInput(GHOST_VOICE_LIFETIME_MESSAGES, 1000, 'Uncast voice lifetime in assistant messages')
  ghostLifetimeField.slot.appendChild(ghostLifetimeInput)
  const ghostLifetimeHint = document.createElement('div')
  ghostLifetimeHint.className = 'chat-voice-hint'
  ghostLifetimeHint.textContent = 'Keep a temporary voice for this many new assistant messages after it is last used for audio.'
  ghostLifetimeField.slot.appendChild(ghostLifetimeHint)
  const onGhostLifetimeInput = () => {
    ghostVoiceLifetime = clampIntegerSetting(ghostLifetimeInput.valueAsNumber, GHOST_VOICE_LIFETIME_MESSAGES, 1000)
    ghostLifetimeInput.value = String(ghostVoiceLifetime)
    if (activeChat) {
      if (editingCharacterVoiceId) removeExpiredGhostCards()
      else renderCharacters(activeChat.characters)
    }
    scheduleAdvancedSettingsSave()
    refreshLocalState()
  }
  ghostLifetimeInput.addEventListener('change', onGhostLifetimeInput)
  const speakerLookbackInput = createNumberInput(DEFAULT_SPEAKER_LOOKBACK, MAX_SPEAKER_LOOKBACK, 'Previous messages used for global speaker context')
  speakerLookbackField.slot.appendChild(speakerLookbackInput)
  const speakerLookbackHint = document.createElement('div')
  speakerLookbackHint.className = 'chat-voice-hint'
  speakerLookbackHint.textContent = 'Include up to this many earlier user and assistant messages as context. Default: 6 messages (roughly 3 exchanges).'
  speakerLookbackField.slot.appendChild(speakerLookbackHint)
  const onSpeakerLookbackInput = () => {
    speakerLookback = clampIntegerSetting(speakerLookbackInput.valueAsNumber, DEFAULT_SPEAKER_LOOKBACK, MAX_SPEAKER_LOOKBACK)
    speakerLookbackInput.value = String(speakerLookback)
    scheduleAdvancedSettingsSave()
  }
  speakerLookbackInput.addEventListener('change', onSpeakerLookbackInput)
  playbackBufferField.slot.appendChild(playbackBufferInput)
  concurrentGenerationField.slot.appendChild(concurrentGenerationInput)
  rateLimitWaitField.slot.appendChild(rateLimitWaitInput)
  const onPlaybackBufferInput = () => onPlaybackBufferChanged(playbackBufferInput.valueAsNumber)
  const onConcurrentGenerationInput = () => onConcurrentGenerationsChanged(concurrentGenerationInput.valueAsNumber)
  const onRateLimitWaitInput = () => onRateLimitWaitChanged(rateLimitWaitInput.valueAsNumber)
  playbackBufferInput.addEventListener('change', onPlaybackBufferInput)
  concurrentGenerationInput.addEventListener('change', onConcurrentGenerationInput)
  rateLimitWaitInput.addEventListener('change', onRateLimitWaitInput)
  speakerDebugToggle.addEventListener('change', onSpeakerDebugChanged)
  skipNarrationToggle.addEventListener('change', onSkipNarrationChanged)
  autoCastingToggle.addEventListener('change', () => { autoVoiceCasting = autoCastingToggle.checked; updatePoolControls(); scheduleAdvancedSettingsSave() })
  autoPlaybackToggle.addEventListener('change', onAutoPlaybackChanged)

  const addNpcInput = ctx.components.mountTextInput(addNpcInputSlot, {
    value: '', placeholder: 'NPC name / aliases', ariaLabel: 'NPC name and aliases to add', disabled: true,
    onChange: () => undefined,
  })

  function collectConfig(forSave = false) {
    return {
      messageLimit: activeChat?.messageLimit ?? 20,
      connectionId: forSave ? activeChat?.connectionId ?? '' : (connectionPicker.getValue() || lumiverseConnectionId),
      narratorVoice: forSave ? localNarratorVoice : narratorInput.getValue(),
      userVoice: forSave ? localUserVoice : userVoiceInput.getValue(),
      useGlobalNarratorVoice,
      useGlobalUserVoice,
      lumiaOocVoice: forSave ? localLumiaOocVoice : lumiaOocInput.getValue(),
      useGlobalLumiaOocVoice,
      characterVoices: Object.fromEntries(
        [...characterInputs.entries()].map(([id, input]) => [id, input.getValue()]),
      ),
      characters: activeChat?.characters.map(({ id, name, messageCount }) => ({ id, name, messageCount })) ?? [],
    }
  }

  function flushSave() {
    if (saveTimer) clearTimeout(saveTimer)
    saveTimer = null
    if (!dirty || !activeChat) return
    const clientRevision = editRevision
    dirty = false
    inFlight.add(clientRevision)
    setStatus('Saving…')
    ctx.sendToBackend({
      type: 'chat_voice_save',
      chatId: activeChat.id,
      clientRevision,
      config: collectConfig(true),
    })
  }

  function markChanged(delay = 350) {
    if (applyingState || !activeChat) return
    dirty = true
    editRevision += 1
    setStatus('Saving…')
    if (saveTimer) clearTimeout(saveTimer)
    saveTimer = setTimeout(flushSave, delay)
  }

  function updateRoleDefaultControls(): void {
    narratorDefaultToggle.checked = useGlobalNarratorVoice
    userDefaultToggle.checked = useGlobalUserVoice
    lumiaOocDefaultToggle.checked = useGlobalLumiaOocVoice
    narratorDefaultToggle.disabled = !activeChat
    userDefaultToggle.disabled = !activeChat
    lumiaOocDefaultToggle.disabled = !activeChat
  }

  function scheduleGlobalRoleVoiceSave(role: 'narrator' | 'user'): void {
    const currentTimer = role === 'narrator' ? narratorGlobalSaveTimer : userGlobalSaveTimer
    if (currentTimer) clearTimeout(currentTimer)
    setStatus(`Saving global ${role} voice…`)
    const timer = setTimeout(() => {
      if (role === 'narrator') narratorGlobalSaveTimer = null
      else userGlobalSaveTimer = null
      const voice = role === 'narrator' ? defaultNarratorVoice : defaultUserVoice
      if (role === 'narrator') savingNarratorGlobalVoice = true
      else savingUserGlobalVoice = true
      void saveDefaultRoleVoice(role, voice).then(
        () => setStatus(`Global ${role} voice saved.`, 'saved'),
        error => setStatus(error instanceof Error ? error.message : `Could not save the global ${role} voice.`, 'error'),
      ).finally(() => {
        if (role === 'narrator') savingNarratorGlobalVoice = false
        else savingUserGlobalVoice = false
      })
    }, 350)
    if (role === 'narrator') narratorGlobalSaveTimer = timer
    else userGlobalSaveTimer = timer
  }

  function changeDefaultRoleVoice(role: 'narrator' | 'user', checked: boolean): void {
    const input = role === 'narrator' ? narratorInput : userVoiceInput
    if (role === 'narrator') useGlobalNarratorVoice = checked
    else useGlobalUserVoice = checked
    input.update({ value: role === 'narrator'
      ? checked ? defaultNarratorVoice : localNarratorVoice
      : checked ? defaultUserVoice : localUserVoice })
    updateRoleVoiceDisplays()
    updateRoleDefaultControls()
    markChanged()
  }

  const onNarratorDefaultChange = () => {
    changeDefaultRoleVoice('narrator', narratorDefaultToggle.checked)
  }
  const onUserDefaultChange = () => {
    changeDefaultRoleVoice('user', userDefaultToggle.checked)
  }
  narratorDefaultToggle.addEventListener('change', onNarratorDefaultChange)
  userDefaultToggle.addEventListener('change', onUserDefaultChange)
  const onLumiaOocDefaultChange = () => {
    useGlobalLumiaOocVoice = lumiaOocDefaultToggle.checked
    lumiaOocInput.update({ value: useGlobalLumiaOocVoice ? lumiaOocVoice : localLumiaOocVoice })
    updateRoleVoiceDisplays()
    updateRoleDefaultControls()
    markChanged()
  }
  lumiaOocDefaultToggle.addEventListener('change', onLumiaOocDefaultChange)

  function updatePlaybackButtons() {
    const buttons = hostDocument.querySelectorAll<HTMLButtonElement>('button')
    syncPlaybackButtons(buttons, activePlayback?.messageId ?? null, nativeTtsMessageId, nativeButtonStates, STOP_ACTION_ICON)
    syncAutoplayIndicators(buttons, autoPlayback, nativeTtsMessageId)
  }

  function restoreNativePlaybackButtons() {
    activePlayback = null
    updatePlaybackButtons()
    nativeButtonStates.clear()
  }

  function requestPlaybackMessage(chatId: string, messageId: string): Promise<PlaybackMessage> {
    const requestId = `${Date.now().toString(36)}-${++messageRequestSequence}`
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingMessageRequests.delete(requestId)
        reject(new Error('Timed out while loading the message for playback.'))
      }, 15_000)
      pendingMessageRequests.set(requestId, { resolve, reject, timer })
      ctx.sendToBackend({ type: 'chat_voice_get_message', chatId, messageId, requestId })
    })
  }

  function requestSpeakerReviewedSegments(
    chatId: string,
    messageId: string,
    preferences: PlaybackPreferences,
  ): Promise<SpeakerParseReview> {
    const requestId = `parse-${Date.now().toString(36)}-${++speakerParseRequestSequence}`
    return new Promise((resolve, reject) => {
      // Jev may run a local pass and one discourse escalation back to back, and
      // each host evaluation has its own 30-second deadline.
      const timer = setTimeout(() => {
        pendingSpeakerParseRequests.delete(requestId)
        reject(new Error('Jev speaker assignment timed out.'))
      }, 70_000)
      pendingSpeakerParseRequests.set(requestId, { resolve, reject, timer })
      ctx.sendToBackend({
        type: 'chat_voice_parse_message',
        chatId,
        messageId,
        requestId,
        mode: preferences.speakerParsingMode,
        tagStyle: preferences.ttsTagStyle === 'fish3' ? 'fish' : preferences.ttsTagStyle,
        tagPlacement: preferences.ttsTagPlacement,
        tagLlmConnectionId: preferences.tagLlmConnectionId,
        tagLlmModel: preferences.tagLlmModel,
        skippedTrackerTags: preferences.skippedTrackerTags,
        speechMarkings: preferences.customSpeechMarkings,
        ghostVoiceLifetime: preferences.ghostVoiceLifetime,
        speakerLookback: preferences.speakerLookback,
        debug: preferences.speakerAssignmentDebug,
        ...standardSpeakerReviewPolicy(),
        reduction: preferences.reductionComponents,
      })
    })
  }

  const pendingAutoCast = new Map<string, { resolve: (result: { assignments: Record<string, string>; diagnostics: string[] }) => void; timer: ReturnType<typeof setTimeout> }>()
  function requestAutoCast(chatId: string, voices: FavoriteVoice[], reserved: string[], narratorMissing: boolean, userMissing: boolean): Promise<{ assignments: Record<string, string>; diagnostics: string[] }> {
    const requestId = `auto-${Date.now().toString(36)}-${++uncastRequestSequence}`
    return new Promise(resolve => {
      const timer = setTimeout(() => { pendingAutoCast.delete(requestId); resolve({ assignments: {}, diagnostics: ['Automatic casting timed out.'] }) }, 35_000)
      pendingAutoCast.set(requestId, { resolve, timer })
      ctx.sendToBackend({ type: 'chat_voice_auto_cast', requestId, chatId, voices, reserved, narratorMissing, userMissing, ghostLifetime: ghostVoiceLifetime })
    })
  }

  function requestUncastVoiceMatches(chatId: string, messageId: string, message: string, sourceHash: string, groups: UncastVoiceGroup[], voices: FavoriteVoice[], reserved: string[], lifetime: number, speakerLookback: number, skippedTrackerTags: string, speechMarkings: string, reduction: ReductionComponentMap, cast: CastSpeaker[]): Promise<UncastVoiceAssignment[]> {
    const requestId = `uncast-${Date.now().toString(36)}-${++uncastRequestSequence}`
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingUncastRequests.delete(requestId)
        reject(new Error('Uncast voice matching timed out.'))
      }, 35_000)
      pendingUncastRequests.set(requestId, { resolve, reject, timer })
      ctx.sendToBackend({ type: 'chat_voice_match_uncast', requestId, chatId, messageId, message, sourceHash, groups, voices, reserved, lifetime, speakerLookback, skippedTrackerTags, speechMarkings, reduction, cast })
    })
  }

  const pendingCommunityRequests = new Map<string, {
    resolve: (value: { items?: CommunityVoice[]; total?: number; hasMore?: boolean; voices?: FavoriteVoice[]; refreshedAt?: string }) => void
    reject: (error: Error) => void
    timer: ReturnType<typeof setTimeout>
  }>()
  let communityRequestSequence = 0

  function requestCommunitySearch(query: { title?: string; tags?: string[]; language?: string[]; sortBy?: string; pageNumber?: number; pageSize?: number }): Promise<{ items: CommunityVoice[]; total: number; hasMore: boolean }> {
    const requestId = `community-${Date.now().toString(36)}-${++communityRequestSequence}`
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingCommunityRequests.delete(requestId)
        reject(new Error('Community voice search timed out.'))
      }, 35_000)
      pendingCommunityRequests.set(requestId, { resolve: value => resolve({ items: value.items ?? [], total: value.total ?? 0, hasMore: value.hasMore ?? false }), reject, timer })
      ctx.sendToBackend({ type: 'chat_voice_search_community', requestId, fishApiKey, title: query.title ?? '', tags: query.tags ?? [], language: query.language ?? [], sortBy: query.sortBy ?? 'score', pageNumber: query.pageNumber ?? 1, pageSize: query.pageSize ?? 20 })
    })
  }

  function requestCommunitySnapshotRefresh(): Promise<{ items: CommunityVoice[]; voices: FavoriteVoice[]; refreshedAt: string }> {
    const requestId = `community-snapshot-${Date.now().toString(36)}-${++communityRequestSequence}`
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingCommunityRequests.delete(requestId)
        reject(new Error('Community snapshot refresh timed out.'))
      }, 35_000)
      pendingCommunityRequests.set(requestId, { resolve: value => resolve({ items: value.items ?? [], voices: value.voices ?? [], refreshedAt: value.refreshedAt ?? '' }), reject, timer })
      ctx.sendToBackend({ type: 'chat_voice_refresh_community_snapshot', requestId, fishApiKey, language: communityVoiceLanguage })
    })
  }

  function speakerDebugName(speakerId: string | null, speakers: Array<{ id: string; name: string }>): string {
    if (speakerId === null) return 'narrator'
    if (speakerId === USER_SPEAKER_ID) return 'user persona'
    if (speakerId === LUMIA_OOC_SPEAKER_ID) return 'Lumia/OOC'
    if (speakerId === UNCAST_SPEAKER_ID) return 'uncast character'
    if (speakerId === UNRESOLVED_SPEAKER_ID) return 'unresolved speech'
    const speaker = speakers.find(candidate => candidate.id === speakerId)
    return speaker ? `${speaker.name} [${speakerId}]` : speakerId
  }

  const SPEAKER_SOURCE_LABELS: Record<SpeakerAssignmentSource, string> = {
    'best-available': 'best-available guess (uncertain)',
    'first-pass': 'first pass',
    'contextual-confirmation': 'contextually confirmed first pass',
    'contextual-review': 'contextual review',
    'opening-exchange': 'opening exchange review',
    'opening-backlink': 'opening backward link',
    'opening-forwardlink': 'opening forward link',
    'chain-fill': 'turn chain fill',
    'chain-override': 'turn chain override',
    'discourse-fill': 'discourse fill',
    'discourse-override': 'discourse override',
    inheritance: 'in-message inheritance',
    'previous-assistant': 'previous assistant',
    'card-title': 'card title',
    'role-fallback': 'role fallback',
    'local-parser': 'local parser',
    unreported: 'unreported',
  }

  function speakerDebugLine(steps: string[], prefix: string): string | undefined {
    return steps.find(step => step.startsWith(prefix))
  }

  function speakerDebugStep(segment: PlaybackSegment, prefix: string): string | undefined {
    return speakerDebugLine(segment.debugPath ?? [], prefix)
  }

  /** Which pipeline stage produced the final speaker for one segment. */
  function speakerAssignmentSource(
    segment: PlaybackSegment,
    parsingMode: PlaybackPreferences['speakerParsingMode'],
    review: SpeakerParseReview,
  ): SpeakerAssignmentSource {
    return speakerAssignmentSourceFromTrace(segment.debugPath ?? [], review.failed || review.usedLlm === false || parsingMode === 'off')
  }

  function speakerSourceDetail(
    segment: PlaybackSegment,
    source: SpeakerAssignmentSource,
    parsingMode: PlaybackPreferences['speakerParsingMode'],
    review: SpeakerParseReview,
  ): string {
    if (source !== 'local-parser') return SPEAKER_SOURCE_LABELS[source]
    if (parsingMode === 'off') return 'local parser (Jev disabled)'
    if (review.failed) return 'local parser (backend review unavailable)'
    const fallback = speakerDebugStep(segment, 'jev-fallback:')
    if (fallback) return `local parser fallback (${fallback.slice('jev-fallback:'.length).trim()})`
    return 'local parser'
  }

  function describeBackendReview(
    localSpeakerId: string | null,
    rawSpeakerId: string | null,
    parsingMode: PlaybackPreferences['speakerParsingMode'],
    review: SpeakerParseReview,
  ): string {
    const before = localSpeakerId ?? 'none'
    const after = rawSpeakerId ?? 'none'
    if (parsingMode === 'off') {
      return localSpeakerId === rawSpeakerId
        ? 'backend-result:matches message-local parser (Jev disabled)'
        : `backend-result:changed message-local ${before} -> ${after} (Jev disabled)`
    }
    if (review.failed) return `backend-result:unavailable (message-local parser: ${after})`
    if (review.usedLlm === false) {
      return localSpeakerId === rawSpeakerId
        ? 'backend-result:local-parser fallback (matches message-local parser)'
        : `backend-result:local-parser fallback (changed message-local ${before} -> ${after})`
    }
    return localSpeakerId === rawSpeakerId
      ? `backend/Jev-result:matches message-local parser (${after})`
      : `backend/Jev-result:changed message-local ${before} -> Jev ${after}`
  }

  /** Two-pass status for the message header, derived from the backend trace. */
  function speakerPipelineHeader(
    segments: PlaybackSegment[],
    parsingMode: PlaybackPreferences['speakerParsingMode'],
    review: SpeakerParseReview,
  ): string[] {
    if (parsingMode === 'off') return ['Jev pipeline: off (attribution is entirely local)']
    if (review.failed) {
      return ['Jev pipeline: unavailable (backend review did not answer; message-local parser used)']
    }
    const steps = segments.flatMap(segment => segment.debugPath ?? [])
    if (review.usedLlm === null) {
      return ['Jev pipeline: status unknown (the backend did not report whether Jev answered)']
    }
    if (review.usedLlm === false) {
      const fallback = steps.find(step => step.startsWith('jev-fallback:') || step.startsWith('jev-disabled:'))
      const reason = fallback?.replace(/^jev-(?:fallback|disabled):/u, '').trim() || 'reason not reported'
      return [`Jev pipeline: first pass not used (${reason}); deterministic parser output used`]
    }
    const lines = ['Jev pipeline: first pass answered; deterministic policy applied after normalization']
    const speechSegments = segments.filter(segment => speakerDebugStep(segment, 'segment-type:speech'))
    const normalized = speechSegments
      .map(segment => speakerDebugStep(segment, 'jev-first-pass-speech-normalized:') ?? speakerDebugStep(segment, 'jev-speech-normalized:'))
      .filter((step): step is string => step !== undefined)
    if (normalized.length > 0) {
      const clear = normalized.filter(step => !step.includes(':unclear')).length
      lines.push(
        `First pass: ${clear} clear / ${normalized.length} quotations`
        + ` (${normalized.length - clear} unresolved or low-confidence)`,
      )
    }
    const turnOmitted = steps.includes('jev-turn-questions:omitted (first-pass question budget)')
    const relations = steps
      .filter(step => step.startsWith('jev-turn-') && step.includes('-choice:'))
      .length
    const chainDecisions = steps
      .filter(step => step.startsWith('chain-decode:'))
      .map(step => step.slice('chain-decode:'.length))
    if (turnOmitted) {
      lines.push('Turn matrix: omitted (first-pass question budget); first-pass policy retained')
    } else if (relations > 0 || chainDecisions.length > 0) {
      const filled = chainDecisions.filter(step => step.startsWith('filled-unresolved')).length
      const overrode = chainDecisions.filter(step => step.startsWith('overrode-clear')).length
      const retained = chainDecisions.filter(step => step.startsWith('retained-unresolved')).length
      const direct = chainDecisions.filter(step => step.startsWith('direct')).length
      const overrideRejected = chainDecisions.filter(step => step.startsWith('override-rejected')).length
      lines.push(
        `Turn matrix: ${relations} relations · ${filled} chain-filled`
        + ` · ${overrode} chain-overrode · ${direct} direct retained`
        + (retained > 0 ? ` · ${retained} unresolved retained` : '')
        + (overrideRejected > 0 ? ` · ${overrideRejected} override rejected` : ''),
      )
    }
    const narrativeAttributions = new Set(
      steps.filter(step => step.startsWith('chain-narrative:attribution=')),
    ).size
    if (narrativeAttributions > 0) {
      lines.push(`Narrative cues: ${narrativeAttributions} unambiguous attributions`)
    }
    const cardDeference = speakerDebugLine(steps, 'card-deference:')
      ?.slice('card-deference:'.length).trim()
    if (cardDeference) lines.push(`Card deference: ${cardDeference}`)
    const request = speakerDebugLine(steps, 'discourse-request:')
      ?.slice('discourse-request:'.length).trim()
    const escalated = steps.includes('discourse-decision:escalated')
    const runIds = [...new Set(steps
      .filter(step => step.startsWith('discourse-run:'))
      .map(step => step.slice('discourse-run:'.length).split(' ')[0] ?? '')
      .filter(runId => runId.length > 0))]
    const triggerCodes = [...new Set(steps
      .filter(step => step.startsWith('discourse-triggers:'))
      .flatMap(step => step.slice('discourse-triggers:'.length).split('; '))
      .map(trigger => trigger.split(' (')[0]?.trim() ?? '')
      .filter(trigger => trigger.length > 0 && trigger !== 'none'))]
    const rejectedRuns = [...new Set(steps
      .filter(step => step.startsWith('discourse-decision:rejected'))
      .map(step => step.slice('discourse-decision:rejected'.length).trim().replace(/^\(|\)$/gu, ''))
      .filter(reason => reason.length > 0))]
    const outcomes = steps.filter(step => step.startsWith('discourse-outcome:'))
    const countOutcome = (name: string) => outcomes
      .filter(step => step === `discourse-outcome:${name}` || step.startsWith(`discourse-outcome:${name} `))
      .length
    if (escalated) {
      lines.push(
        `Discourse review: escalated ${runIds.join(', ') || 'one run'}`
        + ` (triggers: ${triggerCodes.join(', ') || 'not reported'})`,
        `Discourse review result: ${countOutcome('filled-unresolved')} filled`
        + `, ${countOutcome('overrode-conflict')} overrode`
        + `, ${countOutcome('not-a-target')} retained`
        + `, ${outcomes.filter(step => step.startsWith('discourse-outcome:rejected')).length} rejected`,
      )
    } else if (request?.startsWith('failed')) {
      lines.push(`Discourse review: ${request}`)
    } else if (rejectedRuns.length > 0) {
      lines.push(`Discourse review: not escalated (${rejectedRuns.join('; ')})`)
    } else {
      lines.push('Discourse review: not requested')
    }
    return lines
  }

  function updateSpeakerDebugLog(
    messageId: string,
    isUserMessage: boolean,
    defaultSpeakerId: string | null,
    parserSpeakers: Array<{ id: string; name: string }>,
    configuredSpeakers: Array<{ id: string; name: string }>,
    localSegments: PlaybackSegment[],
    finalSegments: PlaybackSegment[],
    aliases: ReadonlyMap<string, string>,
    config: ReturnType<typeof collectConfig>,
    parsingMode: PlaybackPreferences['speakerParsingMode'],
    review: SpeakerParseReview,
  ): void {
    if (!speakerAssignmentDebug) return
    const lines = [
      `Message ${messageId} (${isUserMessage ? 'user' : 'assistant'})`,
      `Parsing mode: ${parsingMode === 'off' ? 'local parser only' : 'Jev with local fallback'}`,
      `TTS tags: ${ttsTagStyle === 'off'
        ? 'off'
        : `${ttsTagStyle === 'gemini38' ? 'Gemini 3.8' : ttsTagStyle} (${ttsTagPlacement === 'llm' ? 'LLM placement' : 'Jev placement'})`}`,
      ...speakerPipelineHeader(finalSegments, parsingMode, review),
      `Default speaker: ${speakerDebugName(defaultSpeakerId, parserSpeakers)}`,
      `Parser roster: ${parserSpeakers.map(speaker => `${speaker.name} [${speaker.id}]`).join(', ') || '(empty)'}`,
      '',
    ]
    const sourceCounts = new Map<SpeakerAssignmentSource, number>()
    let narratorCount = 0
    finalSegments.forEach((segment, index) => {
      const local = localSegments[index]?.text === segment.text
        ? localSegments[index]
        : localSegments.find(candidate => candidate.text === segment.text)
      const rawSpeakerId = segment.speakerId
      const mappedSpeakerId = rawSpeakerId ? aliases.get(rawSpeakerId) ?? rawSpeakerId : null
      const voice = playbackVoiceForSpeaker(
        mappedSpeakerId,
        isUserMessage,
        config.characterVoices,
        config.narratorVoice,
        config.userVoice,
      )
      const localSpeaker = local?.speakerId ?? null
      const isSpeech = segment.debugPath?.some(step => step.startsWith('segment-type:speech')) ?? false
      const source = speakerAssignmentSource(segment, parsingMode, review)
      if (isSpeech) {
        sourceCounts.set(source, (sourceCounts.get(source) ?? 0) + 1)
      } else {
        narratorCount += 1
      }
      const aliasPath = rawSpeakerId && mappedSpeakerId !== rawSpeakerId
        ? `alias-map:${rawSpeakerId} -> ${mappedSpeakerId}`
        : `alias-map:${rawSpeakerId ?? 'none'} (unchanged)`
      const routeName = speakerDebugName(mappedSpeakerId, configuredSpeakers)
      const voicePath = voice
        ? `voice-route:${routeName} -> configured voice ${JSON.stringify(voice)}`
        : `voice-route:${routeName} -> connection default voice`
      lines.push(
        `[${index + 1}] ${JSON.stringify(segment.text.length > 180 ? `${segment.text.slice(0, 177)}...` : segment.text)}`,
        ...((segment.debugPath ?? local?.debugPath ?? ['parser-trace:unavailable']).map(step => `  ${step}`)),
        `  ${describeBackendReview(localSpeaker, rawSpeakerId, parsingMode, review)}`,
        `  source:${isSpeech ? speakerSourceDetail(segment, source, parsingMode, review) : 'narrator'}`,
        ...(segment.ttsText && segment.ttsText !== segment.text
          ? [`  tts-tagged:${JSON.stringify(segment.ttsText.length > 180
              ? `${segment.ttsText.slice(0, 177)}...`
              : segment.ttsText)}`]
          : []),
        `  ${aliasPath}`,
        `  final-speaker:${speakerDebugName(mappedSpeakerId, configuredSpeakers)}`,
        `  ${voicePath}`,
        '',
      )
    })
    const sourceSummary = [...sourceCounts.entries()]
      .map(([source, count]) => `${SPEAKER_SOURCE_LABELS[source]} ${count}`)
      .join(' · ')
    lines.push(
      `Assignment sources: ${sourceSummary || 'no speech segments'} · narrator segments ${narratorCount}`,
      'Legend: jev-* first pass · jev-turn-* and chain-* turn matrix · jev-discourse-* and discourse-* cross-paragraph review · resolution:* deterministic policy · voice-route:* final routing',
    )
    const log = lines.join('\n')
    speakerDebugOutput.value = log
    console.debug('[Chat Voice] Speaker assignment trace\n' + log)
  }

  function appendSpeakerDebugLog(line: string): void {
    if (!speakerAssignmentDebug) return
    speakerDebugOutput.value += `${speakerDebugOutput.value ? '\n' : ''}${line}`
    console.debug(`[Chat Voice] ${line}`)
  }

  function requestDecisionStatus(): Promise<DecisionConnectionStatus> {
    const requestId = `decision-${Date.now().toString(36)}-${++decisionStatusRequestSequence}`
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingDecisionStatusRequests.delete(requestId)
        reject(new Error('Timed out while checking Decision connections.'))
      }, 10_000)
      pendingDecisionStatusRequests.set(requestId, { resolve, reject, timer })
      ctx.sendToBackend({ type: 'chat_voice_decision_status', requestId })
    })
  }

  async function refreshDecisionStatus(): Promise<DecisionConnectionStatus | null> {
    try {
      const status = await requestDecisionStatus()
      decisionConnectionsKnown = true
      decisionConnectionAvailable = status.available && status.hasConnection
      decisionConnectionName = status.defaultConnectionName ?? ''
      decisionStatusFailed = false
      updateSpeakerParsingControls()
      return status
    } catch (error) {
      decisionConnectionsKnown = true
      decisionConnectionAvailable = false
      decisionConnectionName = ''
      decisionStatusFailed = true
      updateSpeakerParsingControls()
      console.warn('[Chat Voice] Could not check Decision connections.', error)
      return null
    }
  }

  function updateSpeakerParsingControls(): void {
    const description = decisionStatusFailed
      ? 'Could not check Decision connections'
      : !decisionConnectionsKnown
        ? 'Checking for a Decision model connection…'
        : decisionConnectionAvailable
          ? (decisionConnectionName
              ? `Uses ${decisionConnectionName} as the default Decision connection`
              : 'Uses the default Lumiverse Decision connection')
          : 'Create a Decision model connection in Lumiverse first'
    speakerParsingPicker.update({
      options: [
        { value: 'off', label: 'Off', sublabel: 'Use the local parser only' },
        {
          value: 'ambiguous',
          label: 'On',
          sublabel: description,
          disabled: decisionStatusFailed || (decisionConnectionsKnown && !decisionConnectionAvailable),
        },
      ],
    })
    const warning = decisionStatusFailed
      ? 'Could not verify a Decision model connection. Jev speaker assignment is unavailable until Lumiverse responds.'
      : decisionConnectionsKnown && !decisionConnectionAvailable
        ? 'Jev speaker assignment needs a Decision model connection. Create one in Lumiverse, then reopen this panel.'
        : ''
    speakerParsingHint.textContent = warning
    speakerParsingHint.hidden = warning === ''
  }

  function requestLlmConnections(): Promise<LlmConnection[]> {
    const requestId = `llm-connections-${Date.now().toString(36)}-${++llmConnectionRequestSequence}`
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingLlmConnectionRequests.delete(requestId)
        reject(new Error('Timed out while loading Lumiverse LLM connections.'))
      }, 15_000)
      pendingLlmConnectionRequests.set(requestId, { resolve, reject, timer })
      ctx.sendToBackend({ type: 'chat_voice_list_llm_connections', requestId })
    })
  }

  async function copyDebugReport(): Promise<void> {
    const text = speakerDebugOutput.value
    if (!text) {
      setStatus('The debug log is empty.')
      return
    }
    try {
      await navigator.clipboard.writeText(text)
      setStatus('Debug report copied to clipboard.', 'saved')
    } catch {
      speakerDebugOutput.focus()
      speakerDebugOutput.select()
      setStatus('Clipboard copy failed; the debug log text is selected for manual copying.', 'error')
    }
  }

  function requestTagPlacements(
    message: string,
    style: Exclude<PlaybackPreferences['ttsTagStyle'], 'off'>,
    connectionId: string,
    model: string,
    items: Array<{
      id: string
      text: string
      emotions: string[]
      styles: string[]
      sounds: string[]
      pauses: Array<'short' | 'long'>
      modulation: boolean
      modulationPoint?: string
      modulationCharIndex?: number
      narrativeBefore: string
      narrativeAfter: string
    }>,
  ): Promise<Array<{ id: string; text: string; emotionTag?: string; modulationTag?: string }>> {
    const requestId = `tag-placement-${Date.now().toString(36)}-${++tagPlacementRequestSequence}`
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingTagPlacementRequests.delete(requestId)
        reject(new Error('Timed out while placing TTS vocal tags.'))
      }, 60_000)
      pendingTagPlacementRequests.set(requestId, { resolve, reject, timer })
      ctx.sendToBackend({
        type: 'chat_voice_place_tags',
        requestId,
        message,
        style,
        connectionId,
        model,
        items,
      })
    })
  }

  function llmConnectionOptions(selectedId = '') {
    const options = llmConnections.map(connection => ({
      value: connection.id,
      label: connection.name,
      sublabel: `${connection.provider}${connection.model ? ` · ${connection.model}` : ''}`,
    }))
    if (selectedId && !llmConnections.some(connection => connection.id === selectedId)) {
      options.unshift({ value: selectedId, label: 'Missing connection', sublabel: selectedId })
    }
    return options
  }

  function updateTtsTagControls(): void {
    ttsTagHint.textContent = ttsTagStyle === 'gemini38'
      ? 'Gemini 3.8 uses angle-bracket vocal events and pauses. Sustained emotion and style require speech_metadata, which the current TTS request does not expose.'
      : ttsTagStyle === 'fish3' && ttsTagPlacement === 'llm'
        ? 'Uses Fish cues and may add delivery shifts or scoped phrase cues where the speech calls for them. These share the existing LLM request; Jev placement uses standard Fish cues.'
      : ttsTagStyle === 'fish' && ttsTagPlacement === 'llm'
        ? 'Every speech gets one or two leading emotions. Fish can also select one mid-speech modulation; up to two sounds and two pauses may be added. All cues for a speech share the grouped placement request.'
        : 'Every speech gets one or two leading emotions. Up to two sounds and two pauses may be added; all cues for a speech share the same grouped placement request.'
    const tagEnabled = ttsTagStyle !== 'off'
    const llmEnabled = tagEnabled && ttsTagPlacement === 'llm'
    ttsTagPlacementPicker.update({
      value: ttsTagPlacement,
      disabled: !tagEnabled,
    })
    tagLlmConnectionPicker.update({
      value: tagLlmConnectionId,
      options: llmConnectionOptions(tagLlmConnectionId),
      disabled: !llmEnabled,
      placeholder: llmConnections.length
        ? 'Use the active Lumiverse LLM connection'
        : 'No LLM connections found; the active connection will be used',
    })
    const modelConnectionId = tagLlmConnectionId || llmConnections.find(
      connection => connection.is_default,
    )?.id || llmConnections[0]?.id || ''
    tagLlmModelInput.update({
      value: tagLlmModel,
      disabled: !llmEnabled,
      connection: modelConnectionId
        ? { kind: 'llm', id: modelConnectionId }
        : { kind: 'llm' },
      refreshKey: modelConnectionId || 'active',
      placeholder: modelConnectionId
        ? 'Use the connection model or search available models'
        : 'Use the active connection model or search available models',
    })
    // Reload the catalog only when the bound connection changes or the picker
    // becomes enabled, so unrelated control updates do not refetch models.
    const connectionChanged = tagLlmModelConnectionId !== modelConnectionId
    const becameEnabled = llmEnabled && !tagLlmModelComboboxEnabled
    tagLlmModelConnectionId = modelConnectionId
    tagLlmModelComboboxEnabled = llmEnabled
    if (llmEnabled && (connectionChanged || becameEnabled)) tagLlmModelInput.refresh()
    updateVoicesTabs()
  }

  function onTtsTagStyleChanged(value: string): void {
    ttsTagStyle = value === 'gemini' || value === 'gemini38' || value === 'fish' || value === 'fish3' ? value : 'off'
    ttsTagPicker.update({ value: ttsTagStyle })
    updatePronunciationPreview()
    updateTtsTagControls()
    scheduleLlmSettingsSave()
  }

  function onTtsTagPlacementChanged(value: string): void {
    ttsTagPlacement = value === 'llm' ? 'llm' : 'jev'
    ttsTagPlacementPicker.update({ value: ttsTagPlacement })
    updateTtsTagControls()
    scheduleLlmSettingsSave()
  }

  function onTagLlmConnectionChanged(value: string): void {
    tagLlmConnectionId = value.trim().slice(0, 128)
    updateTtsTagControls()
    scheduleLlmSettingsSave()
  }

  function onTagLlmModelChanged(value: string): void {
    tagLlmModel = value.trim().slice(0, 256)
    scheduleLlmSettingsSave()
  }

  function refreshLocalState(): void {
    ctx.sendToBackend({
      type: 'chat_voice_refresh',
      chatId: ctx.getActiveChat().chatId,
      ...(ghostLifetimeLoaded ? { ghostLifetime: ghostVoiceLifetime } : {}),
    })
  }

  function requestLocalState(): Promise<ActiveChatState | null> {
    const chatId = ctx.getActiveChat().chatId
    const requestId = `state-${Date.now().toString(36)}-${++stateRequestSequence}`
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingStateRequests.delete(requestId)
        reject(new Error('Timed out while loading the active chat voice settings.'))
      }, 15_000)
      pendingStateRequests.set(requestId, { chatId, resolve, reject, timer })
      ctx.sendToBackend({ type: 'chat_voice_refresh', chatId, requestId })
    })
  }

  function stopPlayback(): boolean {
    const playback = activePlayback
    activePlayback = null
    if (!playback) return false
    playback.playbackStopped = true
    playback.finishAudible()
    playback.controller.abort()
    if (playback.persistenceState === 'not-started' || playback.persistenceState === 'disabled') {
      playback.synthesisController?.abort()
    }
    try { playback.source?.stop() } catch { /* already stopped */ }
    void playback.context.close().catch(() => undefined)
    updatePlaybackButtons()
    return playback.persistenceState === 'pending'
  }

  async function playDecodedBuffer(
    playback: NonNullable<typeof activePlayback>,
    segment: SynthesizedVoiceSegment,
    volume: number,
    onStart?: () => void,
    onRms?: (rms: number) => void,
  ): Promise<AudioBuffer> {
    if (playback.controller.signal.aborted) throw new DOMException('Playback stopped.', 'AbortError')
    const buffer = segment.decodedBuffer
      ?? await playback.context.decodeAudioData(segment.data.slice(0))
    if (playback.controller.signal.aborted) throw new DOMException('Playback stopped.', 'AbortError')
    await new Promise<void>((resolve, reject) => {
      const source = playback.context.createBufferSource()
      const gain = playback.context.createGain()
      gain.gain.value = volume * (segment.normalizationGain ?? 1)
      source.buffer = buffer
      source.connect(gain)
      gain.connect(playback.context.destination)
      const stopRms = onRms ? attachRmsAnalyser(playback.context, gain, onRms, 40) : null
      playback.source = source
      const abort = () => {
        stopRms?.()
        try { source.stop() } catch { /* already stopped */ }
        reject(new DOMException('Playback stopped.', 'AbortError'))
      }
      playback.controller.signal.addEventListener('abort', abort, { once: true })
      source.onended = () => {
        stopRms?.()
        playback.controller.signal.removeEventListener('abort', abort)
        playback.source = null
        resolve()
      }
      source.start()
      onStart?.()
    })
    return buffer
  }

  async function encodeCapturedWav(
    segments: SynthesizedVoiceSegment[],
    contextClass: typeof AudioContext,
    signal: AbortSignal,
  ): Promise<ArrayBuffer> {
    signal.throwIfAborted()
    const decodeContext = new contextClass()
    try {
      const decoded: AudioBuffer[] = []
      for (const segment of segments) {
        signal.throwIfAborted()
        decoded.push(segment.decodedBuffer ?? await decodeContext.decodeAudioData(segment.data.slice(0)))
      }
      signal.throwIfAborted()
      return encodeConcatenatedWav(decoded.map((buffer, index) => ({
        sampleRate: buffer.sampleRate,
        channels: Array.from(
          { length: buffer.numberOfChannels },
          (_, channel) => buffer.getChannelData(channel),
        ),
        gain: segments[index]?.normalizationGain ?? 1,
      })))
    } finally {
      await decodeContext.close().catch(() => undefined)
    }
  }

  async function persistCapturedAudio(
    chatId: string,
    messageId: string,
    swipeId: number | undefined,
    segments: SynthesizedVoiceSegment[],
    contextClass: typeof AudioContext,
    signal: AbortSignal,
    waitForSafeFallback: () => Promise<void>,
    onWavAssembly: (normalized: boolean) => void,
    verifyBeforeSave?: () => Promise<void>,
  ): Promise<SavedMessageAudioResult> {
    signal.throwIfAborted()
    const normalized = segments.some(segment => segment.normalizationGain !== undefined)
    if (normalized) {
      onWavAssembly(true)
      const wav = await encodeCapturedWav(segments, contextClass, signal)
      await verifyBeforeSave?.()
      return saveMessageAudio(
        chatId,
        messageId,
        swipeId,
        [{ data: wav, mime: 'audio/wav' }],
        signal,
      )
    }
    try {
      await verifyBeforeSave?.()
      return await saveMessageAudio(chatId, messageId, swipeId, segments, signal)
    } catch (segmentSaveError) {
      if (['AbortError', 'AudioSaveVerificationError'].includes((segmentSaveError as { name?: string })?.name ?? '')) throw segmentSaveError
      await waitForSafeFallback()
      if (signal.aborted) throw new DOMException('Audio saving stopped.', 'AbortError')
      onWavAssembly(false)
      const wav = await encodeCapturedWav(segments, contextClass, signal)
      await verifyBeforeSave?.()
      return saveMessageAudio(
        chatId,
        messageId,
        swipeId,
        [{ data: wav, mime: 'audio/wav' }],
        signal,
      )
    }
  }

  interface LimelightCachedClip {
    index: number
    speaker: string
    speakerId?: string
    speakerName?: string
    text: string
    durationMs: number
    data: ArrayBuffer
    mime: string
  }
  const limelightCachedClips = new Map<string, LimelightCachedClip[]>()

  function rememberLimelightClip(cacheKey: string, clip: LimelightCachedClip): void {
    const existing = limelightCachedClips.get(cacheKey) ?? []
    const idx = existing.findIndex(item => item.index === clip.index)
    if (idx >= 0) existing[idx] = clip
    else existing.push(clip)
    existing.sort((a, b) => a.index - b.index)
    if (!limelightCachedClips.has(cacheKey) && limelightCachedClips.size >= 20) {
      const oldest = limelightCachedClips.keys().next().value
      if (oldest !== undefined) limelightCachedClips.delete(oldest)
    }
    limelightCachedClips.set(cacheKey, existing)
  }

  function findSavedAudioAttachmentId(message: PlaybackMessage): string | null {
    const attachments = message.extra?.attachments
    if (!Array.isArray(attachments)) return null
    const found = attachments.find((candidate) => {
      if (!candidate || typeof candidate !== 'object') return false
      const att = candidate as SavedAudioAttachment
      return att.type === 'audio' && typeof att.image_id === 'string' && att.image_id.length > 0
        && (att.swipe_id === undefined || att.swipe_id === message.swipe_id)
    }) as SavedAudioAttachment | undefined
    return found?.image_id ?? null
  }

  async function tryPlayLimelightSavedAudio(
    chatId: string,
    message: PlaybackMessage,
    limelightOptions: LimelightPlayMessageOptions,
  ): Promise<boolean> {
    const messageId = message.id
    const cacheKey = `${chatId}\u0000${messageId}\u0000${message.swipe_id ?? 0}`
    const cached = limelightCachedClips.get(cacheKey)
    const contextClass = window.AudioContext ?? (window as typeof window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
    if (!contextClass) return false

    if (cached && cached.length > 0) {
      const controller = new AbortController()
      const audioContext = new contextClass()
      let finishAudible = () => {}
      const audibleDone = new Promise<void>((resolve) => { finishAudible = resolve })
      const playback: NonNullable<typeof activePlayback> = {
        messageId,
        controller,
        synthesisController: null,
        context: audioContext,
        source: null,
        persistenceState: 'disabled',
        persistenceError: null,
        playbackStopped: false,
        playbackFinished: false,
        audibleDone,
        finishAudible,
      }
      activePlayback = playback
      try {
        if (audioContext.state === 'suspended') await audioContext.resume()
        emitCustomVoiceEvent(ctx.events, 'custom_voice:playback-plan', {
          messageId,
          segments: cached.map(c => ({
            index: c.index,
            speaker: c.speaker,
            speakerId: c.speakerId ?? c.speaker,
            speakerName: c.speakerName ?? c.speaker,
            text: c.text,
            isNarrator: false,
            estimatedDurationMs: c.durationMs,
          })),
        })
        for (const clip of cached) {
          if (controller.signal.aborted) break
          if (limelightOptions.manualSegmentAdvance) {
            await limelightGate.waitFor(messageId, clip.index, controller.signal)
            if (controller.signal.aborted) break
          }
          const decoded = await audioContext.decodeAudioData(clip.data.slice(0))
          const seg: SynthesizedVoiceSegment = {
            data: clip.data.slice(0),
            mime: clip.mime,
            decodedBuffer: decoded,
          }
          const durationMs = Math.round(decoded.duration * 1000)
          emitCustomVoiceEvent(ctx.events, 'custom_voice:segment-start', {
            messageId,
            index: clip.index,
            speaker: clip.speaker,
            speakerId: clip.speakerId ?? clip.speaker,
            speakerName: clip.speakerName ?? clip.speaker,
            durationMs,
          })
          const onRms = (rms: number) => emitCustomVoiceEvent(ctx.events, 'custom_voice:audio-frame', { speaker: clip.speaker, rms })
          await playDecodedBuffer(playback, seg, 1, undefined, onRms)
        }
        playback.playbackFinished = true
        emitCustomVoiceEvent(ctx.events, 'custom_voice:playback-end', { messageId, reason: controller.signal.aborted ? 'stopped' : 'completed' })
      } catch {
        emitCustomVoiceEvent(ctx.events, 'custom_voice:playback-end', { messageId, reason: 'error' })
      } finally {
        finishAudible()
        if (activePlayback === playback) activePlayback = null
        try { await audioContext.close() } catch { /* ignore */ }
      }
      setStatus('Replaying saved Limelight voice audio…', 'saved')
      return true
    }

    const attachmentId = findSavedAudioAttachmentId(message)
    if (!attachmentId) return false

    let audioBytes: ArrayBuffer | null = null
    const urls = [
      `/api/v1/images/${encodeURIComponent(attachmentId)}`,
      `/api/v1/media/${encodeURIComponent(attachmentId)}`,
      `/api/v1/chats/${encodeURIComponent(chatId)}/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(attachmentId)}`,
    ]
    for (const url of urls) {
      try {
        const res = await fetch(url, { credentials: 'same-origin' })
        if (res.ok) {
          const buf = await res.arrayBuffer()
          if (buf.byteLength > 0) {
            audioBytes = buf
            break
          }
        }
      } catch {
        // Try next endpoint
      }
    }
    if (!audioBytes) return false

    const controller = new AbortController()
    const audioContext = new contextClass()
    let finishAudible = () => {}
    const audibleDone = new Promise<void>((resolve) => { finishAudible = resolve })
    const playback: NonNullable<typeof activePlayback> = {
      messageId,
      controller,
      synthesisController: null,
      context: audioContext,
      source: null,
      persistenceState: 'disabled',
      persistenceError: null,
      playbackStopped: false,
      playbackFinished: false,
      audibleDone,
      finishAudible,
    }
    activePlayback = playback
    try {
      if (audioContext.state === 'suspended') await audioContext.resume()
      const decoded = await audioContext.decodeAudioData(audioBytes.slice(0))
      const durationMs = Math.round(decoded.duration * 1000)
      emitCustomVoiceEvent(ctx.events, 'custom_voice:playback-plan', {
        messageId,
        segments: [{ index: 0, speaker: 'primary', text: message.content, isNarrator: false, estimatedDurationMs: durationMs }],
      })
      if (limelightOptions.manualSegmentAdvance) {
        await limelightGate.waitFor(messageId, 0, controller.signal)
        if (controller.signal.aborted) return true
      }
      emitCustomVoiceEvent(ctx.events, 'custom_voice:segment-start', {
        messageId,
        index: 0,
        speaker: 'primary',
        durationMs,
      })
      const onRms = (rms: number) => emitCustomVoiceEvent(ctx.events, 'custom_voice:audio-frame', { speaker: 'primary', rms })
      await playDecodedBuffer(playback, { data: audioBytes.slice(0), mime: 'audio/wav', decodedBuffer: decoded }, 1, undefined, onRms)
      playback.playbackFinished = true
      emitCustomVoiceEvent(ctx.events, 'custom_voice:playback-end', { messageId, reason: controller.signal.aborted ? 'stopped' : 'completed' })
    } catch {
      emitCustomVoiceEvent(ctx.events, 'custom_voice:playback-end', { messageId, reason: 'error' })
    } finally {
      finishAudible()
      if (activePlayback === playback) activePlayback = null
      try { await audioContext.close() } catch { /* ignore */ }
    }
    setStatus('Replaying saved voice attachment…', 'saved')
    return true
  }

  function hasSavedAudioForCurrentSwipe(message: PlaybackMessage): boolean {
    const attachments = message.extra?.attachments
    if (!Array.isArray(attachments)) return false
    return attachments.some((candidate) => {
      if (!candidate || typeof candidate !== 'object') return false
      const attachment = candidate as SavedAudioAttachment
      return attachment.type === 'audio'
        && (attachment.swipe_id === undefined || attachment.swipe_id === message.swipe_id)
    })
  }

  async function playMessage(
    messageId: string,
    nativeRegenerationAction = false,
    automatic = false,
    expectedSwipe?: AutoplaySwipeSnapshot,
    limelightOptions?: LimelightPlayMessageOptions,
  ): Promise<void> {
    stopSoundPreview()
    if (activePlayback?.messageId === messageId) {
      if (automatic) return
      playbackStartup.cancel()
      const finishingSave = stopPlayback()
      setStatus(finishingSave ? 'Playback stopped; finishing saved audio…' : 'Playback stopped.')
      return
    }

    const requestedChatId = ctx.getActiveChat().chatId
    if (!requestedChatId) {
      setStatus('Open a chat before starting voice playback.', 'error')
      return
    }
    const startupToken = playbackStartup.begin(requestedChatId, messageId, automatic)
    if (startupToken === null) {
      if (!automatic) setStatus('Playback stopped.')
      return
    }
    const cancelPreviousWork = () => {
      stopVoicePreview()
      stopPlayback()
      const cancelled = cancelBackgroundPlaybackWork(backgroundSynthesisControllers, backgroundSynthesisByMessage)
      if (cancelled) appendSpeakerDebugLog(`Cancelled ${cancelled} previous synthesis/save job(s) for new playback.`)
    }
    if (!automatic) cancelPreviousWork()
    const ownsStartup = () => playbackStartup.owns(startupToken) && !autoPlaybackDisposed
      && ctx.getActiveChat().chatId === requestedChatId && (!automatic || autoPlayback)
    try {
    let message: PlaybackMessage
    try {
      message = await requestPlaybackMessage(requestedChatId, messageId)
    } catch (error) {
      if (ownsStartup()) setStatus(error instanceof Error ? error.message : 'Could not load this message.', 'error')
      return
    }
    if (!ownsStartup()) return
    const automaticSkip = automatic ? automaticPlaybackSkipReason(message, expectedSwipe) : null
    if (automaticSkip === 'user-message') { appendSpeakerDebugLog(`Autoplay skipped: message ${messageId} belongs to the user.`); return }
    if (automaticSkip === 'changed-swipe') {
      appendSpeakerDebugLog(`Autoplay skipped: message ${messageId} changed swipe or content after generation (expected swipe ${expectedSwipe?.swipeId ?? 'unknown'}, active swipe ${message.swipe_id ?? 0}).`)
      return
    }
    if (automatic) cancelPreviousWork()

    if (limelightOptions?.preferSavedAudio && !message.is_user) {
      const replayed = await tryPlayLimelightSavedAudio(requestedChatId, message, limelightOptions)
      if (replayed) return
    }

    const regeneratingSavedAudio = !message.is_user
      && (nativeRegenerationAction || (!automatic && hasSavedAudioForCurrentSwipe(message)))
    if (regeneratingSavedAudio) {
      const { confirmed } = await ctx.ui.showConfirm({
        title: 'Regenerate TTS audio?',
        message: 'This will replace the saved audio attached to this message with a new TTS synthesis. The current recording will be deleted.',
        confirmLabel: 'Regenerate',
        cancelLabel: 'Keep current',
        variant: 'warning',
      })
      if (!confirmed || !ownsStartup()) return
    }

    if (activePlayback) {
      stopPlayback()
    }
    const localChatId = ctx.getActiveChat().chatId
    if (activeChat?.id !== localChatId) {
      setStatus('Loading this chat’s voice settings…')
      try {
        await requestLocalState()
      } catch (error) {
        if (ownsStartup()) setStatus(error instanceof Error ? error.message : 'Could not load this chat’s voice settings.', 'error')
        return
      }
    }
    if (!ownsStartup() || !activeChat || activeChat.id !== ctx.getActiveChat().chatId) return
    const playbackChat = activeChat
    const config = collectConfig()
    const connectionVersionAtLoad = globalConnectionVersion
    const preferences = await loadPlaybackPreferences()
    if (explicitSpeakerTagsDirty) preferences.explicitSpeakerTags = explicitSpeakerTags
    if (customSpeechMarkingsDirty) preferences.customSpeechMarkings = customSpeechMarkings
    if (pronunciationDirty) preferences.pronunciationRules = pronunciationRules
    if (speedSettingsDirty) {
      preferences.globalSpeechSpeed = globalSpeechSpeed
      preferences.speechSpeedOffsets = { ...speechSpeedOffsets }
    }
    if (volumeSettingsDirty) {
      preferences.globalSpeechVolume = globalSpeechVolume
      preferences.speechVolumes = { ...speechVolumes }
    }
    if (!ownsStartup()) return
    if (savingSoundVolumes) {
      preferences.eventSoundVolume = eventSoundVolume
      preferences.ambienceSoundVolume = ambienceSoundVolume
      preferences.narratorVolume = narratorVolume
      preferences.characterVolume = characterVolume
    }
    if (llmSettingsSaveTimer || savingLlmSettings) {
      preferences.speakerParsingMode = speakerParsingMode
      preferences.ttsTagStyle = ttsTagStyle
      preferences.ttsTagPlacement = ttsTagPlacement
      preferences.tagLlmConnectionId = tagLlmConnectionId
      preferences.tagLlmModel = tagLlmModel
    }
    const parsedPronunciations = parsePronunciationRules(preferences.pronunciationRules, Math.random, preferences.ttsTagStyle === 'fish' || preferences.ttsTagStyle === 'fish3')
    if (advancedSettingsSaveTimer || savingAdvancedSettings) {
      preferences.playbackBufferSegments = playbackBufferSegments
      preferences.concurrentGenerations = concurrentGenerationLimit
      preferences.rateLimitWaitSeconds = rateLimitWaitSeconds
      preferences.ghostVoiceLifetime = ghostVoiceLifetime
      preferences.speakerLookback = speakerLookback
      preferences.autoVoiceCasting = autoVoiceCasting
      preferences.autoPlayback = autoPlayback
      preferences.speakerAssignmentDebug = speakerAssignmentDebug
      preferences.skipNarration = skipNarration
      preferences.reductionComponents = { ...reductionComponents }
    } else {
      playbackBufferSegments = preferences.playbackBufferSegments
      concurrentGenerationLimit = preferences.concurrentGenerations
      rateLimitWaitSeconds = preferences.rateLimitWaitSeconds
      speakerAssignmentDebug = preferences.speakerAssignmentDebug
      skipNarration = preferences.skipNarration
      reductionComponents = { ...preferences.reductionComponents }
    }
    const connectionId = savingGlobalConnection || connectionVersionAtLoad !== globalConnectionVersion
      ? lumiverseConnectionId
      : resolveGlobalTtsConnection(preferences.connectionId, connections)
    if (!connectionId) {
      setStatus('Choose a TTS connection before playing.', 'error')
      return
    }
    // Start the independent scene plan before auto-casting and audio-context setup.
    // Resolve failures into a value so an abandoned startup never leaks a rejection.
    const eventSourceText = preparePlaybackContent(message.content, preferences.skippedTrackerTags, preferences.customSpeechMarkings)
    const soundPlanStarted = Date.now()
    const soundPlanProgress: Array<{ stage: string; elapsedMs: number }> = []
    const earlySoundPlan = (preferences.eventSounds || preferences.ambienceSounds) && eventSourceText.length <= 30000 && eventSourceText.trim()
      ? soundLibraryRequest('chat_voice_sound_scene_plan', { message: eventSourceText, connectionId: preferences.tagLlmConnectionId, model: preferences.tagLlmModel, suggestMissing: preferences.suggestMissingSounds || preferences.autoSoundLookup }, progress => { soundPlanProgress.push(progress) })
        .then(result => ({ result, error: null, completedAt: Date.now() }), error => ({ result: null, error, completedAt: Date.now() }))
      : null
    const openingSoundPlan = earlySoundPlan
      ? soundLibraryRequest('chat_voice_sound_scene_plan', { message: eventSourceText, connectionId: preferences.tagLlmConnectionId, model: preferences.tagLlmModel, opening: true })
        .then(result => ({ result, error: null, completedAt: Date.now() }), error => ({ result: null, error, completedAt: Date.now() }))
      : null
    const earlyAmbiencePlan = earlySoundPlan && preferences.ambienceSounds
      ? soundLibraryRequest('chat_voice_sound_scene_plan', { message: eventSourceText, connectionId: preferences.tagLlmConnectionId, model: preferences.tagLlmModel, ambienceEarly: true, includeAutomatic: preferences.autoSoundLookup })
        .then(result => ({ result, error: null, completedAt: Date.now() }), error => ({ result: null, error, completedAt: Date.now() }))
      : null
    // Fall back explicitly to the connection profile's voice instead of
    // omitting the field. A provider that applies voice through mutable
    // connection state can otherwise replay whichever voice was last used by
    // another playback or chat.
    const connectionProfileVoice = (
      connections.find(connection => connection.id === connectionId)?.voice ?? ''
    ).trim()
    let autoCastDiagnostics: string[] = []
    if (preferences.autoVoiceCasting && poolVoicesForAutoCast().length && (!config.narratorVoice || !config.userVoice || playbackChat.characters.some(character => !config.characterVoices[character.id]))) {
      flushSave()
      const autoResult = await requestAutoCast(playbackChat.id, poolVoicesForAutoCast(), [connectionProfileVoice, config.narratorVoice, config.userVoice, ...Object.values(config.characterVoices)].filter(Boolean), !config.narratorVoice, !config.userVoice)
      if (!ownsStartup()) return
      const assigned = autoResult.assignments
      autoCastDiagnostics = autoResult.diagnostics
      if (assigned.narrator && !config.narratorVoice) config.narratorVoice = assigned.narrator
      if (assigned.user && !config.userVoice) config.userVoice = assigned.user
      for (const [id, voice] of Object.entries(assigned)) if (id !== 'narrator' && id !== 'user' && !config.characterVoices[id]) config.characterVoices[id] = voice
    }
    if (preferences.speakerAssignmentDebug) {
      const profile = connections.find(connection => connection.id === connectionId)
      appendSpeakerDebugLog(
        `TTS connection profile: id=${JSON.stringify(connectionId)}, `
          + `provider=${JSON.stringify(profile?.provider ?? '')}, `
          + `model=${JSON.stringify(profile?.model ?? '')}, `
          + `defaultVoice=${JSON.stringify(profile?.voice ?? '')}, `
          + `narratorVoice=${JSON.stringify(config.narratorVoice || '<connection default>')}, `
          + `userVoice=${JSON.stringify(config.userVoice || '<none>')}`,
      )
    }
    const contextClass = window.AudioContext
      ?? (window as typeof window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
    if (!contextClass) {
      setStatus('Web Audio is unavailable in this browser.', 'error')
      return
    }
    const audioContext = new contextClass()
    if (automatic) {
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([
          audioContext.resume(),
          new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Automatic playback needs a browser interaction. Click a play button to enable audio.')), 2000) }),
        ])
      } catch (error) {
        void audioContext.close().catch(() => undefined)
        if (ownsStartup()) setStatus(error instanceof Error ? error.message : 'Automatic playback could not start.', 'error')
        return
      } finally { if (timer) clearTimeout(timer) }
    } else {
      try { await audioContext.resume() } catch (error) { void audioContext.close().catch(() => undefined); throw error }
    }
    if (!ownsStartup()) { void audioContext.close().catch(() => undefined); return }
    let audibleFinished = false
    let resolveAudibleDone: (() => void) | null = null
    const audibleDone = new Promise<void>((resolve) => {
      resolveAudibleDone = resolve
    })
    const playback = {
        messageId,
        controller: new AbortController(),
        synthesisController: null as AbortController | null,
        context: audioContext,
        source: null as AudioBufferSourceNode | null,
        persistenceState: 'not-started' as const as 'disabled' | 'not-started' | 'pending' | 'saved' | 'failed',
        persistenceError: null as string | null,
        playbackStopped: false,
        playbackFinished: false,
        audibleDone,
        finishAudible: () => {
          if (audibleFinished) return
          audibleFinished = true
          resolveAudibleDone?.()
      },
    }
    // A different request may have started while this one was awaiting setup.
    if (activePlayback) stopPlayback()
    activePlayback = playback
    playbackStartup.finish(startupToken)
    updatePlaybackButtons()
    const playbackSetupFinishedAt = Date.now()
    suggestionPlayback = playback
    missingSoundSuggestions.textContent = 'No missing-sound suggestions for the current playback.'

    // Only the explicit event-sounds opt-in authorizes sharing this message and
    // sound metadata with the selected LLM and default Decision connections.
    let eventCues: SoundSceneCue[] = []
    let openingCues: SoundSceneCue[] = []
    let localOpeningCue: SoundSceneCue | null = null
    let resolveLocalOpening!: (ready: boolean) => void
    const localOpeningReady = new Promise<boolean>(resolve => { resolveLocalOpening = resolve })
    let fullCues: SoundSceneCue[] | null = null
    let mergedPlan: SoundSceneCue[] | null = null
    let eventSpans: Array<{ start: number; end: number } | null> = []
    const cueArrivalBoundary = new Map<SoundSceneCue, number>()
    const eventAssets = new Map<string, SynthesizedVoiceSegment>()
    const partialAmbience = new Set<string>()
    const progressiveBacklog = new ProgressiveWavBacklog()
    let onSoundAssetReady: (id: string) => void = () => {}
    let finishPartialAmbience: (id: string, asset: SynthesizedVoiceSegment) => void = () => {}
    let appendPartialAmbience: (id: string, channels: Float32Array[], startFrame: number, sampleRate: number) => boolean = () => false
    const soundAssetKinds = new Map<string, 'event' | 'ambience'>()
    const soundAssetNames = new Map<string, string>()
    let soundLibrarySnapshot: FavoriteSound[] | null = null
    const soundCreditAssets = new Map<string, NonNullable<SavedAudioRecord['soundCredits']>[number]>()
    const usedSoundCredits = new Map<number, NonNullable<SavedAudioRecord['soundCredits']>[number]>()
    const soundLoadQueue = new SoundLoadQueue(2)
    const automaticSoundIds = new Set<string>()
    const automaticDiagnostics: string[] = []
    let automaticDiagnosticsReady = false
    const logAutomaticSound = (line: string) => {
      const text = `Automatic sound: ${line}`
      if (!automaticDiagnosticsReady) automaticDiagnostics.push(text)
      else if (suggestionPlayback === playback) appendSpeakerDebugLog(text)
    }
    logAutomaticSound(`enabled=${preferences.autoSoundLookup}, events=${preferences.eventSounds}, ambience=${preferences.ambienceSounds}, planner=${earlySoundPlan ? 'requested' : 'not requested'}.`)
    const automaticCache = preferences.autoSoundLookup
      ? soundLibraryRequest('chat_voice_sound_library_list', { automatic: true }).then(result => { const entries = result.favorites ?? []; logAutomaticSound(`cache loaded: entries=${entries.length}.`); return entries }).catch(() => { logAutomaticSound('cache read failed; continuing with an empty cache.'); return [] as FavoriteSound[] })
      : Promise.resolve([] as FavoriteSound[])
    let soundWorkClosed = false
    const soundLoadStatus = new Map<string, string>()
    let eventPlanState = 'not-requested'
    let openingPlanState = openingSoundPlan ? 'pending' : 'not-requested'
    let eventAssetFailures = 0
    let lastReachedSoundBoundary = -1
    let planReceivedAfterBoundary = -1
    const selectedEventCues = new Set<SoundSceneCue>()
    const mixedAmbienceKeys = new Set<string>()
    const selectedEvents = new Map<number, SynthesizedVoiceSegment[]>()
    const mixedVoices = new Map<number, SynthesizedVoiceSegment>()
    const capturedTimeline: PlaybackTimelineTrack[] = []
    let timelineOrigin: number | null = null
    let timelineEnd = 0
    let timelineUsed = false
    let stopContinuousAmbience: (fade?: boolean) => void = () => {}
    const pendingAmbienceFades = new Set<Promise<void>>()
    const selectedAudio = { events: selectedEvents, voices: mixedVoices, timeline: capturedTimeline, get origin() { return timelineOrigin }, get end() { return timelineEnd }, get continuous() { return timelineUsed } }
    let eventSelectionStarted = false
    let resolveEventSelection!: (selection: typeof selectedAudio | null) => void
    const eventSelection = new Promise<typeof selectedAudio | null>(resolve => { resolveEventSelection = resolve })
    if (!preferences.eventSounds && !preferences.ambienceSounds) resolveEventSelection(selectedAudio)
    const prepareEventAsset = (id: string, priority = false): Promise<void> => {
      if (!soundLoadStatus.has(id)) soundLoadStatus.set(id, 'queued')
      return soundLoadQueue.enqueue(id, async () => {
        if (soundWorkClosed || playback.controller.signal.aborted) return
        const loadStart = Date.now()
        soundLoadStatus.set(id, 'requesting')
        try {
          const asset = await readSoundAudio(id, () => soundWorkClosed || playback.controller.signal.aborted, (received, total) => { soundLoadStatus.set(id, `transferring ${received}/${total} bytes`) }, automaticSoundIds.has(id), audioContext, (buffer, favorite) => {
            if (soundWorkClosed || playback.controller.signal.aborted) return
            const channels = Array.from({ length: buffer.numberOfChannels }, (_, channel) => buffer.getChannelData(channel))
            const provenance = favorite.provenance
            if (provenance && isFreesoundImportLicense(provenance.license)) soundCreditAssets.set(id, { title: provenance.title || favorite.name, creator: provenance.creator, soundId: provenance.soundId, license: isFreesoundCc0(provenance.license) ? 'https://creativecommons.org/publicdomain/zero/1.0/' : provenance.license })
            soundAssetKinds.set(id, 'ambience')
            soundAssetNames.set(id, favorite.name)
            partialAmbience.add(id)
            eventAssets.set(id, { data: new ArrayBuffer(0), mime: 'audio/wav', decodedBuffer: buffer, normalizationGain: Math.min(4, soundCategoryGain(channels, 'ambience') * preferences.ambienceSoundVolume) })
            onSoundAssetReady(id)
          }, (channels, startFrame, sampleRate) => {
            if (!soundWorkClosed && partialAmbience.has(id) && !appendPartialAmbience(id, channels, startFrame, sampleRate)) {
              progressiveBacklog.add(id, { channels, startFrame, sampleRate })
            }
          })
          if (soundWorkClosed || playback.controller.signal.aborted) return
          if (!['event', 'ambience'].includes(asset.favorite.kind)) throw new Error('Unavailable sound.')
          soundAssetNames.set(id, asset.favorite.name)
          const transferMs = Date.now() - loadStart
          soundLoadStatus.set(id, 'decoding')
          const decodeStart = Date.now()
          const decoded = asset.decodedBuffer ?? await audioContext.decodeAudioData(asset.bytes.buffer)
          if (soundWorkClosed || playback.controller.signal.aborted) return
          const decodeMs = Date.now() - decodeStart
          if (!isSupportedSoundDuration(decoded.duration) || decoded.numberOfChannels < 1 || decoded.numberOfChannels > 2) throw new Error('Unsupported sound.')
          const frames = Math.min(decoded.length, Math.floor(decoded.sampleRate * (asset.favorite.kind === 'event' ? 5 : MAX_FAVORITE_SOUND_SECONDS)))
          if (!frames) throw new Error('Empty event sound.')
          const cropped = frames === decoded.length ? decoded : audioContext.createBuffer(decoded.numberOfChannels, frames, decoded.sampleRate)
          if (cropped !== decoded) for (let channel = 0; channel < decoded.numberOfChannels; channel++) cropped.copyToChannel(decoded.getChannelData(channel).subarray(0, frames), channel)
          const channels = Array.from({ length: cropped.numberOfChannels }, (_, channel) => cropped.getChannelData(channel))
          soundAssetKinds.set(id, asset.favorite.kind)
          const provenance = asset.favorite.provenance
          if (provenance && isFreesoundImportLicense(provenance.license)) soundCreditAssets.set(id, { title: provenance.title || asset.favorite.name, creator: provenance.creator, soundId: provenance.soundId, license: isFreesoundCc0(provenance.license) ? 'https://creativecommons.org/publicdomain/zero/1.0/' : provenance.license })
          const categoryVolume = asset.favorite.kind === 'ambience' ? preferences.ambienceSoundVolume : preferences.eventSoundVolume
          const complete = { data: new ArrayBuffer(0), mime: 'audio/wav', decodedBuffer: cropped, normalizationGain: Math.min(4, (asset.progressiveGain ?? soundCategoryGain(channels, asset.favorite.kind)) * categoryVolume) }
          eventAssets.set(id, complete)
          partialAmbience.delete(id)
          progressiveBacklog.take(id)
          finishPartialAmbience(id, complete)
          onSoundAssetReady(id)
          soundLoadStatus.set(id, 'ready')
          appendSpeakerDebugLog(`Sound timing: asset=${id}, transfer=${transferMs}ms, decode=${decodeMs}ms, total=${Date.now() - loadStart}ms, incremental-wav=${!!asset.decodedBuffer}, reused-decoded=${cropped === decoded}.`)
        } catch { partialAmbience.delete(id); progressiveBacklog.take(id); eventAssets.delete(id); if (!soundWorkClosed && !playback.controller.signal.aborted) { eventAssetFailures++; soundLoadStatus.set(id, 'failed') } }
      }, priority)
    }
    if ((preferences.eventSounds || preferences.ambienceSounds) && eventSourceText.length <= 30000 && eventSourceText.trim()) {
      eventPlanState = 'pending'
      // A bounded local shortlist only prefetches assets; the model still selects cues.
      const soundListStarted = Date.now()
      void soundLibraryRequest('chat_voice_sound_library_list').then(result => {
        appendSpeakerDebugLog(`Sound timing: local library list=${Date.now() - soundListStarted}ms.`)
        soundLibrarySnapshot = result.favorites ?? []
        for (const sound of result.favorites ?? []) soundAssetNames.set(sound.id, sound.name)
        const kinds: Array<'event' | 'ambience'> = []
        if (preferences.eventSounds) kinds.push('event')
        if (preferences.ambienceSounds) kinds.push('ambience')
        const local = preferences.ambienceSounds ? localOpeningAmbience(eventSourceText, result.favorites ?? []) : null
        if (local?.assetId && !soundWorkClosed && !playback.controller.signal.aborted) {
          appendSpeakerDebugLog('Sound timing: local opening ambience identified; prioritizing asset.')
          const acceptLocal = () => {
            if (soundWorkClosed || playback.controller.signal.aborted || !eventAssets.has(local.assetId!) || fullCues !== null || openingPlanState === 'completed') return
            localOpeningCue = local
            openingCues = [local]
            cueArrivalBoundary.set(local, lastReachedSoundBoundary)
            eventCues = [local]
            appendSpeakerDebugLog('Sound timing: local opening ambience ready; playback need not wait for the model.')
            resolveLocalOpening(true)
          }
          onSoundAssetReady = id => { if (id === local.assetId) acceptLocal() }
          void prepareEventAsset(local.assetId, true).then(() => { acceptLocal(); resolveLocalOpening(false) })
        } else resolveLocalOpening(false)
        if (!soundWorkClosed && !playback.controller.signal.aborted) for (const sound of shortlistSoundAssets(eventSourceText, result.favorites ?? [], 8, kinds)) void prepareEventAsset(sound.id)
      }).catch(() => { eventAssetFailures++; resolveLocalOpening(false) })
      missingSoundSuggestions.textContent = preferences.suggestMissingSounds ? 'Looking for missing sounds in this scene…' : 'No missing-sound suggestions for the current playback.'
      if (openingSoundPlan) void openingSoundPlan.then(async response => {
        if (soundWorkClosed || playback.controller.signal.aborted) return
        if (response.error || !response.result) { openingPlanState = 'failed'; appendSpeakerDebugLog(`Opening sound plan failed after ${response.completedAt - soundPlanStarted}ms.`); return }
        openingPlanState = 'completed'
        appendSpeakerDebugLog(`Sound timing: opening planner round-trip=${response.completedAt - soundPlanStarted}ms${response.result.soundTimings ? `, generation=${response.result.soundTimings.generationMs}ms, candidates=${response.result.soundTimings.candidateCount ?? '?'}` : ''}.`)
        if (fullCues !== null) { appendSpeakerDebugLog('Opening sound plan ignored: full plan already arrived.'); return }
        localOpeningCue = null
        const incoming = (response.result.cues ?? []).filter(cue => cue.kind === 'event' ? preferences.eventSounds : preferences.ambienceSounds)
        openingCues = mergeOpeningSoundCues(openingCues, incoming, eventSpans, eventSourceText.length, lastReachedSoundBoundary)
        for (const cue of openingCues) cueArrivalBoundary.set(cue, lastReachedSoundBoundary)
        eventCues = [...openingCues]
        await Promise.all([...new Set(openingCues.flatMap(cue => cue.action === 'play' && cue.assetId ? [cue.assetId] : []))].map(id => prepareEventAsset(id, true)))
      }).catch(() => { openingPlanState = 'failed'; appendSpeakerDebugLog('Opening sound plan processing failed.') })
      if (earlyAmbiencePlan) void earlyAmbiencePlan.then(async response => {
        if (soundWorkClosed || playback.controller.signal.aborted) return
        if (response.error || !response.result) { appendSpeakerDebugLog(`Early ambience plan failed after ${response.completedAt - soundPlanStarted}ms.`); return }
        const result = response.result
        const cues = (result.cues ?? []).filter(cue => cue.kind === 'ambience' && cue.action === 'play')
        for (const id of result.automaticCueIds ?? []) automaticSoundIds.add(id)
        for (const cue of cues) cueArrivalBoundary.set(cue, lastReachedSoundBoundary)
        openingCues = mergeOpeningSoundCues(openingCues, cues, eventSpans, eventSourceText.length, lastReachedSoundBoundary)
        eventCues = fullCues === null ? openingCues : mergeOpeningSoundCues(openingCues, fullCues, eventSpans, eventSourceText.length, lastReachedSoundBoundary)
        mergedPlan = fullCues === null ? null : eventCues
        const timing = result.soundTimings
        appendSpeakerDebugLog(`Early ambience plan: round-trip=${response.completedAt - soundPlanStarted}ms, generation=${timing?.generationMs ?? '?'}ms, cues=${cues.length}, cache cues=${result.automaticCueIds?.length ?? 0}.`)
        for (const cue of cues) appendSpeakerDebugLog(`Early ambience proposal: sound=${JSON.stringify(soundAssetNames.get(cue.assetId ?? '') ?? cue.assetId ?? '<none>')}, anchor-offset=${cue.offset}, merge=${eventCues.includes(cue) ? 'retained' : 'duplicate'}.`)
        await Promise.all([...new Set(cues.flatMap(cue => cue.assetId ? [cue.assetId] : []))].map(id => prepareEventAsset(id, true)))
      }).catch(() => appendSpeakerDebugLog('Early ambience plan processing failed.'))
      void earlySoundPlan!.then(async response => {
          if (response.error || !response.result) throw response.error ?? new Error('Sound planning failed.')
          const result = response.result
          if (soundWorkClosed || playback.controller.signal.aborted) return
          appendSpeakerDebugLog(`Sound timing: planner round-trip=${response.completedAt - soundPlanStarted}ms, deadline=${soundRequestTimeoutMs('chat_voice_sound_scene_plan')}ms${result.soundTimings ? `, library=${result.soundTimings.libraryMs}ms (directory=${result.soundTimings.directoryMs ?? '?'}ms, records=${result.soundTimings.recordsMs ?? '?'}ms, entries=${result.soundTimings.entries ?? '?'}), generation=${result.soundTimings.generationMs}ms, decision=${result.soundTimings.decisionMs}ms, candidates=${result.soundTimings.candidateCount ?? '?'} of ${result.soundTimings.libraryCount ?? '?'}` : ''}.`)
          if (preferences.suggestMissingSounds && suggestionPlayback === playback && ctx.getActiveChat().chatId === playbackChat.id) {
            const suggestions = (result.missing ?? []).filter(item => item.kind === 'event' ? preferences.eventSounds : preferences.ambienceSounds)
            missingSoundSuggestions.replaceChildren()
            if (!suggestions.length) missingSoundSuggestions.textContent = 'No missing sounds suggested for this scene.'
            for (const suggestion of suggestions) {
              const button = document.createElement('button'); button.type = 'button'; button.className = 'chat-voice-add-button'; button.textContent = `${suggestion.kind}: ${suggestion.query}`
              button.title = 'Put these terms in the search box; search only when you choose to.'
              button.addEventListener('click', () => { freesoundQuery.value = suggestion.query; freesoundQuery.focus() })
              missingSoundSuggestions.append(button)
            }
          }
          fullCues = (result.cues ?? []).filter(cue => (cue.kind === 'event' ? preferences.eventSounds : preferences.ambienceSounds))
          if (localOpeningCue) { openingCues = openingCues.filter(cue => cue !== localOpeningCue); localOpeningCue = null }
          for (const cue of fullCues) cueArrivalBoundary.set(cue, lastReachedSoundBoundary)
          eventCues = mergeOpeningSoundCues(openingCues, fullCues, eventSpans, eventSourceText.length, lastReachedSoundBoundary)
          for (const cue of fullCues) appendSpeakerDebugLog(`Sound planner proposal: kind=${cue.kind}, action=${cue.action}, sound=${JSON.stringify(soundAssetNames.get(cue.assetId ?? '') ?? cue.assetId ?? '<none>')}, anchor-offset=${cue.offset}, merge=${eventCues.includes(cue) ? 'retained' : 'duplicate of opening cue'}.`)
          mergedPlan = eventSpans.length ? eventCues : null
          planReceivedAfterBoundary = lastReachedSoundBoundary
          eventPlanState = 'completed'
          if (preferences.autoSoundLookup) {
            const eligible = (result.missing ?? []).filter(item => item.kind === 'event' ? preferences.eventSounds : preferences.ambienceSounds)
            const missing = eligible.slice(0, 2)
            logAutomaticSound(`validated suggestions=${result.missing?.length ?? 0}, enabled-category suggestions=${eligible.length}, lookups scheduled=${missing.length} (limit=2).`)
            void Promise.all(missing.map(async (suggestion, index) => {
              const label = `lookup ${index + 1} (${suggestion.kind})`
              let stage = 'cache'
              try {
                const cached = await automaticCache
                const assets = [...(soundLibrarySnapshot ?? []), ...cached]
                if (missingSoundAlreadyCovered(suggestion, eventCues, assets, eventSourceText)) { logAutomaticSound(`${label}: matching cue already covers this sound; lookup skipped.`); return }
                let favorite = cached.find(item => item.kind === suggestion.kind && item.description === `query:${suggestion.query.toLocaleLowerCase()}` && !hasUnrequestedSoundSource(suggestion.query, item.name))
                logAutomaticSound(`${label}: cache ${favorite ? 'hit' : 'miss'}.`)
                if (!favorite) {
                  stage = 'search'
                  logAutomaticSound(`${label}: Freesound search started.`)
                  const search = await soundLibraryRequest('chat_voice_freesound_search', { query: suggestion.query })
                  const results = search.results ?? []
                  const licensed = results.filter(item => isFreesoundImportLicense(item.license))
                  const previewable = licensed.filter(item => !!safeFreesoundPreviewUrl(item.previewUrl, item.id))
                  const durationEligible = previewable.filter(item => item.duration > 0 && item.duration <= (suggestion.kind === 'event' ? 30 : 180))
                  const ranked = rankAutomaticFreesoundResults(suggestion.query, suggestion.kind, results)
                  logAutomaticSound(`${label}: results=${results.length}, supported-license=${licensed.length}, safe-preview=${previewable.length}, duration-eligible=${durationEligible.length}, metadata-matches=${ranked.length}.`)
                  const candidate = ranked[0]
                  if (!candidate?.previewUrl) { logAutomaticSound(`${label}: no suitable result; skipped.`); return }
                  stage = 'download'
                  logAutomaticSound(`${label}: downloading preview.`)
                  const bytes = await downloadFreesoundPreview(candidate.previewUrl)
                  logAutomaticSound(`${label}: preview downloaded (${bytes.length} bytes).`)
                  stage = 'cache write'
                  favorite = await uploadFavoriteSound({ name: candidate.name.slice(0, 120), description: `query:${suggestion.query.toLocaleLowerCase()}`, tags: (candidate.tags ?? []).slice(0, 20).filter(tag => tag.length <= 40), kind: suggestion.kind, mime: 'audio/mpeg', provenance: { provider: 'freesound', soundId: candidate.id, creator: candidate.username, title: candidate.name, license: candidate.license, sourceUrl: candidate.url } }, bytes, true)
                  logAutomaticSound(`${label}: ${favorite ? 'saved to cache' : 'cache write returned no record'}.`)
                }
                if (!favorite || soundWorkClosed || playback.controller.signal.aborted || !fullCues) { logAutomaticSound(`${label}: not added to playback (playback finished, stopped, or no cache record).`); return }
                if (missingSoundAlreadyCovered(suggestion, eventCues, [...(soundLibrarySnapshot ?? []), ...cached], eventSourceText)) { logAutomaticSound(`${label}: matching cue arrived during lookup; duplicate skipped.`); return }
                automaticSoundIds.add(favorite.id)
                stage = 'asset preparation'
                await prepareEventAsset(favorite.id, true)
                if (soundWorkClosed || playback.controller.signal.aborted || !eventAssets.has(favorite.id) || !fullCues) { logAutomaticSound(`${label}: asset not ready or playback ended; skipped.`); return }
                if (missingSoundAlreadyCovered(suggestion, eventCues, [...(soundLibrarySnapshot ?? []), ...cached], eventSourceText)) { logAutomaticSound(`${label}: matching cue arrived during preparation; duplicate skipped.`); return }
                const offset = eventSourceText.indexOf(suggestion.anchor)
                if (offset < 0) { logAutomaticSound(`${label}: anchor unavailable; skipped.`); return }
                const cue: SoundSceneCue = { kind: suggestion.kind, action: 'play', assetId: favorite.id, anchor: suggestion.anchor, offset, position: suggestion.kind === 'event' ? 'after' : 'before' }
                cueArrivalBoundary.set(cue, lastReachedSoundBoundary)
                fullCues.push(cue)
                eventCues = mergeOpeningSoundCues(openingCues, fullCues, eventSpans, eventSourceText.length, lastReachedSoundBoundary)
                mergedPlan = eventSpans.length ? eventCues : null
                logAutomaticSound(`${label}: cue ${eventCues.includes(cue) ? 'retained' : 'deduplicated'} at playback boundary ${lastReachedSoundBoundary}; final cue outcome appears below.`)
              } catch (error) { logAutomaticSound(`${label}: ${stage} failed (${automaticSoundErrorCategory(error)}); playback continues.`) }
            }))
          }
          await Promise.all([...new Set(fullCues.flatMap(cue => cue.action === 'play' && cue.assetId ? [cue.assetId] : []))].map(id => prepareEventAsset(id, true)))
        }).catch(error => {
          eventPlanState = 'failed'
          const details = error instanceof Error ? error.message : 'Unknown sound planner failure.'
          appendSpeakerDebugLog(`Sound planner failed: ${details} elapsed=${Date.now() - soundPlanStarted}ms; stages=${JSON.stringify(soundPlanProgress)}.`)
          if (suggestionPlayback === playback && preferences.suggestMissingSounds) missingSoundSuggestions.textContent = 'Could not generate missing-sound suggestions.'
        })
    }

    try {
      if (playback.controller.signal.aborted) throw new DOMException('Playback stopped.', 'AbortError')
      const playbackSpeakers = addUnconfiguredDialogueSpeakers(
        message.content,
        speakersForMessageRole(
          playbackChat.characters,
          message.is_user,
          message.is_user ? message.name : 'User',
        ),
        preferences.skippedTrackerTags,
        preferences.customSpeechMarkings,
      )
      const defaultSpeakerId = message.is_user
        ? USER_SPEAKER_ID
        : null
      const aliases = speakerAliasIdLookup(playbackChat.characters)
      const localSegments = markUnresolvedSpeechSegments(parseRosterVoiceSegments(
        message.content,
        defaultSpeakerId,
        playbackSpeakers,
        preferences.skippedTrackerTags,
        null,
        true,
        preferences.customSpeechMarkings,
      ), preferences.speakerAssignmentDebug)
      let review: SpeakerParseReview = { segments: localSegments, usedLlm: null, failed: false }
      if (preferences.speakerParsingMode !== 'off' || preferences.ttsTagStyle !== 'off') {
        setStatus(
          preferences.speakerParsingMode !== 'off'
            ? 'Classifying dialogue speakers with Jev…'
            : 'Adding TTS vocal tags…',
        )
      }
      try {
        review = await requestSpeakerReviewedSegments(
          playbackChat.id,
          messageId,
          preferences,
        )
      } catch (error) {
        if (playback.controller.signal.aborted) throw new DOMException('Playback stopped.', 'AbortError')
        if (error instanceof Error && error.message.includes('changed during speaker review')) throw error
        console.warn('[Chat Voice] Backend speaker parsing failed; using the message-local parser.', error)
        review = { segments: localSegments, usedLlm: null, failed: true }
        setStatus('Historical speaker lookup unavailable; using the message-local parser.')
      }
      const reviewedSegments = applyExplicitSpeakerTags(message.content, preferences.skippedTrackerTags, preferences.explicitSpeakerTags, review.segments, playbackSpeakers, preferences.customSpeechMarkings)
      config.characterVoices[LUMIA_OOC_SPEAKER_ID] = config.lumiaOocVoice
      updateSpeakerDebugLog(
        messageId,
        message.is_user,
        defaultSpeakerId,
        playbackSpeakers,
        playbackChat.characters,
        localSegments,
        reviewedSegments,
        aliases,
        config,
        preferences.speakerParsingMode,
        review,
      )
      automaticDiagnosticsReady = true
      for (const line of automaticDiagnostics) appendSpeakerDebugLog(line)
      automaticDiagnostics.length = 0
      for (const line of autoCastDiagnostics) appendSpeakerDebugLog(`Automatic casting: ${line}`)
      const effectiveSkipNarration = preferences.skipNarration || Boolean(limelightOptions?.skipNarrator)
      const segments = filterNarrationSegments(reviewedSegments, effectiveSkipNarration)
      if (effectiveSkipNarration) appendSpeakerDebugLog(`Narration audio skipped: ${reviewedSegments.length - segments.length} segment(s).`)
      if (!segments.length && effectiveSkipNarration) {
        setStatus('No dialogue to play; narration audio is disabled.', 'saved')
        return
      }
      const matchingSegments = segments.map(segment => ({
        ...segment,
        speakerId: segment.speakerId ? aliases.get(segment.speakerId) ?? segment.speakerId : null,
      }))
      const uncastGroups = collectUncastVoiceGroups(matchingSegments)
      const reservedVoices = [
        ...Object.values(config.characterVoices), config.narratorVoice, config.userVoice, connectionProfileVoice,
      ]
      const poolVoices = poolVoicesForAutoCast()
      if (preferences.autoVoiceCasting && speakerAssignmentDebug) appendSpeakerDebugLog(`Voice pool: ${autoVoiceCastingPool === 'community' && communityIsAvailable() ? `community (${communityVoices.length} snapshot voices)` : 'favorites'}.`)
      const uncastVoices = availableUncastVoices(poolVoices, reservedVoices)
      // The parser roster plus each character's configured voice. Uncast
      // matching checks these before it invents a voice, so an off-screen cast
      // member is not given a second, random voice.
      const castSpeakers: CastSpeaker[] = [...new Map(playbackSpeakers
        .filter(speaker => speaker.id !== USER_SPEAKER_ID && speaker.id !== UNCAST_SPEAKER_ID && speaker.id !== UNRESOLVED_SPEAKER_ID)
        .flatMap(speaker => {
          const voiceId = config.characterVoices[speaker.id] ?? ''
          return voiceId ? [[speaker.id, { id: speaker.id, name: speaker.name, voiceId }] as const] : []
        })).values()]
      const uncastMatchPromise = preferences.autoVoiceCasting && uncastGroups.length
        ? requestUncastVoiceMatches(
            playbackChat.id, messageId, preparePlaybackContent(message.content, preferences.skippedTrackerTags, preferences.customSpeechMarkings), hashMessageContent(message.content),
            uncastGroups, uncastVoices, reservedVoices, preferences.ghostVoiceLifetime, preferences.speakerLookback, preferences.skippedTrackerTags, preferences.customSpeechMarkings,
            preferences.reductionComponents, castSpeakers,
          ).catch(error => {
            appendSpeakerDebugLog(`Uncast voice matching failed; using connection default: ${error instanceof Error ? error.message : String(error)}`)
            return [] as UncastVoiceAssignment[]
          })
        : Promise.resolve([] as UncastVoiceAssignment[])
      let explicitVoiceCount = 0
      let connectionVoiceFallbacks = 0
      const segmentPlanIndexes: number[][] = []
      const rawPlan = segments.map((segment) => {
        const speakerId = segment.speakerId
          ? aliases.get(segment.speakerId) ?? segment.speakerId
          : null
        const configuredVoice = playbackVoiceForSpeaker(
          speakerId,
          message.is_user,
          config.characterVoices,
          config.narratorVoice,
          config.userVoice,
        )
        const voice = configuredVoice || connectionProfileVoice
        if (configuredVoice) explicitVoiceCount += 1
        else if (connectionProfileVoice) connectionVoiceFallbacks += 1
        return {
          text: speakerId
            ? normalizeSpeechBoundaryDashes(segment.ttsText ?? segment.text)
            : segment.ttsText ?? segment.text,
          voice,
          speed: combinedSpeechSpeed(preferences.speed, preferences.globalSpeechSpeed, preferences.speechSpeedOffsets[speechSpeedKey(playbackChat.id, speakerId ?? '@narrator')] ?? 0),
          volume: combinedSpeechVolume(preferences.globalSpeechVolume, preferences.speechVolumes[speechSpeedKey(playbackChat.id, speakerId ?? '@narrator')] ?? (speakerId ? preferences.characterVolume : preferences.narratorVolume)),
          ...(speakerId ? { originalSpeech: segment.text } : {}),
          ...(segment.ttsTag ? { tagId: segment.ttsTag.id } : {}),
        }
      })
      const plan = mergeVoicePlan(rawPlan)
      let planIndex = 0
      for (const item of rawPlan) {
        const count = mergeVoicePlan([item]).length
        segmentPlanIndexes.push(Array.from({ length: count }, (_, offset) => planIndex + offset))
        planIndex += count
      }
      appendSpeakerDebugLog(
        `TTS voice resolution: explicit=${explicitVoiceCount}, `
          + `connectionDefaultFallback=${connectionVoiceFallbacks}`
          + `${connectionVoiceFallbacks > 0
            ? ` (explicit default voice ${JSON.stringify(connectionProfileVoice || '<connection default>')})`
            : ''}.`,
      )
      const tagIndexes = new Map<string, number[]>()
      plan.forEach((entry, index) => {
        if (!entry.tagId) return
        const indexes = tagIndexes.get(entry.tagId) ?? []
        indexes.push(index)
        tagIndexes.set(entry.tagId, indexes)
      })
      const tagSources = new Map<string, {
        text: string
        emotions: string[]
        styles: string[]
        sounds: string[]
        pauses: Array<'short' | 'long'>
        modulation: boolean
        modulationPoint?: string
        modulationCharIndex?: number
        narrativeBefore: string
        narrativeAfter: string
      }>()
      let synthesisPlanFrozen = false
      const dispatchedTagIndexes = new Set<number>()
      for (const segment of segments) {
        // Multi-paragraph speeches are split into separate TTS requests. Keep
        // the deterministic placement there so one speech-level placement
        // result is not duplicated across every paragraph.
        if (
          segment.ttsTag
          && (
            (preferences.ttsTagStyle === 'fish' || preferences.ttsTagStyle === 'fish3')
            || segment.ttsTag.sounds.length > 0
            || segment.ttsTag.pauses.length > 0
          )
          && !/\n\s*\n/u.test(segment.text.trim())
        ) {
          tagSources.set(segment.ttsTag.id, {
            text: segment.ttsTag.baseText ?? segment.ttsText ?? segment.text,
            emotions: segment.ttsTag.emotions,
            styles: segment.ttsTag.styles,
            sounds: segment.ttsTag.sounds,
            pauses: segment.ttsTag.pauses,
            modulation: segment.ttsTag.modulation === true,
            ...(segment.ttsTag.modulationPoint
              ? { modulationPoint: segment.ttsTag.modulationPoint }
              : {}),
            ...(segment.ttsTag.modulationCharIndex !== undefined
              ? { modulationCharIndex: segment.ttsTag.modulationCharIndex }
              : {}),
            narrativeBefore: segment.ttsTag.narrativeBefore ?? '',
            narrativeAfter: segment.ttsTag.narrativeAfter ?? '',
          })
        }
      }
      const applyTagPlacements = (
        placements: Array<{ id: string; text: string; emotionTag?: string; modulationTag?: string }>,
        origin: 'cache' | 'llm',
      ) => {
        for (const placement of placements) {
          const source = tagSources.get(placement.id)
          if (!source) continue
          tagPlacementCache.set(
            `${playbackChat.id}\u0000${messageId}\u0000${preferences.ttsTagStyle}\u0000${preferences.tagLlmConnectionId}`
              + `\u0000${preferences.tagLlmModel}\u0000${placement.id}`
              + `\u0000${JSON.stringify(source.emotions)}`
              + `\u0000${JSON.stringify(source.styles)}`
              + `\u0000${JSON.stringify(source.sounds)}`
              + `\u0000${JSON.stringify(source.pauses)}`
              + `\u0000${source.modulation ? '1' : '0'}`
              + `\u0000${source.modulationPoint ?? ''}`
              + `\u0000${source.modulationCharIndex ?? ''}`
              + `\u0000${source.text}`
              + `\u0000${source.narrativeBefore}\u0000${source.narrativeAfter}`,
            placement.text,
          )
          if (synthesisPlanFrozen) {
            const outcome = playback.controller.signal.aborted || soundWorkClosed
              ? 'playback-stopped'
              : applyLateTagPlacement(plan, placement.id, normalizeSpeechBoundaryDashes(placement.text), dispatchedTagIndexes)
            appendSpeakerDebugLog(
              `TTS tag placement [${placement.id}] arrived after synthesis-plan freeze; `
                + (outcome === 'applied'
                  ? `applied to undispatched synthesis [${plan.findIndex(entry => entry.tagId === placement.id) + 1}] and cached; vocal-cues=${JSON.stringify(vocalCueDiagnostics(placement.text))}.`
                  : `not applied (${outcome}); cached for the next playback.`),
            )
            continue
          }
          for (const index of tagIndexes.get(placement.id) ?? []) {
            plan[index] = { ...plan[index], text: normalizeSpeechBoundaryDashes(placement.text) }
          }
          for (const segment of segments) {
            if (segment.ttsTag?.id !== placement.id) continue
            segment.ttsText = placement.text
            segment.ttsTag = { ...segment.ttsTag, source: 'llm' }
          }
          appendSpeakerDebugLog(
            `TTS tag placement [${placement.id}] emotions=${JSON.stringify(source.emotions)}, `
              + `styles=${JSON.stringify(source.styles)}, `
              + `sounds=${JSON.stringify(source.sounds)}, `
              + `pauses=${JSON.stringify(source.pauses)}, `
              + `modulation=${source.modulation}`
              + `${source.modulationPoint ? ` at ${source.modulationPoint}` : ''}`
              + `${source.modulationCharIndex !== undefined
                ? ` char=${source.modulationCharIndex}`
                : ''}`
              + `${placement.emotionTag ? `, custom=${JSON.stringify(placement.emotionTag)}` : ''}`
              + `${placement.modulationTag
                ? `, modulationTag=${JSON.stringify(placement.modulationTag)}`
                : ''} `
              + `via ${origin}: `
              + JSON.stringify(placement.text.length > 180
                ? `${placement.text.slice(0, 177)}...`
                : placement.text),
          )
        }
      }
      if (
        preferences.ttsTagStyle !== 'off'
        && preferences.ttsTagPlacement === 'llm'
        && tagSources.size > 0
      ) {
        const placementStyle = preferences.ttsTagStyle as Exclude<PlaybackPreferences['ttsTagStyle'], 'off'>
        appendSpeakerDebugLog(
          `\nTTS tag placement: style=${placementStyle}, mode=llm, `
            + `speeches=${tagSources.size}, `
            + `connection=${JSON.stringify(preferences.tagLlmConnectionId || '<active>')}, `
            + `model=${JSON.stringify(preferences.tagLlmModel || '<connection default>')}`,
        )
        const keyFor = (id: string, source: {
          text: string
          emotions: string[]
          styles: string[]
          sounds: string[]
          pauses: Array<'short' | 'long'>
          modulation: boolean
          modulationPoint?: string
          modulationCharIndex?: number
          narrativeBefore: string
          narrativeAfter: string
        }) => (
          `${playbackChat.id}\u0000${messageId}\u0000${placementStyle}\u0000${preferences.tagLlmConnectionId}`
            + `\u0000${preferences.tagLlmModel}\u0000${id}`
            + `\u0000${JSON.stringify(source.emotions)}`
            + `\u0000${JSON.stringify(source.styles)}`
            + `\u0000${JSON.stringify(source.sounds)}`
            + `\u0000${JSON.stringify(source.pauses)}`
            + `\u0000${source.modulation ? '1' : '0'}`
            + `\u0000${source.modulationPoint ?? ''}`
            + `\u0000${source.modulationCharIndex ?? ''}`
            + `\u0000${source.text}`
            + `\u0000${source.narrativeBefore}\u0000${source.narrativeAfter}`
        )
        const cachedPlacements: Array<{ id: string; text: string }> = []
        for (const [id, source] of tagSources) {
          const cached = tagPlacementCache.get(keyFor(id, source))
          if (cached) cachedPlacements.push({ id, text: cached })
        }
        if (cachedPlacements.length > 0) {
          appendSpeakerDebugLog(
            `TTS tag placement cache hits: ${cachedPlacements.length}/${tagSources.size}.`,
          )
          applyTagPlacements(cachedPlacements, 'cache')
        }
        const items = [...tagSources.entries()]
          .filter(([id, source]) => !tagPlacementCache.has(keyFor(id, source)))
          .map(([id, source]) => ({
            id,
            text: source.text,
            emotions: source.emotions,
            styles: source.styles,
            sounds: source.sounds,
            pauses: source.pauses,
            modulation: source.modulation,
            ...(source.modulationPoint ? { modulationPoint: source.modulationPoint } : {}),
            ...(source.modulationCharIndex !== undefined
              ? { modulationCharIndex: source.modulationCharIndex }
              : {}),
            narrativeBefore: source.narrativeBefore,
            narrativeAfter: source.narrativeAfter,
          }))
        const chunks: Array<Array<{
          id: string
          text: string
          emotions: string[]
          styles: string[]
          sounds: string[]
          pauses: Array<'short' | 'long'>
          modulation: boolean
          modulationPoint?: string
          modulationCharIndex?: number
          narrativeBefore: string
          narrativeAfter: string
        }>> = []
        for (let index = 0; index < items.length; index += 4) {
          chunks.push(items.slice(index, index + 4))
        }
        if (chunks.length > 0) {
          appendSpeakerDebugLog(
            `TTS tag placement chunks: ${chunks.length} pending `
              + `(first chunk ${chunks[0].length} speeches, later chunks of up to 4).`,
          )
          let firstSettled = false
          const firstPlacementStarted = Date.now()
          appendSpeakerDebugLog(
            `TTS tag placement chunk 1/${chunks.length} started with ${chunks[0].length} speeches.`,
          )
          const firstPlacement = requestTagPlacements(
            preparePlaybackContent(message.content, preferences.skippedTrackerTags, preferences.customSpeechMarkings),
            placementStyle,
            preferences.tagLlmConnectionId,
            preferences.tagLlmModel,
            chunks[0],
          ).then((placements) => {
            firstSettled = true
            appendSpeakerDebugLog(
              `TTS tag placement chunk 1/${chunks.length} resolved with `
                + `${placements.length}/${chunks[0].length} placements in ${Date.now() - firstPlacementStarted}ms; sound planner=${eventPlanState}, opening=${openingPlanState}.`,
            )
            applyTagPlacements(placements, 'llm')
            return placements
          }).catch((error) => {
            firstSettled = true
            appendSpeakerDebugLog(
              `TTS tag placement chunk 1/${chunks.length} failed; `
                + `deterministic Jev placement remains: `
                + `${error instanceof Error ? error.message : String(error)}`,
            )
            console.warn('[Chat Voice] First vocal tag placement chunk failed.', error)
            return []
          })
          setStatus('Placing vocal tags…')
          await Promise.race([
            firstPlacement,
            new Promise<void>(resolve => setTimeout(resolve, 8_000)),
          ])
          if (!firstSettled) {
            appendSpeakerDebugLog(
              'TTS tag placement chunk 1 is still pending after 8s; '
                + 'starting playback with deterministic Jev placement for unresolved segments.',
            )
          }
          void runTagPlacementQueue(chunks.slice(1), firstPlacement, async (chunk, index) => {
              const chunkNumber = index + 2
              appendSpeakerDebugLog(
                `TTS tag placement chunk ${chunkNumber}/${chunks.length} started with ${chunk.length} speeches.`,
              )
              const chunkStarted = Date.now()
              try {
                const placements = await requestTagPlacements(
                  preparePlaybackContent(message.content, preferences.skippedTrackerTags, preferences.customSpeechMarkings),
                  placementStyle,
                  preferences.tagLlmConnectionId,
                  preferences.tagLlmModel,
                  chunk,
                )
                appendSpeakerDebugLog(
                  `TTS tag placement chunk ${chunkNumber}/${chunks.length} resolved with `
                    + `${placements.length}/${chunk.length} placements in ${Date.now() - chunkStarted}ms; sound planner=${eventPlanState}, opening=${openingPlanState}.`,
                )
                applyTagPlacements(placements, 'llm')
              } catch (error) {
                appendSpeakerDebugLog(
                  `TTS tag placement chunk ${chunkNumber}/${chunks.length} failed; `
                    + `deterministic Jev placement remains: `
                    + `${error instanceof Error ? error.message : String(error)}`,
                )
                console.warn('[Chat Voice] Vocal tag placement chunk failed.', error)
              }
          }, () => playback.controller.signal.aborted || soundWorkClosed)
        }
      }
      if (uncastGroups.length) setStatus('Matching uncast characters to favorite voices…')
      const uncastMatches = await uncastMatchPromise
      if (playback.controller.signal.aborted) throw new DOMException('Playback stopped.', 'AbortError')
      for (const match of uncastMatches) {
        const group = uncastGroups.find(item => item.id === match.groupId)
        if (!group) continue
        // A cast member keeps their configured voice, which is in the reserved
        // set; only new-voice assignments must avoid the reserved voices.
        if (!match.castSpeakerId && reservedVoices.includes(match.voiceId)) continue
        for (const segmentIndex of group.segmentIndexes) {
          for (const index of segmentPlanIndexes[segmentIndex] ?? []) {
            const speedId = match.castSpeakerId ?? (match.ghostId ? `ghost:${match.ghostId}` : group.speakerId)
            plan[index] = { ...plan[index], voice: match.voiceId, speed: combinedSpeechSpeed(preferences.speed, preferences.globalSpeechSpeed, preferences.speechSpeedOffsets[speechSpeedKey(playbackChat.id, speedId)] ?? 0), volume: combinedSpeechVolume(preferences.globalSpeechVolume, preferences.speechVolumes[speechSpeedKey(playbackChat.id, speedId)] ?? preferences.characterVolume) }
          }
        }
        appendSpeakerDebugLog(`Uncast voice ${group.id}: gender=${match.gender}, ghost=${match.ghostId ?? 'none'}, cast=${match.castSpeakerId ?? 'none'}, voice=${JSON.stringify(match.voiceId)}.`)
      }
      synthesisPlanFrozen = true
      const synthesisPacer = synthesisPacerFor(connectionId)
      const splitPlan = splitLargeVoicePlanSegments(plan)
      if (splitPlan.length !== plan.length) {
        appendSpeakerDebugLog(
          `Split ${plan.length} paragraph-level TTS job${plan.length === 1 ? '' : 's'} into `
            + `${splitPlan.length} latency-sized segments.`,
        )
        plan.splice(0, plan.length, ...splitPlan)
      }
      if (preferences.eventSounds) {
        const now = Date.now()
        const recentStarts = synthesisPacer.recentStarts.filter(start => start > now - SYNTHESIS_REQUEST_WINDOW_MS).length
        const learnedLimit = activePacerWindowLimit(synthesisPacer, now)
        const remainingBudget = learnedLimit === null ? Number.POSITIVE_INFINITY : Math.max(1, learnedLimit - recentStarts)
        const tightBudget = remainingBudget <= plan.length
        const narrationPlan = splitNarrationForSoundEvents(plan, { eventSounds: soundLibrarySnapshot ?? [], cues: eventCues, maxJobs: remainingBudget, tightBudget })
        if (narrationPlan.length !== plan.length) {
          appendSpeakerDebugLog(`Sound effects: added ${narrationPlan.length - plan.length} natural narration boundary/boundaries; event-aware=${soundLibrarySnapshot !== null}, planner-cues=${eventCues.length}, current-window-budget=${Number.isFinite(remainingBudget) ? remainingBudget : 'unbounded'}, tight-budget=${tightBudget}, jobs=${narrationPlan.length}.`)
          plan.splice(0, plan.length, ...narrationPlan)
        }
      }
      if (preferences.ttsTagStyle === 'fish3') {
        restoreFishScopedCues(plan, message.content, preferences.skippedTrackerTags, preferences.customSpeechMarkings)
      }
      if (plan.length === 0) throw new Error('This message has no playable narration or dialogue.')
      if (preferences.speakerAssignmentDebug) {
        appendSpeakerDebugLog('\nSynthesis plan')
        plan.forEach((segment, index) => appendSpeakerDebugLog(
          `  [${index + 1}] voice=${JSON.stringify(segment.voice || '<connection default>')} text=${JSON.stringify(segment.text.length > 120 ? `${segment.text.slice(0, 117)}...` : segment.text)}`,
        ))
      }

      const synthesisMessageKey = swipeSynthesisKey(playbackChat.id, messageId, message.swipe_id ?? 0)
      const previousSynthesis = backgroundSynthesisByMessage.get(synthesisMessageKey)
      if (previousSynthesis) {
        previousSynthesis.abort()
        backgroundSynthesisByMessage.delete(synthesisMessageKey)
        appendSpeakerDebugLog('Cancelled an older unfinished synthesis/save for this message swipe.')
      }
      const synthesisController = new AbortController()
      const rateLimitBudget: RateLimitBudget = {
        blockedUntil: 0,
        cumulativeWaitMs: 0,
        consecutiveResponses: 0,
        maximumWaitMs: preferences.rateLimitWaitSeconds * 1_000,
        recovering: false,
        recoveryTail: Promise.resolve(),
      }
      playback.synthesisController = synthesisController
      backgroundSynthesisControllers.add(synthesisController)
      backgroundSynthesisByMessage.set(synthesisMessageKey, synthesisController)
      type PreparedSegment =
        | { ok: true; segment: SynthesizedVoiceSegment }
        | { ok: false; error: unknown }
      const adaptiveLimitToken = Symbol('playback-concurrency')
      let adaptiveConcurrency = 1
      let shortConcurrencyCooldown = 0
      let longWindowStreak = 0
      let rateLimitedForRemainder = false
      // Requests that carry an explicit voice identify their own voice, so they
      // may overlap another voice on the connection. Only a clip that leans on
      // the connection's mutable "current voice" has to stay exclusive.
      const serializeVoices = planNeedsVoiceSerialization(plan)
      const playbackVoiceGate = serializeVoices
        ? connectionVoiceGates.get(connectionId) ?? (() => {
            const gate = new ConnectionVoiceGate()
            connectionVoiceGates.set(connectionId, gate)
            return gate
          })()
        : null
      appendSpeakerDebugLog(
        `Voice serialization: ${serializeVoices
          ? 'on (a clip uses the connection default voice)'
          : 'off (every clip carries an explicit voice)'}.`,
      )
      const prepare = async (index: number): Promise<PreparedSegment> => {
        const startedAt = Date.now()
        let dispatchedAt: number | null = null
        try {
          appendSpeakerDebugLog(
            `Synthesis request [${index + 1}] started with voice=${JSON.stringify(plan[index].voice || '<connection default>')}.`,
          )
          const segment = await runSynthesisTask(() => {
            dispatchedAt = Date.now()
            dispatchedTagIndexes.add(index)
            const text = plan[index].text
            const voice = plan[index].voice
            appendSpeakerDebugLog(
              `Synthesis dispatch [${index + 1}] voice=${JSON.stringify(voice || '<connection default>')}, `
                + `speed=${(plan[index].speed ?? preferences.speed).toFixed(2)}, textHash=${hashMessageContent(text)}, chars=${text.length}, `
                + `vocal-cues=${JSON.stringify(vocalCueDiagnostics(text))}.`,
            )
            return synthesizeVoiceSegment(
              connectionId,
              applyPronunciationRules(text, parsedPronunciations),
              voice,
              plan[index].speed ?? preferences.speed,
              synthesisController.signal,
              synthesisPacer,
              rateLimitBudget,
              playbackVoiceGate,
              (delayMs, cumulativeWaitMs) => {
                rateLimitedForRemainder = true
                adaptiveConcurrency = 1
                shortConcurrencyCooldown = 0
                longWindowStreak = 0
                adaptiveSynthesisLimits.set(adaptiveLimitToken, 1)
                drainSynthesisQueue()
                if (ctx.getActiveChat().chatId === playbackChat.id && (!activePlayback || activePlayback === playback)) {
                setStatus(
                  `Rate limited; resuming in ${Math.max(1, Math.ceil(delayMs / 1_000))}s… `
                  + `(${Math.ceil(cumulativeWaitMs / 1_000)}s of ${preferences.rateLimitWaitSeconds}s wait budget)`,
                )
              }
            },
              timing => appendSpeakerDebugLog(`Synthesis attempt [${index + 1}.${timing.attempt}]: recovery=${timing.recoveryMs}ms, voice-gate=${timing.voiceGateMs}ms, pacing=${timing.pacingMs}ms, response=${timing.responseMs}ms, body=${timing.bodyMs}ms, status=${timing.status}.`),
          )
        }, activePlayback === playback && !playback.playbackStopped)
          appendSpeakerDebugLog(
            `Synthesis request [${index + 1}] completed with voice=${JSON.stringify(plan[index].voice || '<connection default>')} `
              + `(${segment.data.byteLength} bytes, ${segment.mime}, fingerprint=${segment.fingerprint ?? '<none>'}).`,
          )
          appendSpeakerDebugLog(`Synthesis timing [${index + 1}]: total=${Date.now() - startedAt}ms, queue=${dispatchedAt === null ? 'not-dispatched' : `${dispatchedAt - startedAt}ms`}, after-dispatch=${dispatchedAt === null ? 'unknown' : `${Date.now() - dispatchedAt}ms`} (includes pacing, network, provider and retries).`)
          return { ok: true, segment }
        } catch (error) {
          appendSpeakerDebugLog(
            `Synthesis request [${index + 1}] failed for voice=${JSON.stringify(plan[index].voice || '<connection default>')}: ${error instanceof Error ? error.message : String(error)}`,
          )
          return { ok: false, error }
        }
      }

      const preparedResolvers: Array<(value: PreparedSegment) => void> = []
      const prepared = plan.map(() => new Promise<PreparedSegment>((resolve) => {
        preparedResolvers.push(resolve)
      }))
      const synthesizedIndexes = new Set<number>()
      let playbackCursor = 0
      const readySynthesisAhead = () => {
        let index = playbackCursor
        while (synthesizedIndexes.has(index)) index += 1
        return index - playbackCursor
      }
      let synthesisCursor = 0
      let localSynthesisTasks = 0
      const cancelUnscheduledSynthesis = () => {
        const error = new DOMException('Playback stopped.', 'AbortError')
        while (synthesisCursor < plan.length) {
          preparedResolvers[synthesisCursor++]({ ok: false, error })
        }
      }
      synthesisController.signal.addEventListener('abort', cancelUnscheduledSynthesis, { once: true })
      if (synthesisController.signal.aborted) cancelUnscheduledSynthesis()
      const initialAdaptiveState = adaptiveGenerationConcurrency(
        adaptiveConcurrency,
        preferences.concurrentGenerations,
        plan.slice(0, 6).map(segment => segment.text.length),
        shortConcurrencyCooldown,
        longWindowStreak,
        MAX_CONCURRENT_GENERATIONS,
        plan.slice(1, 6).filter((segment, index) => (
          segment.voice !== plan[index]?.voice
        )).length,
      )
      adaptiveConcurrency = bufferAwareGenerationConcurrency(
        adaptiveConcurrency,
        preferences.concurrentGenerations,
        readySynthesisAhead(),
        preferences.playbackBufferSegments,
        initialAdaptiveState.concurrency,
        rateLimitedForRemainder,
        MAX_CONCURRENT_GENERATIONS,
      )
      shortConcurrencyCooldown = initialAdaptiveState.shortCooldown
      longWindowStreak = initialAdaptiveState.longWindowStreak
      adaptiveSynthesisLimits.set(adaptiveLimitToken, adaptiveConcurrency)
      appendSpeakerDebugLog(
        `Initial synthesis concurrency=${adaptiveConcurrency}, readyAhead=${readySynthesisAhead()}, `
          + `bufferTarget=${preferences.playbackBufferSegments}, configuredMax=${preferences.concurrentGenerations}.`,
      )
      const scheduleSynthesis = () => {
        while (!synthesisController.signal.aborted && localSynthesisTasks < adaptiveConcurrency && synthesisCursor < plan.length) {
          const index = synthesisCursor++
          localSynthesisTasks += 1
          void prepare(index).then(result => {
            if (result.ok) synthesizedIndexes.add(index)
            preparedResolvers[index](result)
          }).finally(() => {
            localSynthesisTasks -= 1
            if (!synthesisController.signal.aborted && !rateLimitedForRemainder) {
              const nextState = adaptiveGenerationConcurrency(
                adaptiveConcurrency,
                preferences.concurrentGenerations,
                plan
                  .slice(index + 1, Math.min(plan.length, index + 7))
                  .map(segment => segment.text.length),
                shortConcurrencyCooldown,
                longWindowStreak,
                MAX_CONCURRENT_GENERATIONS,
                plan
                  .slice(index + 2, Math.min(plan.length, index + 7))
                  .filter((segment, offset) => segment.voice !== plan[index + 1 + offset]?.voice)
                  .length,
              )
              const previousConcurrency = adaptiveConcurrency
              adaptiveConcurrency = bufferAwareGenerationConcurrency(
                adaptiveConcurrency,
                preferences.concurrentGenerations,
                readySynthesisAhead(),
                preferences.playbackBufferSegments,
                nextState.concurrency,
                rateLimitedForRemainder,
                MAX_CONCURRENT_GENERATIONS,
              )
              if (adaptiveConcurrency !== previousConcurrency) {
                appendSpeakerDebugLog(
                  `Synthesis concurrency ${previousConcurrency}->${adaptiveConcurrency} after request ${index + 1}; `
                    + `readyAhead=${readySynthesisAhead()}, bufferTarget=${preferences.playbackBufferSegments}.`,
                )
              }
              shortConcurrencyCooldown = nextState.shortCooldown
              longWindowStreak = nextState.longWindowStreak
              adaptiveSynthesisLimits.set(adaptiveLimitToken, adaptiveConcurrency)
              drainSynthesisQueue()
            }
            scheduleSynthesis()
          })
        }
      }
      scheduleSynthesis()
      void Promise.all(prepared).finally(() => {
        synthesisController.signal.removeEventListener('abort', cancelUnscheduledSynthesis)
        adaptiveSynthesisLimits.delete(adaptiveLimitToken)
        drainSynthesisQueue()
      })
      const normalizationContext = new (window.AudioContext
        ?? (window as typeof window & { webkitAudioContext: typeof AudioContext }).webkitAudioContext)()
      const voiceLoudnessProfiles = new Map<string, number>()
      let normalizationChain: Promise<void> = Promise.resolve()
      const validated = prepared.map(async (pending, index): Promise<PreparedSegment> => {
        const result = await pending
        if (!result.ok) return result
        try {
          synthesisController.signal.throwIfAborted()
          let segment = result.segment
          let decodedBuffer = await normalizationContext.decodeAudioData(segment.data.slice(0))
          synthesisController.signal.throwIfAborted()
          const entry = plan[index]
          const guard = entry.originalSpeech !== undefined
            ? speechDurationGuard(entry.text, entry.originalSpeech, entry.speed ?? preferences.speed)
            : null
          if (guard && decodedBuffer.duration > guard.maxSeconds) {
            appendSpeakerDebugLog(`Audio duration guard [${index + 1}]: ${decodedBuffer.duration.toFixed(2)}s exceeds ${guard.maxSeconds.toFixed(2)}s for ${guard.spokenCharacters} spoken characters; retrying once without generated vocal directions.`)
            if (ctx.getActiveChat().chatId === playbackChat.id && activePlayback === playback && !playback.playbackStopped) {
              setStatus(`Retrying unusually long speech segment ${index + 1}…`)
            }
            segment = await runSynthesisTask(() => synthesizeVoiceSegment(
              connectionId, applyPronunciationRules(guard.retryText, parsedPronunciations), entry.voice, entry.speed ?? preferences.speed,
              synthesisController.signal, synthesisPacer, rateLimitBudget, playbackVoiceGate,
              (delayMs, cumulativeWaitMs) => {
                rateLimitedForRemainder = true
                adaptiveConcurrency = 1
                shortConcurrencyCooldown = 0
                longWindowStreak = 0
                if (adaptiveSynthesisLimits.has(adaptiveLimitToken)) adaptiveSynthesisLimits.set(adaptiveLimitToken, 1)
                drainSynthesisQueue()
                if (ctx.getActiveChat().chatId === playbackChat.id && (!activePlayback || activePlayback === playback)) {
                  setStatus(`Rate limited; resuming in ${Math.max(1, Math.ceil(delayMs / 1_000))}s… (${Math.ceil(cumulativeWaitMs / 1_000)}s of ${preferences.rateLimitWaitSeconds}s wait budget)`)
                }
              },
            ), activePlayback === playback && !playback.playbackStopped)
            decodedBuffer = await normalizationContext.decodeAudioData(segment.data.slice(0))
            appendSpeakerDebugLog(`Audio duration guard [${index + 1}]: retry ${decodedBuffer.duration.toFixed(2)}s, threshold ${guard.maxSeconds.toFixed(2)}s.`)
            if (decodedBuffer.duration > guard.maxSeconds) {
              throw new Error(`Speech segment ${index + 1} remained unusually long after retry (${decodedBuffer.duration.toFixed(1)}s; limit ${guard.maxSeconds.toFixed(1)}s). Please regenerate the audio.`)
            }
          }
          return { ok: true, segment: { ...segment, decodedBuffer } }
        } catch (error) {
          appendSpeakerDebugLog(`Audio validation [${index + 1}] failed: ${error instanceof Error ? error.message : String(error)}`)
          return { ok: false, error }
        }
      })
      const processed = validated.map((pending, index) => {
        const processing = normalizationChain.then(async (): Promise<PreparedSegment> => {
          const result = await pending
          if (!result.ok) return result
          if (synthesisController.signal.aborted) return { ok: false, error: new DOMException('Playback stopped.', 'AbortError') }
          const decodedBuffer = result.segment.decodedBuffer!
          const voiceKey = plan[index].voice.trim().toLowerCase() || '__connection-default__'
          const normalizationGain = Math.min(4, normalizedVoiceGain(decodedBuffer, voiceKey, voiceLoudnessProfiles)
            * (plan[index].volume ?? 1))
          return {
            ok: true,
            segment: { ...result.segment, decodedBuffer, normalizationGain },
          }
        })
        normalizationChain = processing.then(() => undefined, () => undefined)
        return processing
      })
      void Promise.all(processed)
        .finally(() => normalizationContext.close().catch(() => undefined))
        .catch(() => undefined)
      if (shouldPersistMessageAudio(
        message.is_user,
        preferences.saveGeneratedAudio,
        regeneratingSavedAudio,
      )) {
        playback.persistenceState = 'pending'
        void Promise.all(processed).then(async (results) => {
          const failed = results.find((result): result is { ok: false; error: unknown } => !result.ok)
          if (failed) throw failed.error
          const voiceCaptured = results.filter(
            (result): result is { ok: true; segment: SynthesizedVoiceSegment } => result.ok,
          ).map(result => ({
            data: result.segment.data.slice(0),
            mime: result.segment.mime,
            decodedBuffer: result.segment.decodedBuffer,
            normalizationGain: result.segment.normalizationGain,
          }))
          synthesisController.signal.throwIfAborted()
          const selected = await eventSelection
          synthesisController.signal.throwIfAborted()
          if (!selected) throw new DOMException('Playback ended before the sound plan was frozen.', 'AbortError')
          const voices = voiceCaptured.map((voice, index) => selected.voices.get(index) ?? voice)
          let captured = interleaveSoundEvents<SynthesizedVoiceSegment>(voices, selected.events)
          if (selected.continuous) {
            synthesisController.signal.throwIfAborted()
            if (!playback.playbackFinished || selected.origin === null) throw new DOMException('Continuous ambience recording was interrupted.', 'AbortError')
            const origin = selected.origin
            const tracks = selected.timeline.filter(track => track.endSeconds > track.startSeconds).map(track => ({ ...track, startSeconds: track.startSeconds - origin, endSeconds: track.endSeconds - origin }))
            const channels = renderPlaybackTimeline(tracks, selected.end - origin, audioContext.sampleRate)
            captured = [{ data: encodeConcatenatedWav([{ sampleRate: audioContext.sampleRate, channels }]), mime: 'audio/wav' }]
          }
          const saved = await persistCapturedAudio(
            playbackChat.id,
            messageId,
            message.swipe_id,
            captured,
            window.AudioContext
              ?? (window as typeof window & { webkitAudioContext: typeof AudioContext }).webkitAudioContext,
            synthesisController.signal,
            () => playback.audibleDone,
            (normalized) => {
              if (ctx.getActiveChat().chatId === playbackChat.id && (!activePlayback || activePlayback === playback)) {
                setStatus(normalized
                  ? 'Preparing normalized saved audio…'
                  : 'Server could not combine the source audio; retrying as WAV…')
              }
            },
            async () => {
              if (!Number.isInteger(message.swipe_id) || (message.swipe_id ?? -1) < 0) throw new Error('Cannot safely save audio: the target swipe ID is unavailable.')
              const latest = await requestPlaybackMessage(playbackChat.id, messageId)
              const originalSwipe = autoplaySwipeSnapshot(message)
              // Same-swipe refinements (e.g. a post-generation improvement pass
              // landing during synthesis) are acceptable: the saved audio is
              // the recording of the text as played. Only swipe navigation or
              // replacement cancels the save.
              const refreshedSwipe = refreshAutoplaySwipe(latest, originalSwipe)
              if (synthesisController.signal.aborted || latest.is_user || !refreshedSwipe) {
                appendSpeakerDebugLog(`Audio save cancelled: message ${messageId}, swipe ${message.swipe_id}, was removed, navigated, or replaced since playback began.`)
                throw new DOMException('Target swipe changed before audio save.', 'AbortError')
              }
              if (refreshedSwipe.contentHash !== originalSwipe.contentHash) {
                appendSpeakerDebugLog(`Audio save: message ${messageId}, swipe ${message.swipe_id}, message text was refined on the same swipe since playback began; saving the audio of the text as played.`)
              }
            },
          )
          const savedAudioId = saved.audio?.id
          if (savedAudioId) {
            try {
              await enforceSavedAudioRetention({
                chatId: playbackChat.id,
                messageId,
                audioId: savedAudioId,
                swipeId: saved.swipe_id ?? message.swipe_id ?? 0,
                savedAt: Date.now(),
                soundCredits: [...usedSoundCredits.values()],
              })
            } catch (error) {
              console.warn('[Chat Voice] Saved audio retention cleanup failed.', error)
              if (usedSoundCredits.size) {
                const credits = [...usedSoundCredits.values()].map(credit => `“${credit.title}” by ${credit.creator} · https://freesound.org/s/${credit.soundId}/ · ${credit.license} · Modified: volume adjusted and mixed with other audio.`).join('\n')
                console.error('[Chat Voice] Preserve these recording credits:', credits)
                throw new Error('Audio was saved, but recording credits could not be confirmed. See the browser console for the credits before sharing.')
              }
            }
          }
          playback.persistenceState = 'saved'
          console.info('[Chat Voice] Saved generated message audio.', {
            messageId,
            swipeId: saved.swipe_id,
            audioId: saved.audio?.id,
            mime: saved.audio?.mime_type,
            sizeBytes: saved.audio?.size_bytes,
            muxedWithFfmpeg: saved.muxed_with_ffmpeg,
          })
          if (ctx.getActiveChat().chatId === playbackChat.id && (!activePlayback || activePlayback === playback)) {
            if (playback.playbackStopped) setStatus('Playback stopped; audio saved.', 'saved')
            else if (playback.playbackFinished) setStatus('Playback complete and audio saved.', 'saved')
          }
        }).catch((error) => {
          playback.persistenceState = 'failed'
          playback.persistenceError = error instanceof Error ? error.message : 'Unknown save error.'
          if (
            (error as { name?: string })?.name !== 'AbortError'
            && ctx.getActiveChat().chatId === playbackChat.id
            && (!activePlayback || activePlayback === playback)
            && (playback.playbackStopped || playback.playbackFinished)
          ) {
            setStatus(`Audio could not be saved: ${playback.persistenceError}`, 'error')
          }
        }).finally(() => {
          backgroundSynthesisControllers.delete(synthesisController)
          if (backgroundSynthesisByMessage.get(synthesisMessageKey) === synthesisController) {
            backgroundSynthesisByMessage.delete(synthesisMessageKey)
          }
        })
      } else {
        playback.persistenceState = 'disabled'
        void Promise.all(processed)
          .catch(() => undefined)
          .finally(() => {
            backgroundSynthesisControllers.delete(synthesisController)
            if (backgroundSynthesisByMessage.get(synthesisMessageKey) === synthesisController) {
              backgroundSynthesisByMessage.delete(synthesisMessageKey)
            }
          })
      }

      const initialBufferSize = Math.min(preferences.playbackBufferSegments, plan.length)
      setStatus(
        `Buffering ${initialBufferSize} voice segment${initialBufferSize === 1 ? '' : 's'} before playback…`,
      )
      await Promise.all(processed.slice(0, initialBufferSize))
      if (earlySoundPlan && eventPlanState === 'pending' && preferences.soundStartupWaitSeconds > 0) {
        const waitStarted = Date.now()
        setStatus('Waiting briefly for opening sound cues…')
        const firstSuccessfulPlan = Promise.any([
          ...[earlySoundPlan, openingSoundPlan, earlyAmbiencePlan].filter((item): item is NonNullable<typeof earlySoundPlan> => item !== null)
            .map(pending => pending.then(response => { if (response.error || !response.result || !response.result.cues?.length) throw new Error('No opening sound cues available.'); return response })),
          localOpeningReady.then(ready => { if (!ready) throw new Error('No local opening ambience.'); return null }),
        ])
          .catch(() => null)
        await Promise.race([firstSuccessfulPlan, abortableDelay(preferences.soundStartupWaitSeconds * 1000, playback.controller.signal)])
        appendSpeakerDebugLog(`Sound timing: optional startup wait=${Date.now() - waitStarted}ms (limit=${preferences.soundStartupWaitSeconds * 1000}ms).`)
      }

      eventSpans = (preferences.eventSounds || preferences.ambienceSounds) ? alignSoundSourceSegments(eventSourceText, plan.map(soundAlignmentText)) : []
      eventSelectionStarted = true
      type ActiveAmbience = { key: string; id: string; gain: GainNode; partial: boolean; nextFrame: number; sampleRate: number; sources: Array<{ source: AudioBufferSourceNode; track: PlaybackTimelineTrack }> }
      const activeAmbience = new Map<string, ActiveAmbience>()
      appendPartialAmbience = (id, channels, startFrame, sampleRate) => {
        const current = [...activeAmbience.values()].find(item => item.id === id)
        if (!current || current.id !== id || !current.partial || current.nextFrame !== startFrame || current.sampleRate !== sampleRate || playback.controller.signal.aborted) return false
        const previous = current.sources[current.sources.length - 1].track
        const schedule = progressiveWavChunkSchedule(current.nextFrame, startFrame, channels[0].length, sampleRate, previous.endSeconds, audioContext.currentTime)
        if (!schedule) return false
        const buffer = audioContext.createBuffer(channels.length, channels[0].length, sampleRate)
        channels.forEach((channel, index) => buffer.copyToChannel(new Float32Array(channel), index))
        const source = audioContext.createBufferSource()
        source.buffer = buffer
        source.connect(current.gain)
        const track: PlaybackTimelineTrack = { channels: copyPlaybackChannels(channels), sampleRate, gain: previous.gain, startSeconds: schedule.start, endSeconds: schedule.end }
        source.start(schedule.start)
        current.sources.push({ source, track })
        current.nextFrame = schedule.nextFrame
        capturedTimeline.push(track)
        if (schedule.gap) appendSpeakerDebugLog(`Sound timing: progressive ambience underrun=${Math.round(schedule.gap * 1000)}ms.`)
        return true
      }
      finishPartialAmbience = (id, asset) => {
        const current = [...activeAmbience.values()].find(item => item.id === id)
        const buffer = asset.decodedBuffer
        if (!current || current.id !== id || !current.partial || !buffer || playback.controller.signal.aborted) return
        const prefix = current.sources[current.sources.length - 1].track
        const consumed = current.nextFrame / current.sampleRate
        const start = Math.max(audioContext.currentTime, prefix.endSeconds)
        const offset = current.nextFrame >= buffer.length ? 0 : consumed
        if (offset >= buffer.duration) return
        const source = audioContext.createBufferSource()
        source.buffer = buffer
        source.loop = true
        source.connect(current.gain)
        const gap = Math.max(0, start - prefix.endSeconds)
        const track: PlaybackTimelineTrack = { channels: copyPlaybackChannels(Array.from({ length: buffer.numberOfChannels }, (_, channel) => buffer.getChannelData(channel))), sampleRate: buffer.sampleRate, gain: prefix.gain, startSeconds: start, endSeconds: start, sourceOffsetSeconds: offset, loop: true }
        capturedTimeline.push(track)
        source.start(start, offset)
        current.sources.push({ source, track })
        current.partial = false
        appendSpeakerDebugLog(`Sound timing: progressive ambience handoff; gap=${Math.round(gap * 1000)}ms.`)
      }
      const capacitySkippedAmbience = new Set<string>()
      const stopAmbienceLayer = (id: string, fade = false) => {
        const current = activeAmbience.get(id)
        if (!current) return
        const { gain, sources, partial } = current
        const last = sources[sources.length - 1]
        const now = audioContext.currentTime
        if (partial && now >= last.track.endSeconds) {
          for (const item of sources) item.source.disconnect()
          gain.disconnect(); activeAmbience.delete(id)
          return
        }
        let fadeSeconds = fade && !playback.controller.signal.aborted ? 0.25 : 0
        if (partial) fadeSeconds = Math.min(fadeSeconds, Math.max(0, last.track.endSeconds - now))
        // Avoid a fade crossing an independently captured source boundary.
        if (sources.some(item => item.track.startSeconds > now && item.track.startSeconds < now + fadeSeconds)) fadeSeconds = 0
        if (sources.some(item => !item.track.loop && item.track.startSeconds <= now && item.track.endSeconds > now && item.track.endSeconds < now + fadeSeconds)) fadeSeconds = 0
        const end = now + fadeSeconds
        let finishFade: (() => void) | undefined
        let fadePromise: Promise<void> | undefined
        for (const item of sources) item.track.endSeconds = item.track.loop ? Math.max(item.track.startSeconds, end) : Math.min(item.track.endSeconds, Math.max(item.track.startSeconds, end))
        if (fadeSeconds) {
          const audible = sources.find(item => item.track.startSeconds <= now && item.track.endSeconds > now)
          if (audible) audible.track.fadeOutSeconds = fadeSeconds
          gain.gain.cancelScheduledValues(now)
          const first = sources[0].track
          gain.gain.setValueAtTime(first.gain * preferences.volume * ambienceFadeInLevel(first.startSeconds, now, first.fadeInSeconds ?? 0), now)
          gain.gain.linearRampToValueAtTime(0, end)
          fadePromise = new Promise<void>(resolve => { finishFade = resolve })
          pendingAmbienceFades.add(fadePromise)
          const ended = fadePromise
          last.source.onended = () => { last.source.disconnect(); gain.disconnect(); pendingAmbienceFades.delete(ended); finishFade?.() }
        }
        for (const item of sources) {
          if (fadeSeconds && item !== last) item.source.onended = () => item.source.disconnect()
          try { item.source.stop(end) } catch {
            item.source.disconnect()
            if (item === last && fadePromise) { pendingAmbienceFades.delete(fadePromise); finishFade?.(); gain.disconnect() }
          }
          if (!fadeSeconds) item.source.disconnect()
        }
        if (!fadeSeconds) gain.disconnect()
        activeAmbience.delete(id)
      }
      stopContinuousAmbience = (fade = false) => { for (const id of [...activeAmbience.keys()]) stopAmbienceLayer(id, fade) }
      const selectEventsAt = (boundary: number): SynthesizedVoiceSegment[] => {
        if (fullCues !== null && mergedPlan === null) mergedPlan = mergeOpeningSoundCues(openingCues, fullCues, eventSpans, eventSourceText.length, planReceivedAfterBoundary)
        if (mergedPlan !== null) eventCues = mergedPlan
        lastReachedSoundBoundary = boundary
        if (!eventCues.length) { stopContinuousAmbience(true); return [] }
        const chosen: SynthesizedVoiceSegment[] = []
        const effectiveCues = addExplicitAmbienceStops(eventSourceText, eventCues, soundAssetNames)
        const mapped = mapSoundCueBoundaries(effectiveCues, eventSpans, eventSourceText.length, eventSourceText)
        const instructions = ambienceInstructionsAtBoundary(mapped, boundary)
        const wanted = new Map(instructions.map(instruction => [instruction.assetId, instruction]))
        for (const [id, current] of activeAmbience) {
          if (wanted.get(id)?.key !== current.key) stopAmbienceLayer(id, true)
        }
        for (const instruction of instructions) {
          if (activeAmbience.has(instruction.assetId)) continue
          if (activeAmbience.size >= MAX_SCENE_AMBIENCE) {
            if (!capacitySkippedAmbience.has(instruction.key)) {
              capacitySkippedAmbience.add(instruction.key)
              appendSpeakerDebugLog(`Sound effects: deferred additional ambience; the ${MAX_SCENE_AMBIENCE}-sound scene limit is reached.`)
            }
            continue
          }
          const asset = eventAssets.get(instruction.assetId)
          if (ambienceStartIsRelevant(instruction.boundary, boundary) && asset?.decodedBuffer && soundAssetKinds.get(instruction.assetId) === 'ambience') {
            const buffer = asset.decodedBuffer
            const source = audioContext.createBufferSource()
            const gain = audioContext.createGain()
            const start = audioContext.currentTime
            const level = asset.normalizationGain ?? 1
            const partial = partialAmbience.has(instruction.assetId)
            source.buffer = buffer; source.loop = !partial
            gain.gain.setValueAtTime(0, start)
            gain.gain.linearRampToValueAtTime(level * preferences.volume, start + 0.25)
            source.connect(gain); gain.connect(audioContext.destination)
            const track: PlaybackTimelineTrack = { channels: copyPlaybackChannels(Array.from({ length: buffer.numberOfChannels }, (_, channel) => buffer.getChannelData(channel))), sampleRate: buffer.sampleRate, gain: level, startSeconds: start, endSeconds: partial ? start + buffer.duration : start, loop: !partial, fadeInSeconds: 0.25 }
            timelineOrigin ??= start
            capturedTimeline.push(track)
            timelineUsed = true
            source.start(start)
            activeAmbience.set(instruction.assetId, { key: instruction.key, id: instruction.assetId, gain, sources: [{ source, track }], nextFrame: buffer.length, sampleRate: buffer.sampleRate, partial })
            if (partial) for (const chunk of progressiveBacklog.take(instruction.assetId)) {
              if (!appendPartialAmbience(instruction.assetId, chunk.channels, chunk.startFrame, chunk.sampleRate)) break
            }
            mixedAmbienceKeys.add(instruction.key)
            if (boundary > instruction.boundary) appendSpeakerDebugLog(`Sound effects: late ambience ${JSON.stringify(soundAssetNames.get(instruction.assetId) ?? instruction.assetId)} started at boundary ${boundary}; cue was at boundary ${instruction.boundary}.`)
            const credit = soundCreditAssets.get(instruction.assetId)
            if (credit) usedSoundCredits.set(credit.soundId, credit)
          }
        }
        for (const { cue } of mapped.filter(item => item.boundary === boundary && item.cue.kind === 'event')) {
          const asset = cue.assetId ? eventAssets.get(cue.assetId) : undefined
          if (!asset || !cue.assetId || soundAssetKinds.get(cue.assetId) !== cue.kind) continue
          chosen.push(asset)
          selectedEventCues.add(cue)
          const credit = soundCreditAssets.get(cue.assetId)
          if (credit) usedSoundCredits.set(credit.soundId, credit)
        }
        return chosen
      }
      if (preferences.eventSounds || preferences.ambienceSounds) appendSpeakerDebugLog(`Sound effects at first playback: planner=${eventPlanState}, opening-planner=${openingPlanState}, cues=${eventCues.length}, assets ready=${eventAssets.size}, asset failures=${eventAssetFailures}; asset states=${JSON.stringify(Object.fromEntries(soundLoadStatus))}.`)

      let firstSoundStarted = false
      let previousAudioEndedAt: number | null = null
      const playbackStarted = (kind: string) => {
        const now = Date.now()
        if (!firstSoundStarted) { firstSoundStarted = true; appendSpeakerDebugLog(`Sound timing: first ${kind} audio scheduled ${now - playbackSetupFinishedAt}ms after playback setup.`) }
        if (previousAudioEndedAt !== null) appendSpeakerDebugLog(`Sound timing: gap before ${kind}=${Math.max(0, now - previousAudioEndedAt)}ms (callback-to-scheduling estimate).`)
      }
      const playMeasured = async (segment: SynthesizedVoiceSegment, kind: string, speaker?: string) => {
        const onRms = kind === 'voice' && speaker
          ? (rms: number) => emitCustomVoiceEvent(ctx.events, 'custom_voice:audio-frame', { speaker, rms })
          : undefined
        await playDecodedBuffer(playback, segment, preferences.volume, () => {
          playbackStarted(kind)
          const buffer = segment.decodedBuffer
          if (!buffer) return
          const start = audioContext.currentTime
          timelineOrigin ??= start
          capturedTimeline.push({ channels: copyPlaybackChannels(Array.from({ length: buffer.numberOfChannels }, (_, channel) => buffer.getChannelData(channel))), sampleRate: buffer.sampleRate, gain: segment.normalizationGain ?? 1, startSeconds: start, endSeconds: start + buffer.duration })
        }, onRms)
        previousAudioEndedAt = Date.now()
      }

      const resolvedNarratorVoice = config.narratorVoice || activeChat?.narratorVoice || defaultNarratorVoice || ''
      const resolveSpeakerMeta = (seg: { voice?: string; speakerId?: string | null }, segIdx?: number) => {
        const attributed = (segIdx !== undefined ? matchingSegments[segIdx]?.speakerId : null) ?? seg.speakerId ?? ''
        const cleaned = attributed.replace(/^(unconfigured|ghost|cast):/i, '').trim()
        const castList = (activeChat as { characters?: Array<{ id?: string; name?: string }> } | null)?.characters
        const castMatch = castList?.find(c => c.id === attributed)
        return {
          speakerId: attributed || seg.voice || 'narrator',
          speakerName: castMatch?.name || cleaned || seg.voice || 'narrator',
        }
      }
      emitCustomVoiceEvent(ctx.events, 'custom_voice:playback-plan', {
        messageId,
        segments: plan.map((seg, idx) => {
          const isNarrator = !seg.voice || (Boolean(resolvedNarratorVoice) && seg.voice === resolvedNarratorVoice)
          const meta = resolveSpeakerMeta(seg as { voice?: string; speakerId?: string | null }, idx)
          return {
            index: idx,
            speaker: seg.voice || 'narrator',
            speakerId: meta.speakerId,
            speakerName: meta.speakerName,
            text: seg.text,
            isNarrator,
            estimatedDurationMs: Math.max(400, Math.round(seg.text.length * 55)),
          }
        }),
      })

      for (let index = 0; index < plan.length; index += 1) {
        const isNarratorSeg = !plan[index].voice || (Boolean(resolvedNarratorVoice) && plan[index].voice === resolvedNarratorVoice)
        if (limelightOptions?.skipNarrator && isNarratorSeg) continue
        if (limelightOptions?.manualSegmentAdvance) {
          await limelightGate.waitFor(messageId, index, playback.controller.signal)
          if (playback.controller.signal.aborted) break
        }
        const events = selectEventsAt(index)
        if (events.length) selectedEvents.set(index, events)
        const current = await playBoundaryThenWaitForVoice(events, event => playMeasured(event, 'event'), processed[index])
        if (!current.ok) throw current.error
        playbackCursor = index + 1
        if (synthesisCursor < plan.length || localSynthesisTasks > 0) {
          const pressuredConcurrency = bufferAwareGenerationConcurrency(
            adaptiveConcurrency,
            preferences.concurrentGenerations,
            readySynthesisAhead(),
            preferences.playbackBufferSegments,
            adaptiveConcurrency,
            rateLimitedForRemainder,
            MAX_CONCURRENT_GENERATIONS,
          )
          if (pressuredConcurrency !== adaptiveConcurrency) {
            appendSpeakerDebugLog(
              `Synthesis concurrency ${adaptiveConcurrency}->${pressuredConcurrency} at playback ${index + 1}; `
                + `readyAhead=${readySynthesisAhead()}, bufferTarget=${preferences.playbackBufferSegments}.`,
            )
            adaptiveConcurrency = pressuredConcurrency
            adaptiveSynthesisLimits.set(adaptiveLimitToken, adaptiveConcurrency)
            drainSynthesisQueue()
            scheduleSynthesis()
          }
        }
        appendSpeakerDebugLog(
          `Playback [${index + 1}] using voice=${JSON.stringify(plan[index].voice || '<connection default>')}.`,
        )
        if (index === 0) appendSpeakerDebugLog(`Time from playback setup to first audio dispatch: ${Date.now() - playbackSetupFinishedAt}ms (includes speaker review, tag placement and buffering).`)
        setStatus(`Playing ${index + 1} of ${plan.length} voice segment${plan.length === 1 ? '' : 's'}…`)
        const speakerId = plan[index].voice || 'narrator'
        const meta = resolveSpeakerMeta(plan[index] as { voice?: string; speakerId?: string | null }, index)
        const durationMs = current.segment.decodedBuffer
          ? Math.round(current.segment.decodedBuffer.duration * 1000)
          : Math.max(400, Math.round(plan[index].text.length * 55))
        emitCustomVoiceEvent(ctx.events, 'custom_voice:segment-start', {
          messageId,
          index,
          speaker: speakerId,
          speakerId: meta.speakerId,
          speakerName: meta.speakerName,
          durationMs,
        })
        if (limelightOptions && current.segment.data && current.segment.data.byteLength > 0) {
          const cacheKey = `${requestedChatId}\u0000${messageId}\u0000${message.swipe_id ?? 0}`
          rememberLimelightClip(cacheKey, {
            index,
            speaker: speakerId,
            speakerId: meta.speakerId,
            speakerName: meta.speakerName,
            text: plan[index].text,
            durationMs,
            data: current.segment.data.slice(0),
            mime: current.segment.mime || 'audio/mpeg',
          })
        }
        await playMeasured(current.segment, 'voice', speakerId)
      }
      const lastEvents = selectEventsAt(plan.length)
      if (lastEvents.length) selectedEvents.set(plan.length, lastEvents)
      for (const event of lastEvents) await playMeasured(event, 'event')
      stopContinuousAmbience(true)
      if (pendingAmbienceFades.size) await new Promise<void>((resolve, reject) => {
        const signal = playback.controller.signal
        const abort = () => reject(new DOMException('Playback stopped.', 'AbortError'))
        signal.addEventListener('abort', abort, { once: true })
        if (signal.aborted) { signal.removeEventListener('abort', abort); abort(); return }
        void Promise.all([...pendingAmbienceFades]).then(() => { signal.removeEventListener('abort', abort); resolve() })
      })
      timelineEnd = audioContext.currentTime
      if (preferences.eventSounds || preferences.ambienceSounds) {
        const effectiveCues = addExplicitAmbienceStops(eventSourceText, eventCues, soundAssetNames)
        const mapped = mapSoundCueBoundaries(effectiveCues, eventSpans, eventSourceText.length, eventSourceText)
        const aligned = mapped.length
        appendSpeakerDebugLog(`Sound effects at playback end: planner=${eventPlanState}, cues=${effectiveCues.length}, inferred explicit stops=${effectiveCues.length - eventCues.length}, aligned cues=${aligned}, assets ready=${eventAssets.size}, asset failures=${eventAssetFailures}, selected event boundaries=${selectedEvents.size}, continuous ambience tracks=${mixedAmbienceKeys.size}, asset states=${JSON.stringify(Object.fromEntries(soundLoadStatus))}.`)
        effectiveCues.forEach((cue, index) => {
          const mappedIndex = mapped.findIndex(item => item.cue === cue)
          const boundary = mappedIndex < 0 ? null : mapped[mappedIndex].boundary
          const key = boundary === null ? '' : `${cue.offset}:${cue.position}:${cue.assetId ?? ''}`
          const state = boundary === null ? 'unaligned'
            : cue.kind === 'event' && selectedEventCues.has(cue) ? 'selected'
            : cue.kind === 'ambience' && cue.action === 'play' && mixedAmbienceKeys.has(key) ? 'mixed'
            : cue.action === 'stop' || cue.action === 'scene' ? (boundary <= lastReachedSoundBoundary ? `${cue.action} boundary reached` : 'boundary not reached')
            : cue.kind === 'event' && boundary <= (cueArrivalBoundary.get(cue) ?? planReceivedAfterBoundary) ? 'plan arrived after boundary'
            : boundary > lastReachedSoundBoundary ? 'boundary not reached'
            : cue.kind === 'ambience' && !ambienceInstructionsAtBoundary(mapped, lastReachedSoundBoundary).some(item => item.key === key) ? 'superseded by stop, scene change, or earlier play'
            : cue.kind === 'ambience' && eventAssets.has(cue.assetId ?? '') ? 'not mixed (capacity limit or no foreground clip)'
            : cue.kind === 'event' && eventAssets.has(cue.assetId ?? '') ? 'not selected at boundary (asset may have arrived late)'
            : `asset not ready (${soundLoadStatus.get(cue.assetId ?? '') ?? 'not requested'})`
          appendSpeakerDebugLog(`Sound cue [${index + 1}]: kind=${cue.kind}, action=${cue.action}, origin=${automaticSoundIds.has(cue.assetId ?? '') ? 'automatic cache' : 'library'}, sound=${JSON.stringify(soundAssetNames.get(cue.assetId ?? '') ?? cue.assetId ?? '<none>')}, anchor-offset=${cue.offset}, anchor-length=${cue.anchor.length}, position=${cue.position}, boundary=${boundary ?? 'unaligned'}, adjustment=${mappedIndex < 0 ? 'none' : mapped[mappedIndex].adjustment ?? 'none'}, outcome=${state}.`)
        })
      }
      adaptiveSynthesisLimits.delete(adaptiveLimitToken)
      drainSynthesisQueue()
      playback.playbackFinished = true
      playback.finishAudible()
      if (activePlayback === playback) {
        activePlayback = null
        updatePlaybackButtons()
        await playback.context.close().catch(() => undefined)
      }
      const persistenceState = playback.persistenceState as 'disabled' | 'not-started' | 'pending' | 'saved' | 'failed'
      if (persistenceState === 'saved') setStatus('Playback complete and audio saved.', 'saved')
      else if (persistenceState === 'failed') {
        setStatus(`Playback completed, but its audio could not be saved: ${playback.persistenceError}`, 'error')
      } else if (persistenceState === 'pending') setStatus('Playback complete; finishing saved audio…')
      else setStatus('Playback complete.', 'saved')
    } catch (error) {
      if ((error as { name?: string })?.name !== 'AbortError') {
        setStatus(error instanceof Error ? error.message : 'Custom voice playback failed.', 'error')
      }
    } finally {
      stopContinuousAmbience()
      soundWorkClosed = true
      progressiveBacklog.clear()
      soundLoadQueue.cancel()
      resolveEventSelection(eventSelectionStarted ? selectedAudio : null)
      playback.finishAudible()
      if (activePlayback === playback) {
        activePlayback = null
        await playback.context.close().catch(() => undefined)
        updatePlaybackButtons()
      }
      emitCustomVoiceEvent(ctx.events, 'custom_voice:playback-end', {
        messageId,
        reason: playback.controller.signal.aborted ? 'stopped' : 'completed',
      })
    }
    } finally {
      if (startupToken !== null) playbackStartup.finish(startupToken)
    }
  }

  function scanMessages() {
    if (!activeChat || scanning) return
    flushSave()
    scanning = true
    scanButton.disabled = true
    scanButton.textContent = 'Scanning…'
    setStatus('Reading the active character card cast…')
    ctx.sendToBackend({
      type: 'chat_voice_scan',
      chatId: activeChat.id,
      messageLimit: activeChat.messageLimit,
      tagLlmConnectionId,
    })
  }

  scanButton.addEventListener('click', scanMessages)

  function connectionOptions(selectedId = '') {
    const options = connections.map((connection) => ({
      value: connection.id,
      label: connection.name,
      sublabel: connection.provider,
    }))
    if (selectedId && !connections.some((connection) => connection.id === selectedId)) {
      options.unshift({ value: selectedId, label: 'Missing connection', sublabel: selectedId })
    }
    return options
  }

  function addManualNpc() {
    if (!activeChat) return
    const aliases = speakerAliases(addNpcInput.getValue().slice(0, 128))
    if (aliases.length === 0) {
      setStatus('Enter an NPC name first.', 'error')
      return
    }
    const existingAliases = new Set(activeChat.characters.flatMap((character) => (
      speakerAliases(character.name).map(alias => alias.toLowerCase())
    )))
    const duplicateAlias = aliases.find(alias => existingAliases.has(alias.toLowerCase()))
    if (duplicateAlias) {
      setStatus(`${duplicateAlias} is already in this chat's voice roster.`, 'error')
      return
    }
    const name = aliases.join(' / ')
    const id = npcSpeakerId(aliases[0])
    activeChat = {
      ...activeChat,
      characters: [...activeChat.characters, { id, name, messageCount: 0, voice: '' }],
    }
    addNpcInput.update({ value: '' })
    renderCharacters(activeChat.characters)
    markChanged(0)
  }

  function removeCharacter(characterId: string) {
    if (!activeChat) return
    activeChat = {
      ...activeChat,
      characters: activeChat.characters.filter((character) => character.id !== characterId),
    }
    renderCharacters(activeChat.characters)
    markChanged(0)
  }

  function renameCharacter(characterId: string, response: string): string | null {
    if (!activeChat) return null
    const character = activeChat.characters.find(item => item.id === characterId)
    if (!character) return null
    const aliases = speakerAliases(response.slice(0, 4096))
    if (aliases.length === 0) {
      setStatus('Enter an NPC name first.', 'error')
      return null
    }
    const existingAliases = new Set(activeChat.characters
      .filter(item => item.id !== characterId)
      .flatMap(item => speakerAliases(item.name).map(alias => alias.toLowerCase())))
    const duplicateAlias = aliases.find(alias => existingAliases.has(alias.toLowerCase()))
    if (duplicateAlias) {
      setStatus(`${duplicateAlias} is already in this chat's voice roster.`, 'error')
      return null
    }
    const name = aliases.join(' / ')
    activeChat = {
      ...activeChat,
      characters: activeChat.characters.map(item => (
        item.id === characterId ? { ...item, name } : item
      )),
    }
    markChanged(0)
    return name
  }

  const onAddNpc = () => addManualNpc()
  const onAddNpcKeyDown = (event: KeyboardEvent) => {
    if (event.key !== 'Enter') return
    event.preventDefault()
    addManualNpc()
  }
  addNpcButton.addEventListener('click', onAddNpc)
  addNpcInputSlot.addEventListener('keydown', onAddNpcKeyDown)

  function updateFavoritePickers(): void {
    for (const picker of favoritePickers) {
      picker.replaceChildren()
      const placeholder = document.createElement('option')
      placeholder.value = ''
      placeholder.textContent = favoriteVoices.length ? 'Choose a favorite voice…' : 'No favorite voices yet'
      picker.appendChild(placeholder)
      for (const [category, label] of [['female', 'Female'], ['male', 'Male'], ['unspecified', 'Unspecified']] as const) {
        const entries = favoriteVoices.filter(voice => (category === 'unspecified' ? voiceGender(voice) === 'unknown' : voiceGender(voice) === category))
        if (!entries.length) continue
        const group = document.createElement('optgroup')
        group.label = label
        for (const voice of entries) {
          const option = document.createElement('option')
          option.value = voice.id
          option.textContent = voice.name || voice.id
          group.appendChild(option)
        }
        picker.appendChild(group)
      }
      picker.disabled = !activeChat || favoriteVoices.length === 0
      let view = favoritePickerViews.get(picker)
      if (!view) {
        const details = document.createElement('details')
        details.className = 'chat-voice-favorite-picker'
        details.style.marginTop = picker.style.marginTop
        const summary = document.createElement('summary')
        summary.className = 'chat-voice-favorite-select'
        summary.setAttribute('aria-label', picker.getAttribute('aria-label') || 'Favorite voice')
        const options = document.createElement('div')
        options.className = 'chat-voice-favorite-options'
        details.append(summary, options)
        picker.insertAdjacentElement('afterend', details)
        picker.hidden = true
        picker.tabIndex = -1
        summary.addEventListener('click', event => { if (picker.disabled) event.preventDefault() })
        details.addEventListener('toggle', () => {
          if (details.open) {
            if (openFavoritePicker && openFavoritePicker !== details) openFavoritePicker.open = false
            openFavoritePicker = details
          } else if (openFavoritePicker === details) openFavoritePicker = null
        })
        view = { details, summary, options }
        favoritePickerViews.set(picker, view)
      }
      view.summary.textContent = placeholder.textContent
      view.summary.setAttribute('aria-disabled', String(picker.disabled))
      view.details.setAttribute('aria-disabled', String(picker.disabled))
      if (picker.disabled) view.details.open = false
      view.options.replaceChildren()
      for (const [category, label] of [['female', 'Female'], ['male', 'Male'], ['unspecified', 'Unspecified']] as const) {
        const entries = favoriteVoices.filter(voice => (category === 'unspecified' ? voiceGender(voice) === 'unknown' : voiceGender(voice) === category))
        if (!entries.length) continue
        const heading = document.createElement('div')
        heading.className = 'chat-voice-favorite-category'
        heading.textContent = label
        view.options.appendChild(heading)
        for (const voice of entries) {
          const row = document.createElement('div')
          row.className = 'chat-voice-favorite-option'
          const selectVoice = document.createElement('button')
          selectVoice.type = 'button'
          selectVoice.className = 'chat-voice-favorite-option-name'
          selectVoice.textContent = voice.name || voice.id
          const pickerView = view
          selectVoice.addEventListener('click', () => {
            if (picker.disabled) return
            picker.value = voice.id
            picker.dispatchEvent(new Event('change', { bubbles: true }))
            pickerView.details.open = false
            pickerView.summary.focus()
          })
          const preview = createCastPreviewButton(() => voice.name || voice.id, () => voice.id, () => picker.dataset.speakerSpeedId ?? '')
          row.append(preview, selectVoice)
          view.options.appendChild(row)
        }
      }
    }
    updateCharacterVoiceDisplays()
    updateRoleVoiceDisplays()
  }

  function updateCharacterVoiceDisplays(): void {
    for (const { input, display } of ghostVoiceEditors.values()) {
      const voiceId = input.getValue().trim()
      display.textContent = favoriteVoices.find(voice => voice.id === voiceId)?.name || voiceId || 'Connection default voice'
      display.title = voiceId ? `Voice ID: ${voiceId}. Click to edit.` : 'Click to enter a voice ID.'
    }
    for (const [id, display] of characterVoiceDisplays) {
      const voiceId = characterInputs.get(id)?.getValue().trim() ?? ''
      const favorite = favoriteVoices.find(voice => voice.id === voiceId)
      display.textContent = favorite?.name || voiceId || 'Connection default voice'
      display.title = voiceId ? `Voice ID: ${voiceId}. Click to edit.` : 'Click to enter a voice ID.'
    }
  }

  function stopVoicePreview(): void {
    previewController?.abort()
    previewController = null
    if (previewAudio) {
      previewAudio.pause()
      previewAudio.removeAttribute('src')
      previewAudio.load()
      previewAudio = null
    }
    if (voicePreviewContext) void voicePreviewContext.close().catch(() => undefined)
    voicePreviewContext = null
    if (previewUrl) URL.revokeObjectURL(previewUrl)
    previewUrl = null
  }

  async function previewVoice(voiceId: string, voiceLabel: string, speakerId?: string): Promise<void> {
    stopSoundPreview()
    const connectionId = connectionPicker.getValue() || lumiverseConnectionId
    if (!connectionId) {
      setStatus('Choose a TTS connection to preview a voice.', 'error')
      return
    }
    stopVoicePreview()
    const controller = new AbortController()
    previewController = controller
    setStatus(`Generating preview for ${voiceLabel}…`)
    const budget: RateLimitBudget = {
      blockedUntil: 0, cumulativeWaitMs: 0, consecutiveResponses: 0,
      maximumWaitMs: rateLimitWaitSeconds * 1_000, recovering: false, recoveryTail: Promise.resolve(),
    }
    // A preview always names its voice, so it only has to join a queue that a
    // serializing playback already opened for this connection.
    const gate = connectionVoiceGates.get(connectionId) ?? null
    try {
      const segment = await runSynthesisTask(() => synthesizeVoiceSegment(
        connectionId, 'Hello. This is a preview of my voice.', voiceId,
        combinedSpeechSpeed(previewBaseSpeed, globalSpeechSpeed, speakerId && activeChat ? speechSpeedOffsets[speechSpeedKey(activeChat.id, speakerId)] ?? 0 : 0),
        controller.signal, synthesisPacerFor(connectionId), budget, gate,
        delay => setStatus(`Preview rate limited; retrying in ${Math.ceil(delay / 1_000)}s…`),
      ), true)
      if (controller.signal.aborted || previewController !== controller) return
      previewUrl = URL.createObjectURL(new Blob([segment.data], { type: segment.mime }))
      const audio = new Audio(previewUrl)
      const contextClass = window.AudioContext ?? (window as typeof window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
      if (!contextClass) throw new Error('Web Audio is unavailable in this browser.')
      const context = new contextClass()
      voicePreviewContext = context
      const source = context.createMediaElementSource(audio)
      const gain = context.createGain()
      gain.gain.value = combinedSpeechVolume(globalSpeechVolume, speakerId && activeChat ? individualSpeechVolume(activeChat.id, speakerId) : 1)
      source.connect(gain); gain.connect(context.destination)
      previewAudio = audio
      audio.onended = () => {
        if (previewAudio === audio) {
          stopVoicePreview()
          setStatus('Voice preview finished.', 'saved')
        }
      }
      await context.resume()
      if (controller.signal.aborted || previewController !== controller) return
      await audio.play()
      if (previewController === controller) setStatus(`Playing preview for ${voiceLabel}.`)
    } catch (error) {
      if (controller.signal.aborted) return
      stopVoicePreview()
      setStatus(error instanceof Error ? `Voice preview failed: ${error.message}` : 'Voice preview failed.', 'error')
    }
  }

  function createCastPreviewButton(name: () => string, voice: () => string, speakerId?: () => string): HTMLButtonElement {
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'chat-voice-cast-preview'
    button.innerHTML = MICROPHONE_ICON
    button.title = `Preview voice for ${name()}`
    button.setAttribute('aria-label', button.title)
    button.addEventListener('click', () => {
      const id = voice().trim()
      const label = favoriteVoices.find(item => item.id === id)?.name || id || 'connection default voice'
      void previewVoice(id, label, speakerId?.())
    })
    return button
  }

  async function saveFavoriteVoices(next: FavoriteVoice[], adding?: FavoriteVoice): Promise<boolean> {
    if (favoritesSaving) return false
    favoritesSaving = true
    favoriteAdd.disabled = true
    try {
      let savedVoices = next
      await updateVoiceSettings(current => {
        if (adding) savedVoices = addFavoriteVoice(readFavoriteVoices(current.chatVoiceFavoriteVoices), adding)
        return { ...current, chatVoiceFavoriteVoices: savedVoices }
      })
      favoriteVoices = savedVoices
      favoriteError.hidden = true
      renderFavoriteVoices()
      updateFavoritePickers()
      setStatus('Favorite voices saved globally.', 'saved')
      return true
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Could not save favorite voices.'
      if (adding) { favoriteError.textContent = message; favoriteError.hidden = false }
      setStatus(message, 'error')
      return false
    } finally {
      favoritesSaving = false
      favoriteAdd.disabled = false
    }
  }

  function renderFavoriteVoices(): void {
    editingFavoriteVoiceId = null
    favoriteList.replaceChildren()
    if (!favoriteVoices.length) {
      const empty = document.createElement('div')
      empty.className = 'chat-voice-hint'
      empty.textContent = 'Add voice IDs to reuse them in any chat.'
      favoriteList.appendChild(empty)
      return
    }
    const visibleVoices = favoriteVoices.filter(voice => favoriteFilter.value === 'unspecified' || voiceGender(voice) === favoriteFilter.value)
    if (!visibleVoices.length) {
      const empty = document.createElement('div')
      empty.className = 'chat-voice-hint'
      empty.textContent = 'No favorite voices match this filter.'
      favoriteList.appendChild(empty)
      return
    }
    for (const voice of visibleVoices) {
      const row = document.createElement('div')
      row.className = 'chat-voice-favorite-row'
      const copy = document.createElement('span')
      copy.className = 'chat-voice-favorite-copy'
      copy.textContent = voice.name || voice.id
      copy.title = voice.id
      if (voice.description) {
        const description = document.createElement('small')
        description.textContent = voice.description
        copy.appendChild(description)
      }
      {
        // One glanceable line of the basics; the rest is edited in the panel.
        const basicsText = [
          voiceGender(voice) === 'male' ? 'Male' : voiceGender(voice) === 'female' ? 'Female' : '',
          voiceAge(voice) === 'young' ? 'Young' : voiceAge(voice) === 'middle aged' ? 'Middle Aged' : voiceAge(voice) === 'old' ? 'Old' : '',
          voice.languages?.length ? voice.languages.map(code => ({ en: 'English', es: 'Spanish', ar: 'Arabic', ru: 'Russian', ja: 'Japanese', pt: 'Portuguese', zh: 'Chinese', fr: 'French', it: 'Italian' } as Record<string, string>)[code.toLowerCase()] ?? code).join(' + ') : '',
          voice.author ? `by ${voice.author}` : '',
        ].filter(Boolean).join(' · ')
        if (basicsText) {
          const basics = document.createElement('small')
          basics.textContent = basicsText
          copy.appendChild(basics)
        }
      }
      const GENDER_TAGS = ['male', 'female']
      const AGE_TAGS = ['young', 'middle aged', 'old']
      const USE_CASE_TAGS: Array<[string, string]> = [['conversational', 'Conversational'], ['narration', 'Narration'], ['character voice', 'Character Voice'], ['social media', 'Social Media'], ['educational', 'Educational'], ['advertisement', 'Advertisement'], ['entertainment', 'Entertainment']]
      const QUALITY_TAGS: Array<[string, string]> = [['deep', 'Deep'], ['low', 'Low'], ['medium', 'Medium'], ['high', 'High'], ['soft', 'Soft'], ['bright', 'Bright']]
      const LANGUAGE_OPTIONS: Array<[string, string]> = [['en', '🇺🇸 English'], ['es', '🇪🇸 Spanish'], ['ar', '🇸🇦 Arabic'], ['ru', '🇷🇺 Russian'], ['ja', '🇯🇵 Japanese'], ['pt', '🇧🇷 Portuguese'], ['zh', '🇨🇳 Chinese'], ['fr', '🇫🇷 French'], ['it', '🇮🇹 Italian']]
      const KNOWN_TAGS = new Set([...GENDER_TAGS, ...AGE_TAGS, ...USE_CASE_TAGS.map(([tag]) => tag), ...QUALITY_TAGS.map(([tag]) => tag), ...communityFilterQualityExtended.map(([tag]) => tag)])
      const lowerTags = (item: FavoriteVoice) => new Set((item.tags ?? []).map(tag => tag.trim().toLowerCase()).filter(Boolean))
      const patchVoice = (update: (item: FavoriteVoice) => FavoriteVoice): Promise<boolean> =>
        saveFavoriteVoices(favoriteVoices.map(item => item.id === voice.id ? update(item) : item))
      const withTags = (item: FavoriteVoice, tags: string[]): FavoriteVoice => {
        const deduped = [...new Set(tags.map(tag => tag.trim().toLowerCase()).filter(Boolean))].slice(0, 32)
        return deduped.length ? { ...item, tags: deduped } : { ...item, tags: undefined }
      }
      const withoutTags = (item: FavoriteVoice, excluded: string[]): FavoriteVoice =>
        withTags(item, (item.tags ?? []).filter(tag => !excluded.includes(tag.trim().toLowerCase())))
      // The most basic metadata, always visible: Gender / Age / Language.
      const basics = document.createElement('div')
      basics.className = 'chat-voice-favorite-basics'
      const makeBasic = (label: string, aria: string): HTMLSelectElement => {
        const field = document.createElement('label')
        field.className = 'chat-voice-favorite-basic'
        const name = document.createElement('span')
        name.textContent = label
        const select = document.createElement('select')
        select.setAttribute('aria-label', aria)
        field.append(name, select)
        basics.appendChild(field)
        return select
      }
      const genderSelect = makeBasic('Gender', `Gender for ${voice.name || voice.id}`)
      const currentGender = voiceGender(voice)
      for (const { value, label, disabled } of favoriteGenderOptions(currentGender)) {
        const option = document.createElement('option')
        option.value = value
        option.textContent = label
        option.disabled = disabled === true
        genderSelect.appendChild(option)
      }
      genderSelect.value = currentGender === 'unknown' ? '' : currentGender
      genderSelect.addEventListener('change', () => {
        const next = genderSelect.value
        if (next !== 'male' && next !== 'female') return
        genderSelect.disabled = true
        void patchVoice(item => {
          const cleared = withoutTags(item, GENDER_TAGS)
          return { ...cleared, gender: next, category: next, tags: [...new Set([...(cleared.tags ?? []), next])] }
        }).then(saved => { if (!saved) genderSelect.disabled = false })
      })
      const ageSelect = makeBasic('Age', `Age for ${voice.name || voice.id}`)
      for (const [value, text] of [['unknown', 'Any age'], ['young', 'Young'], ['middle aged', 'Middle Aged'], ['old', 'Old']]) {
        const option = document.createElement('option')
        option.value = value
        option.textContent = text
        ageSelect.appendChild(option)
      }
      ageSelect.value = voiceAge(voice)
      ageSelect.addEventListener('change', () => {
        const next = ageSelect.value
        ageSelect.disabled = true
        void patchVoice(item => {
          const cleared = withoutTags(item, AGE_TAGS)
          return next === 'unknown' ? cleared : withTags(cleared, [...(cleared.tags ?? []), next])
        }).then(saved => { if (!saved) ageSelect.disabled = false })
      })
      const languageSelect = makeBasic('Language', `Language for ${voice.name || voice.id}`)
      for (const [value, text] of [['', 'Any language'], ...LANGUAGE_OPTIONS]) {
        const option = document.createElement('option')
        option.value = value
        option.textContent = text
        languageSelect.appendChild(option)
      }
      languageSelect.value = voice.languages?.length === 1 ? voice.languages[0].toLowerCase() : voice.languages?.length ? (voice.languages[0].toLowerCase() || '') : ''
      languageSelect.addEventListener('change', () => {
        const next = languageSelect.value
        languageSelect.disabled = true
        void patchVoice(item => ({ ...item, languages: next ? [next] : undefined }))
          .then(saved => { if (!saved) languageSelect.disabled = false })
      })
      // Fine-grained details behind the same ⋯ expander as Fish.
      const detailsToggle = document.createElement('button')
      detailsToggle.type = 'button'
      detailsToggle.className = 'chat-voice-expand-more'
      const detailsOpen = () => favoriteDetailsOpen.has(voice.id)
      detailsToggle.textContent = detailsOpen() ? 'Show less' : '⋯ Details'
      detailsToggle.setAttribute('aria-expanded', String(detailsOpen()))
      const details = document.createElement('div')
      details.className = 'chat-voice-favorite-details'
      details.hidden = !detailsOpen()
      detailsToggle.addEventListener('click', () => {
        if (detailsOpen()) favoriteDetailsOpen.delete(voice.id)
        else favoriteDetailsOpen.add(voice.id)
        details.hidden = !detailsOpen()
        detailsToggle.textContent = detailsOpen() ? 'Show less' : '⋯ Details'
        detailsToggle.setAttribute('aria-expanded', String(detailsOpen()))
      })
      const makeChipGroup = (title: string, entries: Array<[string, string]>, isOn: (tag: string) => boolean, toggle: (tag: string) => void, more?: Array<[string, string]>) => {
        const section = document.createElement('div')
        section.className = 'chat-voice-filter-group'
        const heading = document.createElement('div')
        heading.className = 'chat-voice-filter-title'
        heading.textContent = title
        const chips = document.createElement('div')
        chips.className = 'chat-voice-filter-chips'
        const addChip = ([tag, label]: [string, string], hidden: boolean) => {
          const chip = document.createElement('button')
          chip.type = 'button'
          chip.className = 'chat-voice-add-button chat-voice-filter-chip'
          chip.dataset.tag = tag
          chip.dataset.kind = title
          chip.hidden = hidden
          chip.setAttribute('aria-pressed', String(isOn(tag)))
          chip.textContent = `${isOn(tag) ? '✓' : '+'} ${label}`
          chip.addEventListener('click', () => toggle(tag))
          chips.appendChild(chip)
          return chip
        }
        for (const entry of entries) addChip(entry, false)
        if (more?.length) {
          for (const entry of more) addChip(entry, true)
          const expand = document.createElement('button')
          expand.type = 'button'
          expand.className = 'chat-voice-expand-more'
          expand.textContent = `+ ${more.length} more`
          let expanded = false
          expand.addEventListener('click', () => {
            expanded = !expanded
            for (const chip of chips.querySelectorAll<HTMLButtonElement>('.chat-voice-filter-chip')) {
              const tag = chip.dataset.tag ?? ''
              if (more.some(([entryTag]) => entryTag === tag)) chip.hidden = !expanded
            }
            expand.textContent = expanded ? 'Show less' : `+ ${more.length} more`
          })
          chips.appendChild(expand)
        }
        section.append(heading, chips)
        return section
      }
      const current = () => favoriteVoices.find(item => item.id === voice.id) ?? voice
      details.appendChild(makeChipGroup('Languages', LANGUAGE_OPTIONS, tag => (current().languages ?? []).some(code => code.toLowerCase() === tag), tag => {
        patchVoice(item => {
          const codes = (item.languages ?? []).map(code => code.toLowerCase())
          const next = codes.includes(tag) ? codes.filter(code => code !== tag) : [...codes, tag]
          return { ...item, languages: next.length ? next : undefined }
        })
      }))
      details.appendChild(makeChipGroup('Use Case', USE_CASE_TAGS, tag => lowerTags(current()).has(tag), tag => {
        patchVoice(item => {
          const set = lowerTags(item)
          if (set.has(tag)) set.delete(tag); else set.add(tag)
          return withTags(item, [...set])
        })
      }))
      details.appendChild(makeChipGroup('Voice Qualities', QUALITY_TAGS, tag => lowerTags(current()).has(tag), tag => {
        patchVoice(item => {
          const set = lowerTags(item)
          if (set.has(tag)) set.delete(tag); else set.add(tag)
          return withTags(item, [...set])
        })
      }, communityFilterQualityExtended))
      const authorGroup = document.createElement('div')
      authorGroup.className = 'chat-voice-filter-group'
      const authorTitle = document.createElement('div')
      authorTitle.className = 'chat-voice-filter-title'
      authorTitle.textContent = 'Author'
      const authorInput = document.createElement('input')
      authorInput.placeholder = 'Voice author (optional)'
      authorInput.maxLength = 128
      authorInput.value = voice.author ?? ''
      authorInput.setAttribute('aria-label', `Author for ${voice.name || voice.id}`)
      authorInput.addEventListener('change', () => {
        const value = authorInput.value.trim().slice(0, 128)
        patchVoice(item => ({ ...item, author: value || undefined }))
      })
      authorGroup.append(authorTitle, authorInput)
      details.appendChild(authorGroup)
      const tagsGroup = document.createElement('div')
      tagsGroup.className = 'chat-voice-filter-group'
      const tagsTitle = document.createElement('div')
      tagsTitle.className = 'chat-voice-filter-title'
      tagsTitle.textContent = 'Tags'
      const tagsInput = document.createElement('input')
      tagsInput.placeholder = 'Other tags (comma-separated)'
      tagsInput.maxLength = 512
      tagsInput.value = (voice.tags ?? []).filter(tag => !KNOWN_TAGS.has(tag.trim().toLowerCase())).join(', ')
      tagsInput.setAttribute('aria-label', `Other tags for ${voice.name || voice.id}`)
      const tagsHint = document.createElement('div')
      tagsHint.className = 'chat-voice-hint'
      tagsHint.textContent = 'Gender, age, use case, and voice quality chips also count as tags and are managed above.'
      tagsInput.addEventListener('change', () => {
        const custom = tagsInput.value.split(',').map(tag => tag.trim().slice(0, 64)).filter(Boolean)
        patchVoice(item => {
          const pressed = [...details.querySelectorAll<HTMLButtonElement>('.chat-voice-filter-chip[aria-pressed="true"]')]
            .filter(chip => chip.dataset.kind !== 'Languages')
            .map(chip => chip.dataset.tag ?? '')
          const gendered = [voiceGender(item), voiceAge(item)].filter(value => value !== 'unknown') as string[]
          return withTags(item, [...pressed, ...gendered, ...custom])
        })
      })
      tagsGroup.append(tagsTitle, tagsHint, tagsInput)
      details.appendChild(tagsGroup)
      if (voice.communityLink) {
        const linkLine = document.createElement('div')
        linkLine.className = 'chat-voice-hint'
        linkLine.textContent = `Imported from ${voice.communityLink}`
        details.appendChild(linkLine)
      }
      const preview = createCastPreviewButton(() => voice.name || voice.id, () => voice.id)
      const editForm = document.createElement('form')
      editForm.className = 'chat-voice-favorite-edit'
      editForm.hidden = true
      const editLabel = document.createElement('label')
      editLabel.className = 'chat-voice-hint'
      const nameInput = document.createElement('input')
      nameInput.type = 'text'
      nameInput.maxLength = 128
      nameInput.setAttribute('aria-label', 'Favorite voice name')
      const descriptionInput = document.createElement('textarea')
      descriptionInput.maxLength = 500
      descriptionInput.setAttribute('aria-label', 'Favorite voice description')
      const saveEdit = document.createElement('button')
      saveEdit.type = 'submit'
      saveEdit.className = 'chat-voice-preview-button'
      saveEdit.textContent = 'Save'
      const cancelEdit = document.createElement('button')
      cancelEdit.type = 'button'
      cancelEdit.className = 'chat-voice-preview-button'
      cancelEdit.textContent = 'Cancel'
      let editKind: 'name' | 'description' = 'name'
      const openEdit = (kind: 'name' | 'description') => {
        const current = favoriteVoices.find(item => item.id === voice.id)
        if (!current) return
        for (const other of favoriteList.querySelectorAll<HTMLFormElement>('.chat-voice-favorite-edit')) other.hidden = true
        editKind = kind
        editingFavoriteVoiceId = voice.id
        editLabel.textContent = kind === 'name' ? 'Voice name (leave blank to display the ID)' : 'Voice description'
        nameInput.value = current.name
        descriptionInput.value = current.description
        nameInput.hidden = kind !== 'name'
        descriptionInput.hidden = kind !== 'description'
        editForm.hidden = false
        const input = kind === 'name' ? nameInput : descriptionInput
        input.focus()
        input.select()
      }
      cancelEdit.addEventListener('click', () => {
        editForm.hidden = true
        if (editingFavoriteVoiceId === voice.id) editingFavoriteVoiceId = null
      })
      editForm.addEventListener('submit', event => {
        event.preventDefault()
        const value = (editKind === 'name' ? nameInput.value : descriptionInput.value).trim()
        saveEdit.disabled = true
        void saveFavoriteVoices(favoriteVoices.map(item => item.id === voice.id
          ? { ...item, [editKind]: value } : item)).then(saved => {
          if (saved && editingFavoriteVoiceId === voice.id) editingFavoriteVoiceId = null
          if (!saved) saveEdit.disabled = false
        })
      })
      editForm.append(editLabel, nameInput, descriptionInput, saveEdit, cancelEdit)
      const rename = document.createElement('button')
      rename.type = 'button'
      rename.className = 'chat-voice-rename-button'
      rename.innerHTML = RENAME_ICON
      rename.title = `Rename favorite ${voice.name || voice.id}`
      rename.setAttribute('aria-label', rename.title)
      rename.addEventListener('click', () => openEdit('name'))
      const describe = document.createElement('button')
      describe.type = 'button'
      describe.className = 'chat-voice-preview-button'
      describe.textContent = 'Description'
      describe.setAttribute('aria-label', `Edit description for ${voice.name || voice.id}`)
      describe.addEventListener('click', () => openEdit('description'))
      const remove = document.createElement('button')
      remove.type = 'button'
      remove.className = 'chat-voice-delete-button'
      remove.textContent = '×'
      remove.setAttribute('aria-label', `Remove favorite ${voice.name || voice.id}`)
      remove.addEventListener('click', () => { void saveFavoriteVoices(favoriteVoices.filter(item => item.id !== voice.id)) })
      row.append(copy, preview, detailsToggle, rename, describe, remove, basics, details, editForm)
      favoriteList.appendChild(row)
    }
  }

  favoriteAdd.addEventListener('click', () => {
    const id = favoriteId.value.trim().slice(0, 512)
    const selectedTags = [...favoriteMetaPanel.querySelectorAll<HTMLButtonElement>('.chat-voice-filter-chip[aria-pressed="true"]')]
      .map(chip => chip.dataset.tag ?? '')
      .filter(Boolean)
    const gender = favoriteGender.value === 'male' || favoriteGender.value === 'female' ? favoriteGender.value : undefined
    if (!gender) {
      favoriteError.textContent = 'Choose a gender (male or female) before adding a favorite voice.'
      favoriteError.hidden = false
      favoriteGender.focus()
      return
    }
    const voice: FavoriteVoice = {
      id,
      name: favoriteName.value.trim().slice(0, 128),
      category: gender,
      description: favoriteDescription.value.trim().slice(0, 500),
      ...(gender ? { gender } : {}),
      ...(selectedTags.length ? { tags: selectedTags.slice(0, 32) } : {}),
      ...(favoriteLanguages.value ? { languages: [favoriteLanguages.value] } : {}),
    }
    let next: FavoriteVoice[]
    try { next = addFavoriteVoice(favoriteVoices, voice) } catch (error) {
      const message = error instanceof Error ? error.message : 'Could not add favorite voice.'
      favoriteError.textContent = message
      favoriteError.hidden = false
      favoriteId.focus()
      return
    }
    favoriteError.hidden = true
    void saveFavoriteVoices(next, voice)
      .then(saved => {
        if (!saved) return
        favoriteName.value = ''; favoriteId.value = ''; favoriteDescription.value = ''
        favoriteLanguages.value = ''
        favoriteGender.value = ''
        for (const chip of favoriteMetaPanel.querySelectorAll<HTMLButtonElement>('.chat-voice-filter-chip')) {
          chip.setAttribute('aria-pressed', 'false')
          chip.textContent = chip.textContent.replace(/^✓ /, '+ ')
        }
      })
  })

  communityBestButton.addEventListener('click', () => void showCommunityBest())
  communityTabButton.addEventListener('click', () => { voicesTab = 'community'; updateVoicesTabs(); renderCommunityBrowse(); void showCommunityBest() })
  favoriteTabButton.addEventListener('click', () => { voicesTab = 'favorite'; updateVoicesTabs() })
  function readCommunityFilterText(value: string): string[] {
    return value.split(',').map(item => item.trim()).filter(Boolean).slice(0, 8)
  }
  communitySearchButton.addEventListener('click', () => {
    communityBest = false
    communitySearchTitle = communitySearch.value.trim().slice(0, 128)
    communitySearchTags = readCommunityFilterText(communityTags.value)
    for (const chip of communityFilterPanel.querySelectorAll<HTMLButtonElement>('.chat-voice-filter-chip[aria-pressed="true"]')) {
      const tag = chip.dataset.tag ?? ''
      if (tag && !communitySearchTags.some(existing => existing.toLowerCase() === tag.toLowerCase())) communitySearchTags.push(tag)
    }
    communitySearchLanguage = communityLanguage.value ? [communityLanguage.value] : []
    communitySortBy = communitySort.value === 'task_count' || communitySort.value === 'created_at' ? communitySort.value : 'score'
    void runCommunitySearch(1)
  })
  communitySearch.addEventListener('keydown', event => { if (event.key === 'Enter') { event.preventDefault(); communitySearchButton.click() } })
  communityPrev.addEventListener('click', () => void runCommunitySearch(Math.max(1, communityPage - 1)))
  communityNext.addEventListener('click', () => void runCommunitySearch(communityPage + 1))
  communityKeySave.addEventListener('click', () => {
    const key = communityKeyInput.value.trim().slice(0, 512)
    if (!key) { setStatus('Enter your Fish Audio API key first.', 'error'); return }
    communityKeySave.disabled = true
    updateVoiceSettings(current => ({ ...current, chatVoiceFishApiKey: key }))
      .then(() => {
        fishApiKey = key
        communityKeyInput.value = ''
        setStatus('Fish Audio API key saved globally.', 'saved')
        updateVoicesTabs()
        maybeAutoSeedSnapshot()
      })
      .catch(error => setStatus(error instanceof Error ? error.message : 'Could not save the Fish Audio API key.', 'error'))
      .finally(() => { communityKeySave.disabled = false })
  })
  fishKeySave.addEventListener('click', () => {
    const key = fishKeyInput.value.trim().slice(0, 512)
    if (!key) { setStatus('Enter your Fish Audio API key first.', 'error'); return }
    fishKeySave.disabled = true
    updateVoiceSettings(current => ({ ...current, chatVoiceFishApiKey: key }))
      .then(() => {
        fishApiKey = key
        fishKeyInput.value = ''
        setStatus('Fish Audio API key saved globally.', 'saved')
        updateVoicesTabs()
        maybeAutoSeedSnapshot()
      })
      .catch(error => setStatus(error instanceof Error ? error.message : 'Could not save the Fish Audio API key.', 'error'))
      .finally(() => { fishKeySave.disabled = !communityIsAvailable() })
  })
  fishKeyRemove.addEventListener('click', () => {
    fishKeyRemove.disabled = true
    updateVoiceSettings(current => ({ ...current, chatVoiceFishApiKey: '' }))
      .then(() => {
        fishApiKey = ''
        setStatus('Fish Audio API key removed.', 'saved')
        updateVoicesTabs()
      })
      .catch(error => setStatus(error instanceof Error ? error.message : 'Could not remove the Fish Audio API key.', 'error'))
      .finally(() => { fishKeyRemove.disabled = false })
  })
  autoVoicePoolSelect.addEventListener('change', () => {
    autoVoiceCastingPool = autoVoicePoolSelect.value === 'community' ? 'community' : 'favorite'
    scheduleAdvancedSettingsSave()
    if (autoVoiceCastingPool === 'community') maybeAutoSeedSnapshot()
  })
  snapshotLanguageSelect.addEventListener('change', () => {
    communityVoiceLanguage = snapshotLanguageSelect.value
    void updateVoiceSettings(current => ({ ...current, chatVoiceCommunityVoiceLanguage: communityVoiceLanguage }))
      .then(() => {
        setStatus('Community snapshot language saved.', 'saved')
        if (fishApiKey) void refreshCommunitySnapshot()
      })
      .catch(error => setStatus(error instanceof Error ? error.message : 'Could not save the snapshot language.', 'error'))
  })
  autoVoicePoolRefresh.addEventListener('click', () => void refreshCommunitySnapshot())

  function communityIsAvailable(): boolean {
    return ttsTagStyle === 'fish' || ttsTagStyle === 'fish3'
  }

  function updateVoicesTabs(): void {
    const fish = communityIsAvailable()
    voicesTabStrip.hidden = !fish
    favoritesTitle.textContent = fish ? 'Voice library' : 'Favorite voices'
    if (!fish) {
      if (voicesTab === 'community') voicesTab = 'favorite'
      favoritesSection.hidden = false
      communitySection.hidden = true
    } else {
      favoritesSection.hidden = voicesTab !== 'favorite'
      communitySection.hidden = voicesTab !== 'community'
    }
    communityTabButton.setAttribute('aria-selected', String(voicesTab === 'community'))
    favoriteTabButton.setAttribute('aria-selected', String(voicesTab === 'favorite'))
    communityKeyRow.hidden = !fish || !!fishApiKey
    updatePoolControls()
    if (fish) { maybeAutoSeedSnapshot(); renderCommunityBrowse() }
  }

  function updatePoolControls(): void {
    const fish = communityIsAvailable()
    autoVoicePoolField.field.hidden = !fish
    snapshotLanguageRow.hidden = !fish
    autoVoicePoolActions.hidden = !fish
    fishKeyRow.hidden = !fish
    autoVoicePoolSelect.disabled = !autoCastingToggle.checked || !fish
    snapshotLanguageSelect.disabled = !fish || !fishApiKey
    autoVoicePoolRefresh.disabled = !fish || !fishApiKey || communityLoading
    updateFishKeyStatus()
    refreshPoolStatus()
  }

  function updateFishKeyStatus(): void {
    fishKeyStatus.textContent = fishApiKey
      ? `Stored key ending in ••••${fishApiKey.slice(-4)}`
      : 'No Fish API key stored'
    fishKeyRemove.hidden = !fishApiKey
    fishKeySave.disabled = !communityIsAvailable()
    fishKeyInput.disabled = !communityIsAvailable()
  }

  function communitySnapshotStale(): boolean {
    if (!communityVoices.length) return true
    if (!communityVoicesAt) return true
    const at = Date.parse(communityVoicesAt)
    return !Number.isFinite(at) || Date.now() - at > 24 * 60 * 60 * 1000
  }

  function refreshPoolStatus(): void {
    if (!communityVoices.length) {
      communityPoolStatus.textContent = 'Pool snapshot is empty. Refresh it, or browse the Community tab to import voices into favorites.'
      return
    }
    const at = communityVoicesAt ? new Date(communityVoicesAt).toLocaleString() : 'unknown time'
    communityPoolStatus.textContent = `Pool snapshot: ${communityVoices.length} voices refreshed at ${at}.`
  }

  function poolVoicesForAutoCast(): FavoriteVoice[] {
    if (autoVoiceCastingPool === 'community' && communityIsAvailable()) {
      if (communityVoices.length) return communityVoices
      if (speakerAssignmentDebug) appendSpeakerDebugLog('Voice pool: community pool is empty or snapshot unavailable; favorites are used instead.')
    }
    return favoriteVoices
  }

  async function refreshCommunitySnapshot(): Promise<void> {
    if (!fishApiKey) {
      communityPoolStatus.textContent = 'Add or replace your Fish Audio API key in Advanced settings to refresh the pool.'
      setStatus('Add your Fish Audio API key before refreshing the community voice pool.', 'error')
      return
    }
    if (communityLoading) return
    communityLoading = true
    autoVoicePoolRefresh.disabled = true
    communityPoolStatus.textContent = 'Refreshing snapshot…'
    setStatus('Refreshing the community voice pool snapshot…')
    try {
      const { items, voices, refreshedAt } = await requestCommunitySnapshotRefresh()
      if (!voices.length) throw new Error('Fish Audio returned no community voices.')
      communityVoices = voices
      communityBestItems = items
      communityVoicesAt = refreshedAt
      await updateVoiceSettings(current => ({
        ...current,
        chatVoiceCommunityVoicePool: voices,
        chatVoiceCommunityVoicePoolAt: refreshedAt,
      }))
      setStatus('Community voice pool refreshed.', 'saved')
      if (communityBest) showSnapshotListing()
    } catch (error) {
      communityPoolStatus.textContent = error instanceof Error ? error.message : 'Community pool refresh failed.'
      setStatus(error instanceof Error ? error.message : 'Community pool refresh failed.', 'error')
    } finally {
      communityLoading = false
      updatePoolControls()
    }
  }

  function showSnapshotListing(): void {
    communityBest = communityBestItems.length > 0
    if (!communityBest) return
    communityPage = 1
    communityItems = communityBestItems
    communityTotal = communityBestItems.length
    communityHasMore = false
    renderCommunityBrowse()
  }

  async function showCommunityBest(): Promise<void> {
    if (!communityIsAvailable()) return
    if (!fishApiKey) {
      communityError.textContent = 'Add your Fish Audio API key first to load the community snapshot.'
      communityError.hidden = false
      return
    }
    // Set the mode first: if a snapshot refresh is already in flight,
    // its completion renders the list, and awaiting the refresh joins
    // that same flight instead of starting a competing one.
    if (communityBestItems.length && !communitySnapshotStale()) {
      communityBest = true
      showSnapshotListing()
      return
    }
    communityBest = true
    renderCommunityBrowse()
    await refreshCommunitySnapshot()
    showSnapshotListing()
  }

  function maybeAutoSeedSnapshot(): void {
    if (communityAutoSeeded || communityLoading || !fishApiKey) return
    if (!communitySnapshotStale()) { communityAutoSeeded = true; return }
    communityAutoSeeded = true
    void refreshCommunitySnapshot()
  }

  function renderCommunityBrowse(): void {
    communityList.replaceChildren()
    const empty = (text: string) => {
      const line = document.createElement('div')
      line.className = 'chat-voice-hint'
      line.textContent = text
      communityList.appendChild(line)
    }
    if (communityLoading) {
      empty('Searching Fish community voices…')
    } else if (!fishApiKey) {
      empty('Add your Fish Audio API key above to browse community voices. It is stored only in your global voice settings.')
    } else if (!communityItems.length) {
      empty(communityBest ? 'The community snapshot is empty. Refresh it, or search instead.' : 'No community voices match this search.')
    } else {
      for (const voice of communityItems) {
        const row = document.createElement('div')
        row.className = 'chat-voice-community-row'
        const copy = document.createElement('span')
        copy.className = 'chat-voice-community-copy'
        copy.textContent = voice.title || voice.id
        copy.title = voice.id
        if (voice.author) {
          const author = document.createElement('small')
          author.textContent = `by ${voice.author}`
          copy.appendChild(author)
        }
        if (voice.description) {
          const description = document.createElement('small')
          description.textContent = voice.description
          copy.appendChild(description)
        }
        const stats = document.createElement('span')
        stats.className = 'chat-voice-community-stats'
        stats.textContent = `${voice.likeCount.toLocaleString()} likes · ${voice.taskCount.toLocaleString()} plays${voice.licensedNote ? ' · ' + voice.licensedNote : ''}${voice.tags.length ? ` · ${voice.tags.join(', ')}` : ''}`
        const preview = createCastPreviewButton(() => voice.title || voice.id, () => voice.id)
        const alreadyFavorited = favoriteVoices.some(item => item.id === voice.id)
        const importButton = document.createElement('button')
        importButton.type = 'button'
        importButton.className = 'chat-voice-add-button'
        importButton.textContent = alreadyFavorited ? 'Favorited' : 'Import'
        importButton.disabled = alreadyFavorited
        importButton.addEventListener('click', () => importCommunityVoice(voice))
        row.append(copy, stats, preview, importButton)
        communityList.appendChild(row)
      }
    }
    communityPageLabel.textContent = communityBest && communityItems.length ? `Community Best · ${communityItems.length} voices` : (communityItems.length ? `Page ${communityPage}${communityTotal > 0 ? ` of ${Math.max(1, Math.ceil(communityTotal / 20))}` : ''}` : '')
    communityPrev.disabled = communityBest || communityPage <= 1 || communityLoading || !fishApiKey
    communityNext.disabled = communityBest || !communityHasMore || communityLoading || !fishApiKey
    communitySearchButton.disabled = communityLoading || !fishApiKey
  }

  async function runCommunitySearch(page: number): Promise<void> {
    if (!fishApiKey) return
    communityPage = page
    communityLoading = true
    communityError.hidden = true
    renderCommunityBrowse()
    try {
      const { items, total, hasMore } = await requestCommunitySearch({
        title: communitySearchTitle,
        tags: communitySearchTags,
        language: communitySearchLanguage,
        sortBy: communitySortBy,
        pageNumber: page,
        pageSize: 20,
      })
      communityItems = items
      communityTotal = total
      communityHasMore = hasMore
    } catch (error) {
      communityItems = []
      communityError.textContent = error instanceof Error ? error.message : 'Community voice search failed.'
      communityError.hidden = false
    } finally {
      communityLoading = false
      renderCommunityBrowse()
    }
  }

  function importCommunityVoice(voice: CommunityVoice): void {
    try {
      const favorite = communityVoiceToFavorite(voice)
      const next = upsertCommunityFavorite(favoriteVoices, voice)
      favoriteError.hidden = true
      void saveFavoriteVoices(next)
        .then(saved => { if (saved) renderCommunityBrowse() })
        .catch(() => undefined) // saveFavoriteVoices already shows the error status
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'That community voice could not be imported.', 'error')
    }
  }

  function removeExpiredGhostCards() {
    if (!activeChat) return
    const ids = activeChat.assistantMessageIds ?? []
    const active = new Set(activeGhostVoices(activeChat.ghosts ?? [], ids, ids.at(-1) ?? '', ghostVoiceLifetime).map(ghost => ghost.id))
    for (const card of characterList.querySelectorAll<HTMLElement>('[data-ghost-id]')) {
      const id = card.dataset.ghostId!
      if (active.has(id)) continue
      ghostVoiceEditors.get(id)?.input.destroy()
      ghostVoiceEditors.delete(id)
      const picker = card.querySelector<HTMLSelectElement>('select')
      if (picker) favoritePickers.delete(picker)
      if (editingCharacterVoiceId === `ghost:${id}`) editingCharacterVoiceId = null
      card.remove()
    }
  }

  function renderCharacters(characters: DetectedCharacterState[]) {
    for (const input of characterInputs.values()) input.destroy()
    for (const { input } of ghostVoiceEditors.values()) input.destroy()
    ghostVoiceEditors.clear()
    characterInputs.clear()
    characterVoiceDisplays.clear()
    favoritePickers.clear()
    favoritePickers.add(narratorFavoritePicker)
    favoritePickers.add(userFavoritePicker)
    favoritePickers.add(lumiaOocFavoritePicker)
    characterList.replaceChildren()
    const ghosts = activeChat ? activeGhostVoices(activeChat.ghosts ?? [], activeChat.assistantMessageIds ?? [], activeChat.assistantMessageIds?.at(-1) ?? '', ghostVoiceLifetime) : []
    if (characters.length === 0 && ghosts.length === 0) {
      const empty = document.createElement('div')
      empty.className = 'chat-voice-empty'
      empty.textContent = 'No saved characters yet. Click Scan to read the active character card.'
      characterList.appendChild(empty)
      updateFavoritePickers()
      return
    }

    for (const character of characters) {
      const card = document.createElement('div')
      card.className = 'chat-voice-character'
      const heading = document.createElement('div')
      heading.className = 'chat-voice-character-heading'
      const name = document.createElement('span')
      name.className = 'chat-voice-character-name'
      name.textContent = character.name
      const title = document.createElement('span')
      title.className = 'chat-voice-character-title'
      const castPreview = createCastPreviewButton(() => name.textContent || character.name, () => input.getValue(), () => character.id)
      title.append(castPreview, name)
      const count = document.createElement('span')
      count.className = 'chat-voice-character-count'
      count.textContent = character.messageCount > 0
        ? `${character.messageCount} occurrence${character.messageCount === 1 ? '' : 's'}`
        : 'Card cast'
      const meta = document.createElement('span')
      meta.className = 'chat-voice-character-meta'
      meta.append(count)
      const renameForm = document.createElement('form')
      renameForm.hidden = true
      const renameLabel = document.createElement('label')
      renameLabel.textContent = 'Name and aliases (separate with /; inline nicknames like “Mary” or (Mary) also work)'
      renameLabel.className = 'chat-voice-hint'
      const renameInput = document.createElement('input')
      renameInput.className = 'chat-voice-rename-input'
      renameInput.type = 'text'
      renameInput.maxLength = 4096
      renameInput.setAttribute('aria-label', 'Character name and aliases')
      const saveRename = document.createElement('button')
      saveRename.type = 'submit'
      saveRename.className = 'chat-voice-preview-button'
      saveRename.textContent = 'Save'
      const cancelRename = document.createElement('button')
      cancelRename.type = 'button'
      cancelRename.className = 'chat-voice-preview-button'
      cancelRename.textContent = 'Cancel'
      renameForm.append(renameLabel, renameInput, saveRename, cancelRename)
      {
        const rename = document.createElement('button')
        rename.type = 'button'
        rename.className = 'chat-voice-rename-button'
        rename.innerHTML = RENAME_ICON
        rename.title = `Rename ${character.name} or edit aliases`
        rename.setAttribute('aria-label', rename.title)
        rename.disabled = !activeChat
        const remove = document.createElement('button')
        remove.type = 'button'
        remove.className = 'chat-voice-delete-button'
        remove.textContent = '×'
        remove.title = `Delete ${character.name}`
        remove.setAttribute('aria-label', remove.title)
        remove.disabled = !activeChat
        rename.addEventListener('click', () => {
          const current = activeChat?.characters.find(item => item.id === character.id)
          if (!current) return
          renameInput.value = current.name
          renameForm.hidden = false
          editingCharacterVoiceId = `rename:${character.id}`
          renameInput.focus()
          renameInput.select()
        })
        cancelRename.addEventListener('click', () => {
          renameForm.hidden = true
          if (editingCharacterVoiceId === `rename:${character.id}`) editingCharacterVoiceId = null
        })
        renameForm.addEventListener('submit', event => {
          event.preventDefault()
          const renamed = renameCharacter(character.id, renameInput.value)
          if (!renamed) return
          renameForm.hidden = true
          if (editingCharacterVoiceId === `rename:${character.id}`) editingCharacterVoiceId = null
          name.textContent = renamed
          castPreview.title = `Preview voice for ${renamed}`
          castPreview.setAttribute('aria-label', castPreview.title)
          rename.title = `Rename ${renamed} or edit aliases`
          rename.setAttribute('aria-label', rename.title)
          remove.title = `Delete ${renamed}`
          remove.setAttribute('aria-label', remove.title)
          input.update({
            placeholder: `Voice name or ID for ${renamed}`,
            ariaLabel: `Custom voice for ${renamed}`,
          })
        })
        remove.addEventListener('click', () => removeCharacter(character.id))
        meta.append(rename, remove)
      }
      const slot = document.createElement('div')
      slot.hidden = true
      const voiceDisplay = document.createElement('button')
      voiceDisplay.type = 'button'
      voiceDisplay.className = 'chat-voice-selected-voice'
      voiceDisplay.setAttribute('aria-label', `Selected voice for ${character.name}; press Enter to edit voice ID`)
      const picker = document.createElement('select')
      picker.className = 'chat-voice-favorite-select'
      picker.dataset.speakerSpeedId = character.id
      picker.setAttribute('aria-label', `Favorite voice for ${character.name}`)
      heading.append(title, meta)
      card.append(heading, renameForm, voiceDisplay, slot, picker, makeSpeakerTuningSection(character.id, character.name))
      characterList.appendChild(card)
      const input = ctx.components.mountTextInput(slot, {
        value: character.voice,
        placeholder: `Voice name or ID for ${character.name}`,
        ariaLabel: `Custom voice for ${character.name}`,
        disabled: !activeChat,
        onChange: () => { updateCharacterVoiceDisplays(); markChanged() },
      })
      characterInputs.set(character.id, input)
      characterVoiceDisplays.set(character.id, voiceDisplay)
      const beginEditing = () => {
        if (!activeChat) return
        editingCharacterVoiceId = character.id
        voiceDisplay.hidden = true
        slot.hidden = false
        input.focus()
      }
      const endEditing = () => {
        if (editingCharacterVoiceId === character.id) editingCharacterVoiceId = null
        slot.hidden = true
        voiceDisplay.hidden = false
        updateCharacterVoiceDisplays()
      }
      voiceDisplay.addEventListener('click', beginEditing)
      voiceDisplay.addEventListener('keydown', event => {
        if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); beginEditing() }
      })
      slot.addEventListener('focusout', event => {
        if (event.relatedTarget && slot.contains(event.relatedTarget as Node)) return
        endEditing()
      })
      slot.addEventListener('keydown', event => {
        if (event.key === 'Enter') { event.preventDefault(); input.blur(); endEditing(); voiceDisplay.focus() }
      })
      picker.addEventListener('change', () => {
        if (!picker.value) return
        input.update({ value: picker.value })
        picker.value = ''
        updateCharacterVoiceDisplays()
        markChanged()
      })
      favoritePickers.add(picker)
    }
    for (const ghost of ghosts) {
      const card = document.createElement('div')
      card.className = 'chat-voice-character chat-voice-character-temporary'
      card.dataset.ghostId = ghost.id
      const heading = document.createElement('div')
      heading.className = 'chat-voice-character-heading'
      const name = document.createElement('button')
      name.type = 'button'
      name.className = 'chat-voice-character-name'
      name.style.background = 'transparent'
      name.style.border = '0'
      name.style.color = 'inherit'
      name.textContent = ghost.label || (ghost.speakerId.startsWith('unconfigured:') ? ghost.speakerId.slice(13) : `Unnamed character \u00b7 ${ghost.id.replace(/^ghost-/u, '')}`)
      const title = document.createElement('span')
      title.className = 'chat-voice-character-title'
      const castPreview = createCastPreviewButton(() => name.textContent || 'temporary character', () => input.getValue(), () => `ghost:${ghost.id}`)
      title.append(castPreview, name)
      name.title = 'Double-click to add to the regular cast'
      name.addEventListener('dblclick', () => {
        if (!activeChat) return
        flushSave()
        ctx.sendToBackend({ type: 'chat_voice_ghost_edit', chatId: activeChat.id, ghostId: ghost.id, promote: true })
      })
      const badge = document.createElement('span')
      badge.className = 'chat-voice-character-count'
      badge.textContent = 'Temporary cast'
      const meta = document.createElement('span')
      meta.className = 'chat-voice-character-meta'
      const remove = document.createElement('button')
      remove.type = 'button'
      remove.className = 'chat-voice-delete-button'
      remove.textContent = '\u00d7'
      remove.title = `Delete ${name.textContent}`
      remove.setAttribute('aria-label', remove.title)
      remove.addEventListener('click', () => {
        if (!activeChat) return
        flushSave()
        ctx.sendToBackend({ type: 'chat_voice_ghost_edit', chatId: activeChat.id, ghostId: ghost.id, remove: true })
      })
      meta.append(badge, remove)
      heading.append(title, meta)
      const slot = document.createElement('div')
      slot.hidden = true
      const voiceDisplay = document.createElement('button')
      voiceDisplay.type = 'button'
      voiceDisplay.className = 'chat-voice-selected-voice'
      voiceDisplay.setAttribute('aria-label', `Selected voice for ${name.textContent}; press Enter to edit voice ID`)
      const picker = document.createElement('select')
      picker.className = 'chat-voice-favorite-select'
      picker.dataset.speakerSpeedId = `ghost:${ghost.id}`
      picker.setAttribute('aria-label', `Favorite voice for ${name.textContent}`)
      card.append(heading, voiceDisplay, slot, picker, makeSpeakerTuningSection(`ghost:${ghost.id}`, name.textContent || 'Temporary character'))
      characterList.appendChild(card)
      const input = ctx.components.mountTextInput(slot, {
        value: ghost.voiceId,
        placeholder: `Voice name or ID for ${name.textContent}`,
        ariaLabel: `Custom voice for ${name.textContent}`,
        disabled: !activeChat,
        onChange: () => updateCharacterVoiceDisplays(),
      })
      ghostVoiceEditors.set(ghost.id, { input, display: voiceDisplay })
      const editorId = `ghost:${ghost.id}`
      const chatId = activeChat?.id
      const beginEditing = () => {
        if (!activeChat || activeChat.id !== chatId) return
        editingCharacterVoiceId = editorId
        voiceDisplay.hidden = true
        slot.hidden = false
        input.focus()
      }
      const endEditing = () => {
        if (editingCharacterVoiceId !== editorId) return
        editingCharacterVoiceId = null
        slot.hidden = true
        voiceDisplay.hidden = false
        const voice = input.getValue().trim()
        if (voice && voice !== ghost.voiceId && activeChat?.id === chatId) {
          ctx.sendToBackend({ type: 'chat_voice_ghost_edit', chatId, ghostId: ghost.id, voice })
        } else if (!voice) input.update({ value: ghost.voiceId })
        updateCharacterVoiceDisplays()
      }
      voiceDisplay.addEventListener('click', beginEditing)
      voiceDisplay.addEventListener('keydown', event => {
        if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); beginEditing() }
      })
      slot.addEventListener('focusout', event => {
        if (event.relatedTarget && slot.contains(event.relatedTarget as Node)) return
        endEditing()
      })
      slot.addEventListener('keydown', event => {
        if (event.key === 'Enter') { event.preventDefault(); input.blur(); endEditing(); voiceDisplay.focus() }
      })
      picker.addEventListener('change', () => {
        if (!picker.value || activeChat?.id !== chatId) return
        input.update({ value: picker.value })
        updateCharacterVoiceDisplays()
        ctx.sendToBackend({ type: 'chat_voice_ghost_edit', chatId, ghostId: ghost.id, voice: picker.value })
        picker.value = ''
      })
      favoritePickers.add(picker)
    }
    updateFavoritePickers()
  }

  function renderState(next: ActiveChatState | null) {
    applyingState = true
    const keepVoiceEditor = !!editingCharacterVoiceId && !!next && activeChat?.id === next.id
    const keepRoleEditor = !!editingRoleVoice && !!next && activeChat?.id === next.id
    if (!keepVoiceEditor) editingCharacterVoiceId = null
    if (!keepRoleEditor) {
      editingRoleVoice = null
      narratorEditSlot.hidden = true
      userEditSlot.hidden = true
      lumiaOocEditSlot.hidden = true
      narratorVoiceDisplay.hidden = false
      userVoiceDisplay.hidden = false
      lumiaOocDisplay.hidden = false
    }
    activeChat = next
    if (next) {
      emitCustomVoiceEvent(ctx.events, 'custom_voice:cast-updated', {
        chatId: next.id,
        cast: next.characters.map((ch) => ({
          actorId: ch.id,
          name: ch.name,
          aliases: [],
          voiceId: ch.voice || undefined,
        })),
      })
    }
    refreshRoleSpeedControls()
    refreshRoleVolumeControls()
    context.textContent = next ? `Active chat: ${next.name}` : 'Open a chat to configure its voices.'
    const selectedConnectionId = lumiverseConnectionId
    connectionPicker.update({
      value: selectedConnectionId,
      options: connectionOptions(selectedConnectionId),
      placeholder: connections.length ? 'Choose a TTS connection' : 'No TTS connections found',
      disabled: connections.length === 0,
    })
    scanButton.disabled = !next || scanning
    if (!keepRoleEditor || editingRoleVoice !== 'narrator') localNarratorVoice = next?.narratorVoice ?? ''
    if (!keepRoleEditor || editingRoleVoice !== 'user') localUserVoice = next?.userVoice ?? ''
    if (!keepRoleEditor || editingRoleVoice !== 'lumia') localLumiaOocVoice = next?.lumiaOocVoice ?? ''
    useGlobalNarratorVoice = next?.useGlobalNarratorVoice ?? true
    useGlobalUserVoice = next?.useGlobalUserVoice ?? true
    useGlobalLumiaOocVoice = next?.useGlobalLumiaOocVoice ?? true
    if (!keepRoleEditor || editingRoleVoice !== 'narrator') narratorInput.update({
      value: next ? (useGlobalNarratorVoice ? defaultNarratorVoice : localNarratorVoice) : '',
      disabled: !next,
    })
    if (!keepRoleEditor || editingRoleVoice !== 'user') userVoiceInput.update({
      value: next ? (useGlobalUserVoice ? defaultUserVoice : localUserVoice) : '',
      disabled: !next,
    })
    if (!keepRoleEditor || editingRoleVoice !== 'lumia') lumiaOocInput.update({ value: next ? (useGlobalLumiaOocVoice ? lumiaOocVoice : localLumiaOocVoice) : '', disabled: !next })
    addNpcInput.update({ value: '', disabled: !next })
    addNpcButton.disabled = !next
    if (!keepVoiceEditor) renderCharacters(next?.characters ?? [])
    else removeExpiredGhostCards()
    updateRoleVoiceDisplays()
    updateRoleDefaultControls()
    applyingState = false
    if (next && !next.castScanned && !scanning) scanMessages()
    if (!next) setStatus('Open a chat to edit its voices.')
    else if (connections.length === 0) setStatus('Create a TTS connection in Lumiverse first.')
    else setStatus('All changes save automatically.', 'saved')
  }

  async function loadConnections() {
    const connectionVersionAtLoad = globalConnectionVersion
    try {
      const [loadedConnections, loadedLlmConnections, preferences] = await Promise.all([
        listAllTtsConnections(),
        requestLlmConnections().catch((error) => {
          console.warn('[Chat Voice] Could not load Lumiverse LLM connections.', error)
          return [] as LlmConnection[]
        }),
        loadPlaybackPreferences(),
        refreshDecisionStatus(),
      ])
      connections = loadedConnections
      previewBaseSpeed = preferences.speed
      if (!speedSettingsDirty) {
        globalSpeechSpeed = preferences.globalSpeechSpeed
        speechSpeedOffsets = preferences.speechSpeedOffsets
        updateSpeechSpeedControl(globalSpeechSpeedControl, 'Global speech speed', globalSpeechSpeed)
        refreshRoleSpeedControls()
        if (activeChat && !editingCharacterVoiceId) renderCharacters(activeChat.characters)
      }
      if (!savingEventSounds) eventSoundsToggle.checked = preferences.eventSounds
      if (!savingAmbienceSounds) ambienceSoundsToggle.checked = preferences.ambienceSounds
      if (!savingMissingSounds) missingSoundsToggle.checked = preferences.suggestMissingSounds
      if (!savingAutoSoundLookup) autoSoundLookupToggle.checked = preferences.autoSoundLookup
      if (!savingSoundStartupWait) soundStartupWaitInput.value = String(preferences.soundStartupWaitSeconds)
      if (!savingSoundVolumes) {
        eventSoundVolume = preferences.eventSoundVolume
        ambienceSoundVolume = preferences.ambienceSoundVolume
        narratorVolume = preferences.narratorVolume
        characterVolume = preferences.characterVolume
        updateSoundVolumeControl(eventSoundVolumeControl, 'Event volume', eventSoundVolume)
        updateSoundVolumeControl(ambienceSoundVolumeControl, 'Ambience volume', ambienceSoundVolume)
      }
      if (!volumeSettingsDirty) {
        globalSpeechVolume = preferences.globalSpeechVolume
        speechVolumes = preferences.speechVolumes
        updateSoundVolumeControl(globalSpeechVolumeControl, 'Global speech volume', globalSpeechVolume)
        refreshRoleVolumeControls()
        if (activeChat && !editingCharacterVoiceId) renderCharacters(activeChat.characters)
      }
      llmConnections = loadedLlmConnections
      if (!favoritesSaving && !editingFavoriteVoiceId) {
        favoriteVoices = preferences.favoriteVoices
        renderFavoriteVoices()
        updateFavoritePickers()
      }
      updateTtsTagControls()
      if (!narratorGlobalSaveTimer && !savingNarratorGlobalVoice) {
        defaultNarratorVoice = preferences.defaultNarratorVoice
      }
      if (!userGlobalSaveTimer && !savingUserGlobalVoice) {
        defaultUserVoice = preferences.defaultUserVoice
      }
      if (!lumiaOocVoiceDirty) lumiaOocVoice = preferences.lumiaOocVoice
      if (activeChat) {
        if (editingRoleVoice !== 'narrator') narratorInput.update({
          value: useGlobalNarratorVoice ? defaultNarratorVoice : localNarratorVoice,
          disabled: false,
        })
        if (editingRoleVoice !== 'user') userVoiceInput.update({
          value: useGlobalUserVoice ? defaultUserVoice : localUserVoice,
          disabled: false,
        })
        if (editingRoleVoice !== 'lumia') lumiaOocInput.update({ value: useGlobalLumiaOocVoice ? lumiaOocVoice : localLumiaOocVoice, disabled: false })
      }
      updateRoleVoiceDisplays()
      updateRoleDefaultControls()
      if (!savingAudioPreference) {
        saveGeneratedAudio = preferences.saveGeneratedAudio
        saveAudioToggle.checked = saveGeneratedAudio
      }
      if (!savingAudioLimit) {
        savedAudioLimit = preferences.savedAudioLimit
        saveAudioLimitInput.value = String(savedAudioLimit)
      }
      if (!savingSkippedTrackerTags && !skippedTrackerTagsDirty) {
        skippedTrackerTags = preferences.skippedTrackerTags
        skippedTrackerTagsInput.update({ value: skippedTrackerTags })
      }
      if (!explicitSpeakerTagsDirty) {
        explicitSpeakerTags = preferences.explicitSpeakerTags
        explicitSpeakerTagsInput.update({ value: explicitSpeakerTags })
      }
      if (!customSpeechMarkingsDirty) {
        customSpeechMarkings = preferences.customSpeechMarkings
        customSpeechMarkingsInput.update({ value: customSpeechMarkings })
      }
      if (!pronunciationDirty) {
        pronunciationRules = preferences.pronunciationRules
        pronunciationInput.update({ value: pronunciationRules })
      }
      if (!savingLlmSettings && !llmSettingsSaveTimer) {
        speakerParsingMode = preferences.speakerParsingMode
        ttsTagStyle = preferences.ttsTagStyle
        ttsTagPlacement = preferences.ttsTagPlacement
        tagLlmConnectionId = preferences.tagLlmConnectionId
        tagLlmModel = preferences.tagLlmModel
        speakerParsingPicker.update({ value: speakerParsingMode })
        ttsTagPicker.update({ value: ttsTagStyle })
        updateTtsTagControls()
      }
      updatePronunciationPreview()
      if (
        !savingLlmSettings
        && !llmSettingsSaveTimer
        && !decisionStatusFailed
        && decisionConnectionsKnown
        && !decisionConnectionAvailable
        && speakerParsingMode !== 'off'
      ) {
        speakerParsingMode = 'off'
        speakerParsingPicker.update({ value: 'off' })
        try {
          await saveLlmParsingPreferences('off')
        } catch (error) {
          console.warn('[Chat Voice] Could not persist the Jev safeguard.', error)
        }
      }
      if (!savingAdvancedSettings && !advancedSettingsSaveTimer) {
        playbackBufferSegments = preferences.playbackBufferSegments
        concurrentGenerationLimit = preferences.concurrentGenerations
        rateLimitWaitSeconds = preferences.rateLimitWaitSeconds
        ghostVoiceLifetime = preferences.ghostVoiceLifetime
        speakerLookback = preferences.speakerLookback
        ghostLifetimeLoaded = true
        refreshLocalState()
        autoVoiceCasting = preferences.autoVoiceCasting
        autoCastingToggle.checked = autoVoiceCasting
        autoVoiceCastingPool = preferences.autoVoiceCastingPool
        autoVoicePoolSelect.value = autoVoiceCastingPool
        fishApiKey = preferences.fishApiKey
        communityVoiceLanguage = preferences.communityVoiceLanguage
        snapshotLanguageSelect.value = communityVoiceLanguage === 'en' || communityVoiceLanguage === 'es' || communityVoiceLanguage === 'ar' || communityVoiceLanguage === 'ru' || communityVoiceLanguage === 'ja' || communityVoiceLanguage === 'pt' || communityVoiceLanguage === 'zh' || communityVoiceLanguage === 'fr' || communityVoiceLanguage === 'it' ? communityVoiceLanguage : ''
        communityVoices = preferences.communityVoicePool
        communityVoicesAt = preferences.communityVoicePoolAt
        refreshPoolStatus()
        if (autoPlayback !== preferences.autoPlayback) {
          autoPlaybackEpoch += 1
          autoPlaybackRequests.cancelAll()
          if (!preferences.autoPlayback) playbackStartup.cancelAutomatic()
        }
        autoPlayback = preferences.autoPlayback
        autoPlaybackToggle.checked = autoPlayback
        autoPlaybackDelaySeconds = preferences.autoPlaybackDelaySeconds
        autoPlaybackDelayInput.value = String(autoPlaybackDelaySeconds)
        updatePlaybackButtons()
        speakerAssignmentDebug = preferences.speakerAssignmentDebug
        playbackBufferInput.value = String(playbackBufferSegments)
        concurrentGenerationInput.value = String(concurrentGenerationLimit)
        rateLimitWaitInput.value = String(rateLimitWaitSeconds)
        ghostLifetimeInput.value = String(ghostVoiceLifetime)
        speakerLookbackInput.value = String(speakerLookback)
        speakerDebugToggle.checked = speakerAssignmentDebug
        skipNarration = preferences.skipNarration
        skipNarrationToggle.checked = skipNarration
        speakerDebugOutput.hidden = !speakerAssignmentDebug
        reductionComponents = { ...preferences.reductionComponents }
      }
      if (!savingGlobalConnection && connectionVersionAtLoad === globalConnectionVersion) lumiverseConnectionId = resolveGlobalTtsConnection(preferences.connectionId, connections)
      const selectedConnectionId = lumiverseConnectionId
      connectionPicker.update({
        value: selectedConnectionId,
        options: connectionOptions(selectedConnectionId),
        placeholder: connections.length ? 'Choose a TTS connection' : 'No TTS connections found',
        disabled: connections.length === 0,
      })
      if (connections.length === 0) setStatus('Create a TTS connection in Lumiverse first.')
      else if (decisionStatusFailed) {
        setStatus('Could not verify Decision connections. Jev speaker assignment is unavailable.', 'error')
      } else if (decisionConnectionsKnown && !decisionConnectionAvailable) {
        setStatus('Create a Decision model connection in Lumiverse to enable Jev speaker assignment.')
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Could not load TTS connections.'
      connectionPicker.update({ placeholder: 'Connections unavailable', disabled: true })
      setStatus(message, 'error')
    }
  }

  function scheduleLlmSettingsSave(): void {
    if (llmSettingsSaveTimer) clearTimeout(llmSettingsSaveTimer)
    llmSettingsSaveTimer = setTimeout(() => {
      llmSettingsSaveTimer = null
      void persistLlmSettings()
    }, 400)
  }

  function onSpeakerParsingModeChanged(value: string): void {
    void applySpeakerParsingMode(value === 'ambiguous' ? 'ambiguous' : 'off')
  }

  async function applySpeakerParsingMode(next: 'off' | 'ambiguous'): Promise<void> {
    if (next === 'ambiguous') {
      const status = await refreshDecisionStatus()
      if (!status?.available || !status.hasConnection) {
        speakerParsingPicker.update({ value: speakerParsingMode })
        setStatus(
          status
            ? 'Create a Decision model connection in Lumiverse before turning on Jev speaker assignment.'
            : 'Could not verify a Decision model connection. Jev speaker assignment stays off.',
          'error',
        )
        return
      }
    }
    speakerParsingMode = next
    speakerParsingPicker.update({ value: next })
    scheduleLlmSettingsSave()
  }

  async function persistLlmSettings(): Promise<void> {
    savingLlmSettings = true
    let forcedOff = false
    try {
      if (speakerParsingMode === 'ambiguous') {
        const status = await refreshDecisionStatus()
        if (!status?.available || !status.hasConnection) {
          speakerParsingMode = 'off'
          speakerParsingPicker.update({ value: 'off' })
          forcedOff = true
        }
      }
      setStatus('Saving global speaker and tag settings…')
      await saveLlmParsingPreferences(speakerParsingMode)
      await saveTtsTagPreferences(ttsTagStyle, ttsTagPlacement, tagLlmConnectionId, tagLlmModel)
      setStatus(
        forcedOff
          ? 'Jev speaker assignment was turned off because no Decision model connection is configured.'
          : 'Speaker and tag settings saved globally.',
        forcedOff ? 'error' : 'saved',
      )
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Could not save speaker and tag settings.', 'error')
    } finally {
      savingLlmSettings = false
    }
  }

  function scheduleAdvancedSettingsSave(): void {
    if (advancedSettingsSaveTimer) clearTimeout(advancedSettingsSaveTimer)
    advancedSettingsSaveTimer = setTimeout(() => {
      advancedSettingsSaveTimer = null
      void persistAdvancedSettings()
    }, 400)
  }

  function onPlaybackBufferChanged(value: number | null): void {
    playbackBufferSegments = clampIntegerSetting(
      value,
      DEFAULT_PLAYBACK_BUFFER_SEGMENTS,
      MAX_PLAYBACK_BUFFER_SEGMENTS,
    )
    playbackBufferInput.value = String(playbackBufferSegments)
    scheduleAdvancedSettingsSave()
  }

  function onConcurrentGenerationsChanged(value: number | null): void {
    concurrentGenerationLimit = clampIntegerSetting(
      value,
      DEFAULT_CONCURRENT_GENERATIONS,
      MAX_CONCURRENT_GENERATIONS,
    )
    concurrentGenerationInput.value = String(concurrentGenerationLimit)
    drainSynthesisQueue()
    scheduleAdvancedSettingsSave()
  }

  function onRateLimitWaitChanged(value: number | null): void {
    rateLimitWaitSeconds = clampIntegerSetting(
      value,
      DEFAULT_RATE_LIMIT_WAIT_SECONDS,
      MAX_RATE_LIMIT_WAIT_SECONDS,
    )
    rateLimitWaitInput.value = String(rateLimitWaitSeconds)
    scheduleAdvancedSettingsSave()
  }

  function onSpeakerDebugChanged(): void {
    speakerAssignmentDebug = speakerDebugToggle.checked
    speakerDebugOutput.hidden = !speakerAssignmentDebug
    scheduleAdvancedSettingsSave()
  }

  function onSkipNarrationChanged(): void {
    skipNarration = skipNarrationToggle.checked
    scheduleAdvancedSettingsSave()
  }

  function onAutoPlaybackChanged(): void {
    autoPlayback = autoPlaybackToggle.checked
    if (!autoPlayback) playbackStartup.cancelAutomatic()
    autoPlaybackRequests.cancelAll()
    autoPlaybackEpoch += 1
    updatePlaybackButtons()
    scheduleAdvancedSettingsSave()
  }

  async function persistAdvancedSettings(): Promise<void> {
    savingAdvancedSettings = true
    setStatus('Saving global advanced playback settings…')
    try {
      await saveAdvancedPlaybackPreferences(
        playbackBufferSegments,
        concurrentGenerationLimit,
        rateLimitWaitSeconds,
        speakerAssignmentDebug,
        ghostVoiceLifetime,
        autoVoiceCasting,
        autoPlayback,
        autoPlaybackDelaySeconds,
        speakerLookback,
        skipNarration,
        autoVoiceCastingPool,
        reductionComponents,
      )
      setStatus('Advanced playback settings saved globally.', 'saved')
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Could not save advanced playback settings.', 'error')
    } finally {
      savingAdvancedSettings = false
    }
  }

  const onSaveAudioChanged = async () => {
    const previous = saveGeneratedAudio
    const enabled = saveAudioToggle.checked
    saveGeneratedAudio = enabled
    savingAudioPreference = true
    saveAudioToggle.disabled = true
    setStatus('Saving global audio preference…')
    try {
      await saveGeneratedAudioPreference(enabled)
      setStatus(
        enabled ? 'Generated audio will be saved globally.' : 'Generated audio saving is disabled globally.',
        'saved',
      )
    } catch (error) {
      saveGeneratedAudio = previous
      saveAudioToggle.checked = previous
      setStatus(error instanceof Error ? error.message : 'Could not save the audio preference.', 'error')
    } finally {
      savingAudioPreference = false
      saveAudioToggle.disabled = false
    }
  }

  const onSaveAudioLimitChanged = async () => {
    const previous = savedAudioLimit
    const limit = clampSavedAudioLimit(saveAudioLimitInput.value)
    savedAudioLimit = limit
    saveAudioLimitInput.value = String(limit)
    savingAudioLimit = true
    saveAudioLimitInput.disabled = true
    setStatus('Saving global recording limit…')
    try {
      await saveGeneratedAudioLimit(limit)
    } catch (error) {
      savedAudioLimit = previous
      saveAudioLimitInput.value = String(previous)
      setStatus(error instanceof Error ? error.message : 'Could not update the recording limit.', 'error')
      savingAudioLimit = false
      saveAudioLimitInput.disabled = false
      return
    }
    try {
      const deleted = await enforceSavedAudioRetention()
      setStatus(
        deleted > 0
          ? `Saved recording limit updated; removed ${deleted} old recording${deleted === 1 ? '' : 's'}.`
          : 'Saved recording limit updated.',
        'saved',
      )
    } catch (error) {
      setStatus(
        `Recording limit saved, but cleanup failed: ${error instanceof Error ? error.message : 'Unknown error.'}`,
        'error',
      )
    } finally {
      savingAudioLimit = false
      saveAudioLimitInput.disabled = false
    }
  }

  function scheduleSkippedTrackerTagsSave(): void {
    skippedTrackerTags = skippedTrackerTagsInput.getValue().slice(0, 4_000)
    skippedTrackerTagsDirty = true
    if (skippedTrackerTagsSaveTimer) clearTimeout(skippedTrackerTagsSaveTimer)
    skippedTrackerTagsSaveTimer = setTimeout(() => {
      skippedTrackerTagsSaveTimer = null
      void persistSkippedTrackerTags(skippedTrackerTags)
    }, 500)
  }

  async function persistSkippedTrackerTags(value: string): Promise<void> {
    savingSkippedTrackerTags = true
    setStatus('Saving global tracker exclusions…')
    try {
      await saveSkippedTrackerTagsPreference(value)
      if (skippedTrackerTags === value) skippedTrackerTagsDirty = false
      setStatus('Global tracker exclusions saved.', 'saved')
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Could not save tracker exclusions.', 'error')
    } finally {
      savingSkippedTrackerTags = false
    }
  }

  const autoplayLongPress = new PlaybackLongPress<HTMLButtonElement>(() => {
    autoPlaybackToggle.checked = !autoPlayback
    onAutoPlaybackChanged()
    setStatus(`Automatic playback ${autoPlayback ? 'enabled' : 'disabled'}.`, 'saved')
  })
  const onPlaybackPointerDown = (event: PointerEvent) => {
    if (!event.isPrimary || event.button !== 0) return
    const target = event.target as Element | null
    const button = typeof target?.closest === 'function' ? target.closest<HTMLButtonElement>('button') : null
    if (!button || !nativeTtsMessageId(button)) return
    autoplayLongPress.start(button, event.pointerId, event.clientX, event.clientY)
  }
  const onPlaybackPointerMove = (event: PointerEvent) => autoplayLongPress.move(event.pointerId, event.clientX, event.clientY)
  const onPlaybackPointerUp = (event: PointerEvent) => autoplayLongPress.end(event.pointerId)
  const onPlaybackPointerCancel = () => autoplayLongPress.cancel()

  const onNativeContextMenu = (event: MouseEvent) => {
    const target = event.target && typeof (event.target as Element).closest === 'function'
      ? event.target as Element
      : null
    const button = target?.closest<HTMLButtonElement>('button')
    if (button && autoplayLongPress.isHolding(button)) { event.preventDefault(); event.stopImmediatePropagation(); return }
    lastContextMessageId = target?.closest<HTMLElement>('[data-message-id]')?.dataset.messageId ?? null
    hostWindow.requestAnimationFrame(updatePlaybackButtons)
    if (lastContextMessageId) void ensureSavedUserContextAction(lastContextMessageId)
  }

  function hasAnySavedAudio(message: PlaybackMessage): boolean {
    const attachments = message.extra?.attachments
    return Array.isArray(attachments) && attachments.some(candidate => (
      !!candidate && typeof candidate === 'object' && (candidate as SavedAudioAttachment).type === 'audio'
    ))
  }

  function loadMessageForSavedAudioControl(chatId: string, messageId: string): Promise<PlaybackMessage | null> {
    if (ctx.messages.get) return ctx.messages.get(messageId) as Promise<PlaybackMessage | null>
    return requestPlaybackMessage(chatId, messageId)
  }

  async function ensureSavedUserContextAction(messageId: string): Promise<void> {
    const chatId = ctx.getActiveChat().chatId
    if (!chatId) return
    let message: PlaybackMessage
    try {
      const loaded = await loadMessageForSavedAudioControl(chatId, messageId)
      if (!loaded) return
      message = loaded
    } catch {
      return
    }
    if (!message.is_user || !hasAnySavedAudio(message) || lastContextMessageId !== messageId) return
    await new Promise<void>(resolve => hostWindow.requestAnimationFrame(() => resolve()))
    const existing = hostDocument.querySelector<HTMLElement>(`[data-chat-voice-context-tts="${CSS.escape(messageId)}"]`)
    if (existing) return
    const menuItems = [...hostDocument.querySelectorAll<HTMLElement>('button, [role="menuitem"]')]
      .filter(item => item.getClientRects().length > 0 && item.closest('[data-message-id]') === null)
    const template = menuItems.find(item => item.textContent?.trim().toLowerCase() === 'copy')
      ?? menuItems.find(item => item.textContent?.trim().toLowerCase() === 'edit')
    if (!template?.parentElement) return
    const action = template.cloneNode(true) as HTMLElement
    action.removeAttribute('id')
    action.dataset.chatVoiceContextTts = messageId
    action.setAttribute('aria-label', 'Play TTS audio')
    const label = action.querySelector('span')
    if (label) label.textContent = 'Play TTS audio'
    else action.textContent = 'Play TTS audio'
    const icon = action.querySelector('svg')
    if (icon) icon.outerHTML = PLAY_TTS_ACTION_ICON
    action.addEventListener('click', (clickEvent) => {
      clickEvent.preventDefault()
      clickEvent.stopPropagation()
      hostDocument.dispatchEvent(new hostWindow.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      void playMessage(messageId, false)
    })
    insertAtActionIndex(template.parentElement, action, preferredTtsActionIndex())
  }

  const onNativeTtsClick = (event: MouseEvent) => {
    const target = event.target && typeof (event.target as Element).closest === 'function'
      ? event.target as Element
      : null
    const button = target?.closest<HTMLButtonElement>('button')
    if (!button) return
    if (event.detail !== 0 && autoplayLongPress.consumeClick(button)) {
      event.preventDefault()
      event.stopPropagation()
      event.stopImmediatePropagation()
      return
    }
    const messageId = nativeTtsMessageId(button)
    if (!messageId) return
    event.preventDefault()
    event.stopPropagation()
    event.stopImmediatePropagation()
    if (button.parentElement?.parentElement === button.ownerDocument.body) {
      hostDocument.dispatchEvent(new hostWindow.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    }
    const nativeRegenerationAction = /regenerate.+audio/.test(nativeTtsButtonLabel(button))
    void playMessage(messageId, nativeRegenerationAction)
  }

  hostWindow.addEventListener('contextmenu', onNativeContextMenu, true)
  hostWindow.addEventListener('click', onNativeTtsClick, true)
  hostWindow.addEventListener('pointerdown', onPlaybackPointerDown, true)
  hostWindow.addEventListener('pointermove', onPlaybackPointerMove, true)
  hostWindow.addEventListener('pointerup', onPlaybackPointerUp, true)
  hostWindow.addEventListener('pointercancel', onPlaybackPointerCancel, true)
  hostWindow.addEventListener('blur', onPlaybackPointerCancel)
  saveAudioToggle.addEventListener('change', onSaveAudioChanged)
  saveAudioLimitInput.addEventListener('change', onSaveAudioLimitChanged)
  hostWindow.requestAnimationFrame(updatePlaybackButtons)

  const unsubscribeBackend = ctx.onBackendMessage((rawPayload: unknown) => {
    const payload = rawPayload as
      | StatePayload
      | ErrorPayload
      | ScanCompletePayload
      | MessagePayload
      | ParsedMessagePayload
      | DecisionStatusPayload
      | LlmConnectionsPayload
      | TagPlacementPayload
      | UncastMatchPayload
      | CommunityResultsPayload
      | CommunitySnapshotPayload
      | AutoCastPayload
      | SoundLibraryPayload
    if (payload.type === 'chat_voice_sound_library') {
      const pending = pendingSoundLibrary.get(payload.requestId)
      if (!pending) return
      if (payload.plannerProgress) { pending.onProgress?.(payload.plannerProgress); return }
      clearTimeout(pending.timer)
      pendingSoundLibrary.delete(payload.requestId)
      if (payload.error) pending.reject(new Error(payload.error))
      else pending.resolve(payload)
      return
    }
    if (payload.type === 'chat_voice_community_results') {
      const pending = pendingCommunityRequests.get(payload.requestId)
      if (!pending) return
      clearTimeout(pending.timer)
      pendingCommunityRequests.delete(payload.requestId)
      if (payload.error) pending.reject(new Error(payload.error))
      else pending.resolve({ items: payload.items, total: payload.total, hasMore: payload.hasMore })
      return
    }
    if (payload.type === 'chat_voice_community_snapshot_result') {
      const pending = pendingCommunityRequests.get(payload.requestId)
      if (!pending) return
      clearTimeout(pending.timer)
      pendingCommunityRequests.delete(payload.requestId)
      if (payload.error) pending.reject(new Error(payload.error))
      else pending.resolve({ items: payload.items, voices: readCommunityVoicePool(payload.voices), refreshedAt: payload.refreshedAt })
      return
    }
    if (payload.type === 'chat_voice_auto_cast_result') {
      const pending = pendingAutoCast.get(payload.requestId)
      if (pending) { clearTimeout(pending.timer); pendingAutoCast.delete(payload.requestId); pending.resolve({ assignments: payload.assignments, diagnostics: payload.diagnostics ?? [] }) }
      return
    }
    if (payload.type === 'chat_voice_uncast_matches') {
      const pending = pendingUncastRequests.get(payload.requestId)
      if (!pending) return
      clearTimeout(pending.timer)
      pendingUncastRequests.delete(payload.requestId)
      if (payload.error) pending.reject(new Error(payload.error))
      else {
        for (const line of payload.diagnostics ?? []) appendSpeakerDebugLog(`Uncast matching: ${line}`)
        pending.resolve(payload.assignments)
      }
      return
    }
    if (payload.type === 'chat_voice_message') {
      const pending = pendingMessageRequests.get(payload.requestId)
      if (!pending) return
      clearTimeout(pending.timer)
      pendingMessageRequests.delete(payload.requestId)
      if (payload.error || !payload.message) pending.reject(new Error(payload.error || 'The message is unavailable.'))
      else pending.resolve(payload.message)
      return
    }
    if (payload.type === 'chat_voice_parsed_message') {
      const pending = pendingSpeakerParseRequests.get(payload.requestId)
      if (!pending) return
      clearTimeout(pending.timer)
      pendingSpeakerParseRequests.delete(payload.requestId)
      if (payload.error || !payload.segments) {
        pending.reject(new Error(payload.error || 'The message speakers could not be assigned.'))
      } else {
        pending.resolve({ segments: payload.segments, usedLlm: payload.usedLlm ?? null, failed: false })
      }
      return
    }
    if (payload.type === 'chat_voice_decision_status') {
      const pending = payload.requestId ? pendingDecisionStatusRequests.get(payload.requestId) : undefined
      if (!pending) return
      clearTimeout(pending.timer)
      pendingDecisionStatusRequests.delete(payload.requestId!)
      pending.resolve({
        available: payload.available,
        hasConnection: payload.hasConnection,
        defaultConnectionName: payload.defaultConnectionName ?? null,
      })
      return
    }
    if (payload.type === 'chat_voice_llm_connections') {
      const pending = pendingLlmConnectionRequests.get(payload.requestId)
      if (!pending) return
      clearTimeout(pending.timer)
      pendingLlmConnectionRequests.delete(payload.requestId)
      if (payload.error) pending.reject(new Error(payload.error))
      else pending.resolve(payload.connections)
      return
    }
    if (payload.type === 'chat_voice_tag_placement') {
      const pending = pendingTagPlacementRequests.get(payload.requestId)
      if (!pending) return
      clearTimeout(pending.timer)
      pendingTagPlacementRequests.delete(payload.requestId)
      if (payload.error) pending.reject(new Error(payload.error))
      else pending.resolve(payload.placements)
      return
    }
    if (payload.type === 'chat_voice_error') {
      if (payload.requestId && pendingAutoCast.has(payload.requestId)) {
        const pending = pendingAutoCast.get(payload.requestId)!
        clearTimeout(pending.timer); pendingAutoCast.delete(payload.requestId); pending.resolve({ assignments: {}, diagnostics: [`Automatic casting failed: ${payload.error}`] })
      }
      if (payload.requestId) {
        const pending = pendingStateRequests.get(payload.requestId)
        if (pending) {
          clearTimeout(pending.timer)
          pendingStateRequests.delete(payload.requestId)
          pending.reject(new Error(payload.error || 'Could not load chat voice settings.'))
        }
      }
      if (payload.clientRevision !== undefined) inFlight.delete(payload.clientRevision)
      scanning = false
      scanButton.textContent = 'Scan'
      scanButton.disabled = !activeChat
      setStatus(payload.error || 'Could not save chat voice settings.', 'error')
      return
    }
    if (payload.type === 'chat_voice_scan_complete') {
      if (payload.chatId !== activeChat?.id) return
      scanning = false
      scanButton.textContent = 'Scan'
      scanButton.disabled = false
      setStatus(payload.cardParserFallback
        ? 'Card parsing was unavailable; the primary card character was saved.'
        : 'Scan complete. Character-card cast saved.', 'saved')
      return
    }
    if (payload.type !== 'chat_voice_state') return

    const incomingChatId = payload.chat?.id ?? null
    const localChatId = ctx.getActiveChat().chatId
    const pendingState = payload.requestId ? pendingStateRequests.get(payload.requestId) : undefined
    if (pendingState) {
      clearTimeout(pendingState.timer)
      pendingStateRequests.delete(payload.requestId!)
    }
    if (incomingChatId !== localChatId) {
      pendingState?.reject(new Error('The active chat changed while its voice settings were loading.'))
      return
    }
    const currentChatId = activeChat?.id ?? null
    if (incomingChatId !== currentChatId) {
      for (const pending of pendingMessageRequests.values()) {
        clearTimeout(pending.timer)
        pending.reject(new Error('The active chat changed before playback started.'))
      }
      pendingMessageRequests.clear()
      for (const pending of pendingSpeakerParseRequests.values()) {
        clearTimeout(pending.timer)
        pending.reject(new Error('The active chat changed before speaker review completed.'))
      }
      pendingSpeakerParseRequests.clear()
      for (const pending of pendingUncastRequests.values()) {
        clearTimeout(pending.timer)
        pending.reject(new Error('The active chat changed before uncast voice matching completed.'))
      }
      pendingUncastRequests.clear()
      for (const pending of pendingCommunityRequests.values()) {
        clearTimeout(pending.timer)
        pending.reject(new Error('The active chat changed before the community voice request completed.'))
      }
      pendingCommunityRequests.clear()
      for (const pending of pendingDecisionStatusRequests.values()) {
        clearTimeout(pending.timer)
        pending.reject(new Error('The active chat changed before the Decision connection check completed.'))
      }
      pendingDecisionStatusRequests.clear()
      for (const pending of pendingLlmConnectionRequests.values()) {
        clearTimeout(pending.timer)
        pending.reject(new Error('The active chat changed before LLM connections loaded.'))
      }
      pendingLlmConnectionRequests.clear()
      for (const pending of pendingTagPlacementRequests.values()) {
        clearTimeout(pending.timer)
        pending.reject(new Error('The active chat changed before vocal tag placement completed.'))
      }
      pendingTagPlacementRequests.clear()
      stopPlayback()
      flushSave()
      dirty = false
      inFlight.clear()
      scanning = false
      scanButton.textContent = 'Scan'
      renderState(payload.chat)
      pendingState?.resolve(payload.chat)
      return
    }

    if (payload.clientRevision !== undefined) {
      inFlight.delete(payload.clientRevision)
      if (payload.clientRevision !== editRevision || dirty) return
      renderState(payload.chat)
      setStatus('Saved.', 'saved')
      pendingState?.resolve(payload.chat)
      return
    }

    if (dirty || inFlight.size > 0) {
      if (activeChat && payload.chat) {
        activeChat.assistantMessageIds = payload.chat.assistantMessageIds
        activeChat.ghosts = payload.chat.ghosts
        removeExpiredGhostCards()
      }
      pendingState?.resolve(payload.chat)
      return
    }
    renderState(payload.chat)
    pendingState?.resolve(payload.chat)
  })

  const pendingSavedUserControlChecks = new Set<string>()
  const ensureSavedUserBubbleControls = () => {
    const chatId = ctx.getActiveChat().chatId
    if (!chatId) return
    for (const messageElement of hostDocument.querySelectorAll<HTMLElement>('[data-message-id]')) {
      const messageId = messageElement.dataset.messageId
      const actions = messageElement.querySelector<HTMLElement>('[data-component="BubbleActions"]')
      if (!messageId || !actions || pendingSavedUserControlChecks.has(messageId)) continue
      if (actions.querySelector('[data-chat-voice-saved-user-tts]')) continue
      const hasTtsAction = [...actions.querySelectorAll<HTMLButtonElement>('button')]
        .some(button => isExplicitTtsButton(button))
      if (hasTtsAction) continue
      pendingSavedUserControlChecks.add(messageId)
      void loadMessageForSavedAudioControl(chatId, messageId).then((message) => {
        if (!message?.is_user || !hasAnySavedAudio(message) || !messageElement.isConnected) return
        const currentActions = messageElement.querySelector<HTMLElement>('[data-component="BubbleActions"]')
        if (!currentActions || currentActions.querySelector('[data-chat-voice-saved-user-tts]')) return
        const button = hostDocument.createElement('button')
        button.type = 'button'
        button.className = currentActions.querySelector<HTMLButtonElement>('button')?.className ?? ''
        button.dataset.chatVoiceSavedUserTts = 'true'
        button.dataset.chatVoiceNativeTts = 'true'
        button.title = 'Play TTS audio'
        button.setAttribute('aria-label', 'Play TTS audio')
        button.innerHTML = PLAY_TTS_ACTION_ICON
        insertAtActionIndex(currentActions, button, preferredTtsActionIndex())
      }).catch(() => undefined).finally(() => {
        pendingSavedUserControlChecks.delete(messageId)
      })
    }
  }
  let playbackButtonsFrame: number | null = null
  const savedUserControlObserver = new hostWindow.MutationObserver(() => {
    ensureSavedUserBubbleControls()
    if ((activePlayback || autoPlayback) && playbackButtonsFrame === null) {
      playbackButtonsFrame = hostWindow.requestAnimationFrame(() => {
        playbackButtonsFrame = null
        updatePlaybackButtons()
      })
    }
  })
  savedUserControlObserver.observe(hostDocument.body, { childList: true, subtree: true })
  ensureSavedUserBubbleControls()

  const limelightGate = new ManualSegmentGate()
  let limelightVoiceMode: { active: boolean; skipNarrator: boolean; manualSegmentAdvance: boolean } | null = null
  const unsubscribeLimelightVoiceMode = ctx.events.on('limelight:voice-mode' as never, (rawPayload: unknown) => {
    const payload = rawPayload as { active?: boolean; skipNarrator?: boolean; manualSegmentAdvance?: boolean } | undefined
    limelightVoiceMode = payload?.active
      ? {
          active: true,
          skipNarrator: payload.skipNarrator !== false,
          manualSegmentAdvance: payload.manualSegmentAdvance !== false,
        }
      : null
    if (!limelightVoiceMode) {
      limelightGate.releaseAll()
    }
  })
  emitCustomVoiceEvent(ctx.events, 'limelight:voice-mode-query', {})
  const unsubscribeLimelightPlayMessage = ctx.events.on('custom_voice:play-message' as never, (rawPayload: unknown) => {
    const payload = rawPayload as LimelightPlayMessageOptions | undefined
    if (!payload?.messageId) return
    void playMessage(payload.messageId, false, true, undefined, payload)
  })
  const unsubscribeLimelightPlaySegment = ctx.events.on('custom_voice:play-segment' as never, (rawPayload: unknown) => {
    const payload = rawPayload as { messageId?: string; index?: number } | undefined
    if (!payload?.messageId || typeof payload.index !== 'number') return
    limelightGate.release(payload.messageId, payload.index)
  })

  const unsubscribeChatSwitched = ctx.events.on('CHAT_SWITCHED', (rawPayload: unknown) => {
    const switchedChatId = (rawPayload as { chatId?: string | null })?.chatId ?? null
    autoPlaybackEpoch += 1
    autoPlaybackRequests.cancelAll()
    playbackStartup.cancel()
    hostWindow.requestAnimationFrame(() => {
      if (ctx.getActiveChat().chatId === switchedChatId) refreshLocalState()
    })
  })

  const unsubscribeMessageRendered = ctx.events.on('CHARACTER_MESSAGE_RENDERED', () => {
    if (activeChat?.id === ctx.getActiveChat().chatId) refreshLocalState()
  })

  const unsubscribeGenerationEnded = ctx.events.on('GENERATION_ENDED', (payload: unknown) => {
    const event = autoplayGenerationEvent(payload, ctx.getActiveChat().chatId)
    if (!event || autoPlaybackDisposed) { appendSpeakerDebugLog('Autoplay ignored: generation was ineligible, failed, background, or not in the active chat.'); return }
    const messageKey = `${event.chatId}\u0000${event.messageId}`
    const isReroll = !!event.reroll || autoPlaybackSeenMessages.has(messageKey) || activePlayback?.messageId === event.messageId
    if (!claimAutoplayGeneration(event, autoPlaybackSeenGenerations, autoPlaybackSeenMessages)) { appendSpeakerDebugLog(`Autoplay ignored duplicate generation ${event.generationId}.`); return }
    if (!autoPlayback) { appendSpeakerDebugLog(`Autoplay ignored generation ${event.generationId}: autoplay is disabled.`); return }
    if (limelightVoiceMode?.active) { appendSpeakerDebugLog(`Autoplay handed off to Limelight for generation ${event.generationId}.`); return }
    appendSpeakerDebugLog(`Autoplay queued: generation ${event.generationId}, message ${event.messageId}, reroll=${isReroll}, delay=${autoPlaybackDelaySeconds}s.`)
    const requestKey = `${event.chatId}\u0000${event.messageId}`
    const requestSignal = autoPlaybackRequests.begin(requestKey)
    if (isReroll) {
      playbackStartup.cancelAutomaticFor(event.chatId, event.messageId)
      if (activePlayback?.messageId === event.messageId) stopPlayback()
    }
    // The generation event does not carry a swipe ID. Capture the saved
    // message immediately, before the delay or another playback can queue it.
    const snapshot = waitForAutoplayMessage(
      () => requestPlaybackMessage(event.chatId, event.messageId),
      message => !message.is_user && !!message.content.trim(),
      requestSignal,
    ).then(message => message ? autoplaySwipeSnapshot(message) : null).catch(error => {
      if (!requestSignal.aborted) appendSpeakerDebugLog(`Autoplay skipped: could not snapshot message ${event.messageId}: ${error instanceof Error ? error.message : String(error)}`)
      return null
    })
    const eventEpoch = autoPlaybackEpoch
    const deadline = Date.now() + autoPlaybackDelaySeconds * 1_000
    autoPlaybackQueue = autoPlaybackQueue.catch(() => undefined).then(async () => {
      let expectedSwipe: AutoplaySwipeSnapshot | null = null
      await waitForAutoplayWork(snapshot.then(value => { expectedSwipe = value }), requestSignal)
      if (!expectedSwipe || requestSignal.aborted) return
      if (!await waitForAutoplayDeadline(deadline, requestSignal)) { appendSpeakerDebugLog(`Autoplay cancelled: generation ${event.generationId} was superseded or disabled.`); return }
      while (activePlayback && !requestSignal.aborted && !autoPlaybackDisposed && autoPlayback && eventEpoch === autoPlaybackEpoch && ctx.getActiveChat().chatId === event.chatId) await waitForAutoplayWork(activePlayback.audibleDone, requestSignal)
      if (requestSignal.aborted || autoPlaybackDisposed || !autoPlayback || eventEpoch !== autoPlaybackEpoch || ctx.getActiveChat().chatId !== event.chatId) return
      // Refinement extensions may edit this same swipe during the configured
      // delay. Refresh its text, but refuse navigation or a replaced swipe.
      let refreshedSwipe: AutoplaySwipeSnapshot | null = null
      await waitForAutoplayWork(requestPlaybackMessage(event.chatId, event.messageId).then(message => {
        if (!message.is_user && expectedSwipe) refreshedSwipe = refreshAutoplaySwipe(message, expectedSwipe)
      }), requestSignal)
      if (!refreshedSwipe || requestSignal.aborted) {
        appendSpeakerDebugLog(`Autoplay skipped: message ${event.messageId} is no longer on the generated swipe.`)
        return
      }
      await waitForAutoplayWork(playMessage(event.messageId, false, true, refreshedSwipe), requestSignal)
    }).catch(error => { if (!autoPlaybackDisposed && !requestSignal.aborted) setStatus(error instanceof Error ? error.message : 'Automatic playback failed.', 'error') })
      .finally(() => autoPlaybackRequests.finish(requestKey, requestSignal))
  })

  const unsubscribeActivate = tab.onActivate(() => {
    void loadConnections()
    void ensureQuotationRouting().catch(() => undefined)
    refreshLocalState()
  })

  void loadConnections()
  void ensureQuotationRouting().catch(() => undefined)
  refreshLocalState()

  return () => {
    soundLibraryDisposed = true
    soundPreviewCache.clear()
    stopSoundPreview()
    for (const pending of pendingSoundLibrary.values()) { clearTimeout(pending.timer); pending.reject(new Error('Chat Voice was closed.')) }
    pendingSoundLibrary.clear()
    autoPlaybackDisposed = true
    autoPlaybackRequests.cancelAll()
    playbackStartup.cancel()
    hostDocument.removeEventListener('pointerdown', closeFavoritePickerOnOutsideClick)
    hostDocument.removeEventListener('keydown', closeFavoritePickerOnEscape)
    stopVoicePreview()
    stopPlayback()
    cancelBackgroundPlaybackWork(backgroundSynthesisControllers, backgroundSynthesisByMessage)
    flushSave()
    if (saveTimer) clearTimeout(saveTimer)
    unsubscribeActivate()
    limelightGate.releaseAll()
    limelightVoiceMode = null
    unsubscribeLimelightVoiceMode()
    unsubscribeLimelightPlayMessage()
    unsubscribeLimelightPlaySegment()
    unsubscribeChatSwitched()
    unsubscribeMessageRendered()
    unsubscribeGenerationEnded()
    unsubscribeBackend()
    for (const input of characterInputs.values()) input.destroy()
    for (const { input } of ghostVoiceEditors.values()) input.destroy()
    for (const pending of pendingMessageRequests.values()) {
      clearTimeout(pending.timer)
      pending.reject(new Error('Chat Voice was closed.'))
    }
    pendingMessageRequests.clear()
    for (const pending of pendingSpeakerParseRequests.values()) {
      clearTimeout(pending.timer)
      pending.reject(new Error('Chat Voice was closed.'))
    }
    pendingSpeakerParseRequests.clear()
    for (const pending of pendingUncastRequests.values()) {
      clearTimeout(pending.timer)
      pending.reject(new Error('Chat Voice was closed.'))
    }
    pendingUncastRequests.clear()
    for (const pending of pendingCommunityRequests.values()) {
      clearTimeout(pending.timer)
      pending.reject(new Error('Chat Voice was closed.'))
    }
    pendingCommunityRequests.clear()
    for (const pending of pendingAutoCast.values()) { clearTimeout(pending.timer); pending.resolve({ assignments: {}, diagnostics: [] }) }
    pendingAutoCast.clear()
    for (const pending of pendingDecisionStatusRequests.values()) {
      clearTimeout(pending.timer)
      pending.reject(new Error('Chat Voice was closed.'))
    }
    pendingDecisionStatusRequests.clear()
    for (const pending of pendingLlmConnectionRequests.values()) {
      clearTimeout(pending.timer)
      pending.reject(new Error('Chat Voice was closed.'))
    }
    pendingLlmConnectionRequests.clear()
    for (const pending of pendingTagPlacementRequests.values()) {
      clearTimeout(pending.timer)
      pending.reject(new Error('Chat Voice was closed.'))
    }
    pendingTagPlacementRequests.clear()
    for (const pending of pendingStateRequests.values()) {
      clearTimeout(pending.timer)
      pending.reject(new Error('Chat Voice was closed.'))
    }
    pendingStateRequests.clear()
    connectionPicker.destroy()
    narratorInput.destroy()
    userVoiceInput.destroy()
    lumiaOocInput.destroy()
    narratorDefaultToggle.removeEventListener('change', onNarratorDefaultChange)
    userDefaultToggle.removeEventListener('change', onUserDefaultChange)
    lumiaOocDefaultToggle.removeEventListener('change', onLumiaOocDefaultChange)
    if (narratorGlobalSaveTimer) {
      clearTimeout(narratorGlobalSaveTimer)
      void saveDefaultRoleVoice('narrator', defaultNarratorVoice)
    }
    if (userGlobalSaveTimer) {
      clearTimeout(userGlobalSaveTimer)
      void saveDefaultRoleVoice('user', defaultUserVoice)
    }
    if (lumiaOocVoiceSaveTimer) { clearTimeout(lumiaOocVoiceSaveTimer); void saveLumiaOocVoice(lumiaOocVoice) }
    if (skippedTrackerTagsSaveTimer) {
      clearTimeout(skippedTrackerTagsSaveTimer)
      void saveSkippedTrackerTagsPreference(skippedTrackerTags)
    }
    if (explicitSpeakerTagsSaveTimer) { clearTimeout(explicitSpeakerTagsSaveTimer); void saveExplicitSpeakerTags(explicitSpeakerTags) }
    if (customSpeechMarkingsSaveTimer) { clearTimeout(customSpeechMarkingsSaveTimer); void saveCustomSpeechMarkings(customSpeechMarkings) }
    if (pronunciationSaveTimer) { clearTimeout(pronunciationSaveTimer); void savePronunciationRules(pronunciationRules) }
    if (llmSettingsSaveTimer) {
      clearTimeout(llmSettingsSaveTimer)
      void saveLlmParsingPreferences(speakerParsingMode)
      void saveTtsTagPreferences(ttsTagStyle, ttsTagPlacement, tagLlmConnectionId, tagLlmModel)
    }
    if (advancedSettingsSaveTimer) {
      clearTimeout(advancedSettingsSaveTimer)
      void saveAdvancedPlaybackPreferences(
        playbackBufferSegments,
        concurrentGenerationLimit,
        rateLimitWaitSeconds,
        speakerAssignmentDebug,
        ghostVoiceLifetime,
        autoVoiceCasting,
        autoPlayback,
        autoPlaybackDelaySeconds,
        speakerLookback,
        skipNarration,
        autoVoiceCastingPool,
        reductionComponents,
      )
    }
    skippedTrackerTagsInput.destroy()
    explicitSpeakerTagsInput.destroy()
    customSpeechMarkingsInput.destroy()
    pronunciationInput.destroy()
    speakerParsingPicker.destroy()
    ttsTagPicker.destroy()
    ttsTagPlacementPicker.destroy()
    tagLlmConnectionPicker.destroy()
    tagLlmModelInput.destroy()
    playbackBufferInput.removeEventListener('change', onPlaybackBufferInput)
    concurrentGenerationInput.removeEventListener('change', onConcurrentGenerationInput)
    rateLimitWaitInput.removeEventListener('change', onRateLimitWaitInput)
    autoPlaybackDelayInput.removeEventListener('change', onAutoPlaybackDelayInput)
    ghostLifetimeInput.removeEventListener('change', onGhostLifetimeInput)
    speakerLookbackInput.removeEventListener('change', onSpeakerLookbackInput)
    speakerDebugToggle.removeEventListener('change', onSpeakerDebugChanged)
    skipNarrationToggle.removeEventListener('change', onSkipNarrationChanged)
    autoPlaybackToggle.removeEventListener('change', onAutoPlaybackChanged)
    addNpcInput.destroy()
    addNpcButton.removeEventListener('click', onAddNpc)
    addNpcInputSlot.removeEventListener('keydown', onAddNpcKeyDown)
    scanButton.removeEventListener('click', scanMessages)
    saveAudioToggle.removeEventListener('change', onSaveAudioChanged)
    saveAudioLimitInput.removeEventListener('change', onSaveAudioLimitChanged)
    hostWindow.removeEventListener('contextmenu', onNativeContextMenu, true)
    hostWindow.removeEventListener('click', onNativeTtsClick, true)
    hostWindow.removeEventListener('pointerdown', onPlaybackPointerDown, true)
    hostWindow.removeEventListener('pointermove', onPlaybackPointerMove, true)
    hostWindow.removeEventListener('pointerup', onPlaybackPointerUp, true)
    hostWindow.removeEventListener('pointercancel', onPlaybackPointerCancel, true)
    hostWindow.removeEventListener('blur', onPlaybackPointerCancel)
    autoplayLongPress.cancel()
    savedUserControlObserver.disconnect()
    if (playbackButtonsFrame !== null) hostWindow.cancelAnimationFrame(playbackButtonsFrame)
    restoreNativePlaybackButtons()
    syncAutoplayIndicators(hostDocument.querySelectorAll<HTMLButtonElement>('button'), false, nativeTtsMessageId)
    autoplayIndicatorStyle.remove()
    tab.destroy()
    removeStyle()
  }
}

import type { FavoriteSound } from './sound-library'
import { DEFAULT_MAX_TTS_SEGMENT_CHARS, isSpokenTitlePeriod, stripTtsTags, type VoicePlanSegment } from './core'

export interface SoundSceneCue {
  kind: 'event' | 'ambience'
  action: 'play' | 'stop' | 'scene'
  assetId?: string
  anchor: string
  position: 'before' | 'after'
  offset: number
}

export interface MissingSoundSuggestion {
  kind: 'event' | 'ambience'
  query: string
  anchor: string
}

/** Only expose short, grounded search suggestions; never turn model output into a URL. */
export function parseMissingSoundSuggestions(raw: string, message: string): MissingSoundSuggestion[] {
  const cleaned = raw.trim().replace(/^```(?:json)?\s*/iu, '').replace(/\s*```$/u, '')
  let parsed: unknown
  try { parsed = JSON.parse(cleaned) } catch { return [] }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray((parsed as { missing?: unknown }).missing)) return []
  const result: MissingSoundSuggestion[] = []
  const seen = new Set<string>()
  for (const value of (parsed as { missing: unknown[] }).missing.slice(0, 12)) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue
    const item = value as Record<string, unknown>
    if ((item.kind !== 'event' && item.kind !== 'ambience') || typeof item.query !== 'string' || typeof item.anchor !== 'string') continue
    const query = item.query.trim().replace(/\s+/gu, ' ')
    if (query.length < 3 || query.length > 60 || !/^[\p{L}\p{N} '\-]+$/u.test(query) || /https?|www/iu.test(query)) continue
    if (item.anchor.length < 3 || item.anchor.length > 200 || !message.includes(item.anchor) || message.indexOf(item.anchor) !== message.lastIndexOf(item.anchor)) continue
    const key = `${item.kind}:${query.toLocaleLowerCase()}`
    if (seen.has(key)) continue
    seen.add(key); result.push({ kind: item.kind, query, anchor: item.anchor })
    if (result.length >= 4) break
  }
  return result
}

export interface SoundSceneSegment {
  start: number
  end: number
}

/** Align speech against source words, not generated vocal directions. */
export function soundAlignmentText(segment: VoicePlanSegment): string {
  if (segment.originalSpeech === undefined) return stripTtsTags(segment.text)
  const source = segment.originalSpeech
  return segment.text.replace(/\[[^\]\r\n]{1,255}\]|<[^>\r\n]{1,255}>/gu, token => source.includes(token) ? token : '')
}

/** A short opening excerpt, ending at a sentence boundary where practical. */
export function soundOpeningExcerpt(message: string, maxChars = 420): string {
  if (message.length <= maxChars) return message
  const prefix = message.slice(0, maxChars)
  const breaks = [...prefix.matchAll(/[.!?](?=\s|$)/gu)].map(match => (match.index ?? 0) + 1)
  const end = [...breaks].reverse().find(index => index >= 160)
  if (end) return message.slice(0, end)
  const space = prefix.lastIndexOf(' ')
  return message.slice(0, space >= 160 ? space : maxChars)
}

/** Suppress a missing-sound lookup only when an overlapping cue has matching asset metadata. */
export function missingSoundAlreadyCovered(suggestion: MissingSoundSuggestion, cues: readonly SoundSceneCue[], assets: readonly FavoriteSound[], message: string): boolean {
  const offset = message.indexOf(suggestion.anchor)
  if (offset < 0) return false
  const terms = (text: string) => (text.toLocaleLowerCase().match(/[\p{L}\p{N}]{4,}/gu) ?? []).map(word => word.replace(/(?:ing|es|s)$/u, ''))
  const query = new Set(terms(suggestion.query))
  if (!query.size) return false
  return cues.some(cue => {
    if (cue.kind !== suggestion.kind || cue.action !== 'play' || cue.offset >= offset + suggestion.anchor.length || offset >= cue.offset + cue.anchor.length) return false
    const asset = assets.find(item => item.id === cue.assetId && item.kind === suggestion.kind)
    return !!asset && terms([asset.name, asset.description, ...asset.tags].join(' ')).some(term => query.has(term))
  })
}

/** Merge an early opening plan with the full plan without replaying shared cues. */
export function mergeOpeningSoundCues(opening: readonly SoundSceneCue[], full: readonly SoundSceneCue[], segments: readonly (SoundSceneSegment | null)[], messageLength: number, lastBoundary: number): SoundSceneCue[] {
  if (!opening.length) return [...full]
  const all = [...opening, ...full]
  const mapped = segments.length ? mapSoundCueBoundaries(all, segments, messageLength) : []
  const boundaries = new Map(mapped.map(item => [item.cue, item.boundary]))
  const overlap = (left: SoundSceneCue, right: SoundSceneCue) => left.offset < right.offset + right.anchor.length && right.offset < left.offset + left.anchor.length
  const sameLocation = (left: SoundSceneCue, right: SoundSceneCue) => {
    // Distinct ambience assets can overlap intentionally in one scene.
    if (left.kind === 'ambience' && (left.action === 'play' || left.action === 'stop') && left.assetId !== right.assetId) return false
    const a = boundaries.get(left); const b = boundaries.get(right)
    if (overlap(left, right)) return true
    // Different events can share a coarse clip boundary; do not collapse them
    // merely because they map to the same place.
    return a !== undefined && b !== undefined && a === b && !!left.assetId && left.assetId === right.assetId && Math.abs(left.offset - right.offset) <= 100
  }
  const keepOpening = opening.filter(cue => !full.some(candidate => candidate.kind === cue.kind && candidate.action === cue.action && sameLocation(cue, candidate)
    && !(cue.kind === 'event' && cue.action === 'play' && cue.assetId !== candidate.assetId)
    && (boundaries.get(cue) ?? Infinity) > lastBoundary))
  const keepFull = full.filter(cue => {
    return !keepOpening.some(candidate => candidate.kind === cue.kind && candidate.action === cue.action && sameLocation(candidate, cue))
  })
  return [...keepOpening, ...keepFull].sort((a, b) => a.offset - b.offset)
}

/** Add natural narration boundaries without changing dialogue or vocal-tag jobs. */
export function splitNarrationForSoundEvents(
  segments: readonly VoicePlanSegment[],
  options?: { eventSounds: readonly FavoriteSound[]; cues?: readonly SoundSceneCue[]; maxJobs?: number; tightBudget?: boolean },
): VoicePlanSegment[] {
  const result: VoicePlanSegment[] = []
  const groupIds: number[] = []
  const ignored = new Set(['the', 'and', 'sound', 'audio', 'with', 'from', 'this', 'that', 'short', 'effect', 'recording', 'mp3', 'wav'])
  const wordForms = (text: string) => (text.toLocaleLowerCase().match(/[\p{L}]{4,}/gu) ?? [])
    .map(word => word.endsWith('s') && word.length > 4 ? word.slice(0, -1) : word)
    .filter(word => !ignored.has(word))
  const eventTerms = new Set((options?.eventSounds ?? []).filter(sound => sound.kind === 'event')
    .flatMap(sound => wordForms([sound.name, ...sound.tags].join(' '))))
  const soundTerms = new Set((options?.eventSounds ?? [])
    .flatMap(sound => wordForms([sound.name, ...sound.tags].join(' '))))
  // Keep an action boundary even before the asynchronous planner confirms it.
  // The generic fallback covers common events when library metadata is not ready.
  const likelyEvent = (text: string) => wordForms(text).some(word => eventTerms.has(word))
    || /\b(?:open(?:s|ed|ing)?|clos(?:e|es|ed|ing)|slam(?:s|med|ming)?|knock(?:s|ed|ing)?|footsteps?|steps?|rings?|rang|rang out|crash(?:es|ed|ing)?|shatter(?:s|ed|ing)?|stop(?:s|ped)?|turn(?:s|ed)?[^.!?]{0,80}\boff|switch(?:es|ed)?[^.!?]{0,80}\boff)\b/iu.test(text)
  const confirmedBoundary = (left: string, right: string) => (options?.cues ?? []).some(cue =>
    (cue.position === 'after' && left.includes(cue.anchor)) || (cue.position === 'before' && right.includes(cue.anchor)))
  for (const [group, segment] of segments.entries()) {
    if (segment.originalSpeech !== undefined || segment.tagId || /[\[\]<>]/u.test(segment.text)) { result.push(segment); groupIds.push(group); continue }
    // Keep abbreviations and decimals intact without suppressing later boundaries.
    const fragments: string[] = []
    let fragmentStart = 0
    for (const match of segment.text.matchAll(/[,;.!?]+["'”’)]*/gu)) {
      const index = match.index
      if (isSpokenTitlePeriod(segment.text, index) || (match[0] === '.' && /\d/u.test(segment.text[index - 1] ?? '') && /\d/u.test(segment.text[index + 1] ?? ''))) continue
      if (match[0] === '.' && /(?:^|[^\p{L}])(?:vs|etc)\.$/iu.test(segment.text.slice(0, index + 1))) continue
      fragments.push(segment.text.slice(fragmentStart, index + match[0].length).trim())
      fragmentStart = index + match[0].length
    }
    fragments.push(segment.text.slice(fragmentStart).trim())
    const parts: string[] = []
    let pending = ''
    for (const fragment of fragments) {
      pending = pending ? `${pending} ${fragment}` : fragment
      if (pending.length >= 8) { parts.push(pending); pending = '' }
    }
    if (pending) {
      if (parts.length) parts[parts.length - 1] += ` ${pending}`
      else parts.push(pending)
    }
    // Commas are useful near an event, but splitting every comma can exhaust
    // the TTS request window. Keep sentence boundaries and any known cue edge.
    // Without metadata, preserve known cue edges but avoid speculative comma
    // splits; an unavailable library must not defeat the request budget.
    if (options) {
      for (let i = 0; i < parts.length - 1;) {
        const left = parts[i]
        const right = parts[i + 1]
        const commaBoundary = /[,;]["'”’)]*$/u.test(left)
        const eventNearby = likelyEvent(left)
        const knownCueEdge = (options.cues ?? []).some(cue => cue.kind === 'event' && cue.action === 'play'
          && ((cue.position === 'after' && left.includes(cue.anchor)) || (cue.position === 'before' && right.includes(cue.anchor))))
        if (commaBoundary && !eventNearby && !knownCueEdge) parts.splice(i, 2, `${left} ${right}`)
        else i++
      }
    }
    // Keep the request count bounded without giving up every useful boundary.
    while (parts.length > 12) {
      let shortest = -1
      for (let i = 0; i < parts.length - 1; i++) {
        if (options && (likelyEvent(parts[i]) || confirmedBoundary(parts[i], parts[i + 1]))) continue
        if (shortest < 0 || parts[i].length + parts[i + 1].length < parts[shortest].length + parts[shortest + 1].length) shortest = i
      }
      if (shortest < 0) break
      parts.splice(shortest, 2, `${parts[shortest]} ${parts[shortest + 1]}`)
    }
    if (parts.length < 2) { result.push(segment); groupIds.push(group) }
    else for (const text of parts) { result.push({ ...segment, text }); groupIds.push(group) }
  }
  const maxJobs = options?.maxJobs
  if (Number.isSafeInteger(maxJobs) && maxJobs! > 0 && options) {
    while (result.length > maxJobs!) {
      let selected = -1
      let bestLength = Infinity
      for (let i = 0; i < result.length - 1; i++) {
        const left = result[i]; const right = result[i + 1]
        if (groupIds[i] !== groupIds[i + 1] || left.originalSpeech !== undefined || right.originalSpeech !== undefined || left.tagId || right.tagId || left.voice !== right.voice) continue
        const length = left.text.length + 1 + right.text.length
        if (length > DEFAULT_MAX_TTS_SEGMENT_CHARS) continue
        // Only remove boundaries with no known or likely event/ambience cue.
        const knownCue = confirmedBoundary(left.text, right.text)
        if (knownCue || likelyEvent(left.text) || (!options.tightBudget && (wordForms(left.text).some(word => soundTerms.has(word)) || wordForms(right.text).some(word => soundTerms.has(word))))) continue
        if (length < bestLength) { selected = i; bestLength = length }
      }
      if (selected < 0) break
      result[selected] = { ...result[selected], text: `${result[selected].text} ${result[selected + 1].text}` }
      result.splice(selected + 1, 1); groupIds.splice(selected + 1, 1)
    }
  }
  return result
}

/** Small deterministic shortlist for speculative local reads, never a cue decision. */
export function shortlistSoundAssets(message: string, favorites: readonly FavoriteSound[], limit = 8, kinds: readonly FavoriteSound['kind'][] = ['event', 'ambience']): FavoriteSound[] {
  const words = new Set((message.toLocaleLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []))
  return favorites.filter(sound => kinds.includes(sound.kind)).map((sound, order) => {
    const terms = new Set(([sound.name, sound.description, ...sound.tags].join(' ').toLocaleLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []))
    let score = 0
    for (const term of terms) if (words.has(term)) score++
    return { sound, score, order }
  }).filter(item => item.score > 0).sort((a, b) => b.score - a.score || a.order - b.order)
    .slice(0, Math.max(0, Math.min(8, Math.floor(limit)))).map(item => item.sound)
}

/** A narrow, uniquely grounded opening ambience hint; never infer from dialogue. */
export function localOpeningAmbience(message: string, favorites: readonly FavoriteSound[]): SoundSceneCue | null {
  const opening = message.split(/\n\s*\n/u, 1)[0]?.split(/[.!?\n]/u, 1)[0] ?? ''
  if (!opening || opening.length > 300 || /["“”‘’]/u.test(opening)
    || /\b(?:not|no|never|without|silent|quiet|stopped|stops|ceased|imagined|remembered|remember|would|could|might|if|before|until|once|yesterday|formerly)\b/iu.test(opening)
    || !/\b(?:flows?|flowing|murmurs?|murmuring|babbles?|bubbling|rushes|rushing|hums?|humming|rains?|raining|chirps?|chirping|buzzes|buzzing|roars?|roaring|rustles?|rustling|crackles?|crackling)\b/iu.test(opening)) return null
  const matches: Array<{ sound: FavoriteSound; anchor: string; offset: number }> = []
  for (const sound of favorites) {
    if (sound.kind !== 'ambience') continue
    for (const tag of sound.tags) {
      const term = tag.trim()
      if (term.length < 4 || term.length > 40 || !/^[\p{L}\p{N}]+(?:[ -][\p{L}\p{N}]+)*$/u.test(term)) continue
      const escaped = term.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
      const match = new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, 'iu').exec(opening)
      if (!match || message.indexOf(match[0]) !== message.lastIndexOf(match[0])) continue
      matches.push({ sound, anchor: match[0], offset: match.index }); break
    }
  }
  if (matches.length !== 1) return null
  const { sound, anchor, offset } = matches[0]
  return { kind: 'ambience', action: 'play', assetId: sound.id, anchor, offset, position: 'before' }
}

/** Limit large model prompts while retaining unmatched examples from each category. */
export function shortlistSoundPlannerAssets(message: string, favorites: readonly FavoriteSound[], limit = 32): FavoriteSound[] {
  const cap = Math.max(1, Math.min(32, Math.floor(limit)))
  if (favorites.length <= cap) return [...favorites]
  const words = new Set((message.toLocaleLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []))
  const ranked = favorites.map((sound, order) => {
    const terms = new Set(([sound.name, sound.description, ...sound.tags].join(' ').toLocaleLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []))
    let score = 0
    for (const term of terms) if (words.has(term)) score++
    return { sound, order, score }
  }).sort((a, b) => b.score - a.score || a.order - b.order)
  const reserve = Math.min(8, Math.max(2, Math.floor(cap / 4)))
  const result = ranked.filter(item => item.score > 0).slice(0, Math.max(0, cap - reserve)).map(item => item.sound)
  const selected = new Set(result.map(sound => sound.id))
  const remaining = ranked.filter(item => !selected.has(item.sound.id))
  for (const kind of ['event', 'ambience'] as const) {
    const candidate = remaining.find(item => item.sound.kind === kind && !selected.has(item.sound.id))
    if (candidate && result.length < cap) { result.push(candidate.sound); selected.add(candidate.sound.id) }
  }
  for (const item of remaining) {
    if (result.length >= cap) break
    if (!selected.has(item.sound.id)) { result.push(item.sound); selected.add(item.sound.id) }
  }
  return result
}

/** Find the latest ambience instruction already reached, even if its asset was late. */
export function ambienceInstructionAtBoundary(
  mapped: readonly { cue: SoundSceneCue; boundary: number }[], boundary: number,
): { key: string; assetId: string; boundary: number } | null {
  let latest: { cue: SoundSceneCue; boundary: number; index: number } | null = null
  mapped.forEach((item, index) => {
    if (item.cue.kind !== 'ambience' || item.boundary > boundary) return
    if (!latest || item.boundary > latest.boundary || (item.boundary === latest.boundary && index > latest.index)) latest = { ...item, index }
  })
  const instruction = latest as { cue: SoundSceneCue; boundary: number; index: number } | null
  if (!instruction || instruction.cue.action !== 'play' || !instruction.cue.assetId) return null
  return { key: `${instruction.cue.offset}:${instruction.cue.position}:${instruction.cue.assetId}`, assetId: instruction.cue.assetId, boundary: instruction.boundary }
}

export const MAX_SCENE_AMBIENCE = 5

/** A conservative lexical gate: uncertain scene shifts retain existing ambience. */
export function isClearSceneChangeAnchor(anchor: string): boolean {
  return /\b(?:the next (?:morning|afternoon|evening|night|day|week)|(?:hours?|days?|weeks?|months?|years?) later|later (?:that|the next) (?:morning|afternoon|evening|night|day)|meanwhile|back at|elsewhere|scene (?:changes|shifts|cuts)|(?:arrived|arrives) at|(?:entered|enters) (?:the|a|an) |(?:stepped|steps|walked|walks) (?:outside|inside)|(?:left|leaves) (?:the|a|an) (?:room|house|building|cabin|restaurant|shop|street|park|office|station))\b/iu.test(anchor)
}

function isNarratedSceneAnchor(message: string, offset: number): boolean {
  let quote: 'straight' | 'curly' | null = null
  for (let index = 0; index < offset; index++) {
    const char = message[index]
    if (char === '\n' && message[index + 1] === '\n') quote = null
    else if (char === '“' && !quote) quote = 'curly'
    else if (char === '”' && quote === 'curly') quote = null
    else if (char === '"' && message[index - 1] !== '\\' && (!quote || quote === 'straight')) quote = quote ? null : 'straight'
  }
  return quote === null
}

/**
 * Narrated actions that end a continuous sound. "turn/shut/click … off" needs
 * the trailing particle; the rest are verbs of their own.
 */
const AMBIENCE_STOP_ACTION = /(?:\b(?:turn(?:s|ed)?|switch(?:es|ed)?|shut(?:s)?|click(?:s|ed)?|cut(?:s)?)\b[^.!?]{0,80}\boff\b|\b(?:stop(?:s|ped)?|ceas(?:es|ed)|halt(?:s|ed)?|falls? silent|fell silent|go(?:es)? quiet|went quiet|dies? (?:down|out|away)|died (?:down|out|away)|fad(?:es|ed) (?:out|away)|wind(?:s|ed)? down|let(?:s)? up|trails? off|trailed off)\b)/iu

/** The word in that action that marks the stop, used to locate its clause. */
const AMBIENCE_STOP_WORD = /\b(?:off|stop(?:s|ped)?|ceas(?:es|ed)|halt(?:s|ed)?|silent|quiet|die(?:s|d)?|fad(?:es|ed)?|wind(?:s|ed)?|trail(?:s|ed)?)\b/giu

/**
 * The comma-delimited span around a narrated off-action ("…shuts the water off
 * too hard,"). Anchoring this clause instead of the whole sentence lets the stop
 * line up with the single rendered clip that speaks it.
 */
function offActionClause(sentence: string): { anchor: string; start: number } | null {
  const matches = [...sentence.matchAll(AMBIENCE_STOP_WORD)]
  const action = matches[matches.length - 1]
  if (!action || action.index === undefined) return null
  const actionEnd = action.index + action[0].length
  const separators = [...sentence.matchAll(/[,;—–]/gu)].map(match => match.index ?? 0)
  const preceding = separators.filter(index => index < action.index!).pop()
  const following = separators.find(index => index >= actionEnd)
  const start = preceding === undefined ? 0 : preceding + 1
  const stop = following === undefined ? sentence.length : following + 1
  const anchor = sentence.slice(start, stop).trim()
  if (anchor.length < 3 || anchor.length >= sentence.length) return null
  return { anchor, start: sentence.indexOf(anchor, start) }
}

/** Infer a targeted stop only for an explicit narrated action and one matching active asset. */
export function addExplicitAmbienceStops(
  message: string,
  cues: readonly SoundSceneCue[],
  names: ReadonlyMap<string, string>,
): SoundSceneCue[] {
  const aliases = [
    ['tap', 'faucet'], ['rain', 'rainfall', 'rainstorm'], ['wind', 'windstorm'],
    ['music', 'piano', 'song', 'radio'], ['fan', 'ventilator'], ['engine', 'motor'],
    ['fire', 'fireplace', 'campfire'], ['clock', 'ticking'], ['water', 'stream', 'creek', 'brook'],
  ]
  const words = (value: string) => new Set((value.toLocaleLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []))
  const additions: SoundSceneCue[] = []
  for (const match of message.matchAll(/[^.!?\n]+[.!?]?/gu)) {
    const anchor = match[0].trim()
    const offset = match.index + match[0].indexOf(anchor)
    if (!anchor || anchor.length > 200 || message.indexOf(anchor) !== message.lastIndexOf(anchor)
      || !isNarratedSceneAnchor(message, offset) || /[?"“”]/u.test(anchor)
      || /\b(?:not|never|didn['’]t|doesn['’]t|don['’]t|would|could|might|if|unless|before|remember(?:ed|s)?|imagin(?:ed|es))\b/iu.test(anchor)) continue
    if (!AMBIENCE_STOP_ACTION.test(anchor)) continue
    const anchorWords = words(anchor)
    const sourceTerms = new Set([...anchorWords].filter(word => word.length >= 4 && !new Set(['then', 'turns', 'turned', 'switches', 'switched', 'stops', 'stopped', 'silent', 'quiet', 'down', 'without', 'herself', 'himself', 'their', 'shuts']).has(word)))
    for (const group of aliases) if (group.some(term => anchorWords.has(term))) for (const term of group) sourceTerms.add(term)
    // Anchor the clause that carries the off-action, not the whole sentence:
    // speech is rendered clip by clip, and a stop can only line up with a clip
    // that contains its anchor. Fall back to the sentence when the clause is
    // not unique in the message.
    const clause = offActionClause(anchor)
    const stopAnchor = clause && message.indexOf(clause.anchor) === message.lastIndexOf(clause.anchor) ? clause.anchor : anchor
    const stopOffset = clause && stopAnchor === clause.anchor ? offset + clause.start : offset
    const active = new Map<string, SoundSceneCue>()
    for (const cue of [...cues, ...additions].sort((a, b) => a.offset - b.offset)) {
      if (cue.offset >= offset || cue.kind !== 'ambience') continue
      if (cue.action === 'scene') active.clear()
      else if (cue.assetId && cue.action === 'play') active.set(cue.assetId, cue)
      else if (cue.assetId && cue.action === 'stop') active.delete(cue.assetId)
    }
    const matching = [...active.keys()].filter(id => {
      const assetWords = words(names.get(id) ?? '')
      return [...sourceTerms].some(term => assetWords.has(term))
    })
    if (matching.length !== 1 || cues.some(cue => cue.kind === 'ambience' && cue.action === 'stop'
      && cue.assetId === matching[0] && cue.offset >= offset && cue.offset < offset + anchor.length)) continue
    additions.push({ kind: 'ambience', action: 'stop', assetId: matching[0], anchor: stopAnchor, offset: stopOffset, position: 'after' })
  }
  return [...cues, ...additions].sort((a, b) => a.offset - b.offset)
}

/** Repeated plays preserve a sound; only targeted stops or scene changes remove it. */
export function ambienceInstructionsAtBoundary(
  mapped: readonly { cue: SoundSceneCue; boundary: number }[], boundary: number,
): Array<{ key: string; assetId: string; boundary: number }> {
  const latest = new Map<string, { key: string; assetId: string; boundary: number }>()
  for (const { cue, boundary: at } of mapped.map((item, index) => ({ ...item, index })).sort((a, b) => a.boundary - b.boundary || a.index - b.index)) {
    if (cue.kind !== 'ambience' || at > boundary) continue
    if (cue.action === 'scene') { latest.clear(); continue }
    if (cue.action === 'stop') { if (cue.assetId) latest.delete(cue.assetId); continue }
    if (cue.assetId && !latest.has(cue.assetId)) latest.set(cue.assetId, { key: `${cue.offset}:${cue.position}:${cue.assetId}`, assetId: cue.assetId, boundary: at })
  }
  return [...latest.values()]
}

/** Scene and targeted-stop instructions determine whether a reached start remains active. */
export function ambienceStartIsRelevant(startBoundary: number, currentBoundary: number): boolean {
  return currentBoundary >= startBoundary
}

/** Insert events at voice boundaries, preserving both voice and event order. */
export function interleaveSoundEvents<T>(voices: readonly T[], events: ReadonlyMap<number, readonly T[]>): T[] {
  const result: T[] = []
  for (let index = 0; index <= voices.length; index++) {
    result.push(...(events.get(index) ?? []))
    if (index < voices.length) result.push(voices[index])
  }
  return result
}

/** Events at a reached boundary do not depend on the following voice being ready. */
export async function playBoundaryThenWaitForVoice<T, V>(events: readonly T[], play: (event: T) => Promise<void>, voice: Promise<V>): Promise<V> {
  for (const event of events) await play(event)
  return voice
}

/** Select competing cues for one batched Decision-model review. */
export function competingSoundCueIndexes(cues: readonly SoundSceneCue[]): number[] {
  const selected = new Set<number>()
  for (let i = 0; i < cues.length; i++) {
    if (cues[i].action !== 'play') continue
    for (let j = i + 1; j < cues.length; j++) {
      if (cues[j].action === 'play' && cues[i].kind === cues[j].kind
        && cues[i].offset < cues[j].offset + cues[j].anchor.length
        && cues[j].offset < cues[i].offset + cues[i].anchor.length) { selected.add(i); selected.add(j) }
    }
  }
  return [...selected]
}

/** Align unmodified clip text to its source, tolerating whitespace only.
 * Duplicate or missing text stays unaligned rather than guessing an occurrence.
 * Null entries retain clip indexes so later cue boundaries cannot shift.
 */
export function alignSoundSourceSegments(message: string, clipTexts: readonly string[]): Array<SoundSceneSegment | null> {
  const normalize = (input: string): { text: string; offsets: number[] } => {
    let text = ''
    const offsets: number[] = []
    for (let i = 0; i < input.length; i++) {
      const char = input[i]
      if (/\s/u.test(char)) {
        if (!text || text.endsWith(' ')) continue
        text += ' '; offsets.push(i)
      } else { text += char; offsets.push(i) }
    }
    if (text.endsWith(' ')) { text = text.slice(0, -1); offsets.pop() }
    return { text, offsets }
  }
  const source = normalize(message)
  const matches = clipTexts.map(clip => {
    const text = normalize(clip).text
    if (!text) return null
    const start = source.text.indexOf(text)
    if (start < 0 || source.text.lastIndexOf(text) !== start) return null
    return { start: source.offsets[start], end: source.offsets[start + text.length - 1] + 1 }
  })
  // Any overlap or out-of-order pair is ambiguous; discard both, not the clip index.
  const invalid = new Set<number>()
  for (let i = 0; i < matches.length; i++) {
    for (let j = i + 1; j < matches.length; j++) {
      if (matches[i] && matches[j] && matches[i]!.end > matches[j]!.start) {
        invalid.add(i); invalid.add(j)
      }
    }
  }
  return matches.map((match, index) => invalid.has(index) ? null : match)
}

/** Map validated source anchors to clip boundaries; never split or overlap a voice clip. */
export function mapSoundCueBoundaries(cues: readonly SoundSceneCue[], segments: readonly (SoundSceneSegment | null)[], messageLength: number, message?: string): Array<{ cue: SoundSceneCue; boundary: number; adjustment?: 'ambience-start-before-source-clip' }> {
  let lastEnd = 0
  for (const segment of segments) {
    if (!segment) continue
    if (!Number.isSafeInteger(segment.start) || !Number.isSafeInteger(segment.end)
      || segment.start < lastEnd || segment.end <= segment.start || segment.end > messageLength) throw new Error('Invalid scene segment boundaries.')
    lastEnd = segment.end
  }
  const mapped: Array<{ cue: SoundSceneCue; boundary: number; adjustment?: 'ambience-start-before-source-clip' }> = []
  for (const cue of cues) {
    const end = cue.offset + cue.anchor.length
    let index = segments.findIndex(segment => segment !== null && cue.offset >= segment.start && end <= segment.end)
    if (index < 0) {
      // Speech is rendered in clip-sized pieces, so a long anchor (usually a
      // whole sentence) can cross a clip split even though the words are
      // grounded. Align to the clip that speaks the anchor's first words
      // instead of dropping the cue: a stop inferred from "she shuts the water
      // off, flinches…" still belongs where that action is spoken. This needs
      // the source text, so a mismatched anchor is still rejected.
      const grounded = message !== undefined
        && cue.offset < message.length
        && message.slice(cue.offset, end) === cue.anchor
      if (grounded) {
        index = segments.findIndex(segment => segment !== null && cue.offset >= segment.start && cue.offset < segment.end)
        if (index < 0) {
          // The anchor starts in narration that is not rendered as a clip (for
          // example with narration audio skipped); use the next played clip.
          index = segments.findIndex(segment => segment !== null && segment.start >= cue.offset)
        }
      }
    }
    if (index < 0) continue
    // Ambience is a background layer: begin with the narration that
    // establishes it, even when the planner asks for "after". Events and
    // stop cues retain their explicit before/after boundary semantics.
    const ambienceStart = cue.kind === 'ambience' && cue.action === 'play' && cue.position === 'after'
    mapped.push({ cue, boundary: ambienceStart || cue.position === 'before' ? index : index + 1,
      ...(ambienceStart ? { adjustment: 'ambience-start-before-source-clip' as const } : {}) })
  }
  return mapped
}

/** Reject malformed or ungrounded candidates; never invent an anchor. */
export function parseSoundScenePlan(raw: string, message: string, favorites: readonly FavoriteSound[]): SoundSceneCue[] {
  const cleaned = raw.trim().replace(/^```(?:json)?\s*/iu, '').replace(/\s*```$/u, '')
  let parsed: unknown
  try { parsed = JSON.parse(cleaned) } catch { return [] }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray((parsed as { cues?: unknown }).cues)) return []
  const available = new Map(favorites.map(item => [item.id, item]))
  const result: SoundSceneCue[] = []
  const seen = new Set<string>()
  for (const value of (parsed as { cues: unknown[] }).cues.slice(0, 48)) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue
    const item = value as Record<string, unknown>
    if ((item.kind !== 'event' && item.kind !== 'ambience') || (item.action !== 'play' && item.action !== 'stop' && item.action !== 'scene')
      || (item.position !== 'before' && item.position !== 'after') || typeof item.anchor !== 'string'
      || item.anchor.length < 3 || item.anchor.length > 200) continue
    if (item.action !== 'play' && item.kind !== 'ambience') continue
    if (item.action === 'scene' && !isClearSceneChangeAnchor(item.anchor)) continue
    const offset = message.indexOf(item.anchor)
    if (offset < 0 || message.lastIndexOf(item.anchor) !== offset) continue
    if (item.action === 'scene' && !isNarratedSceneAnchor(message, offset)) continue
    const assetId = typeof item.assetId === 'string' ? item.assetId : ''
    if (item.action !== 'scene' && (!available.has(assetId) || available.get(assetId)?.kind !== item.kind)) continue
    const key = `${item.kind}\u0000${item.action}\u0000${assetId}\u0000${offset}\u0000${item.position}`
    if (seen.has(key)) continue
    seen.add(key)
    result.push({ kind: item.kind, action: item.action, ...(item.action !== 'scene' ? { assetId } : {}), anchor: item.anchor, position: item.position, offset })
    if (result.length >= 16) break
  }
  return result.sort((a, b) => a.offset - b.offset)
}

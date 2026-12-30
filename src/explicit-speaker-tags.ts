import { preparePlaybackContent, speakerAliases, stripSkippedTrackerBlocks, unconfiguredSpeakerId, type CharacterLike, type PlaybackSegment } from './core'

export const LUMIA_OOC_SPEAKER_ID = '__chat_voice_lumia_ooc__'

/** Examples specify a tag and the attribute carrying its speaker name. */
export function explicitSpeakerTagRules(settings: string): Array<{ tag: string; attribute: string }> {
  const rules: Array<{ tag: string; attribute: string }> = []
  for (const entry of settings.split(',')) {
    const match = entry.trim().match(/^<\s*([a-z][\w:.-]*)\b[^>]*>[\s\S]*:\s*([a-z][\w:.-]*)\s*$/iu)
    if (match && !rules.some(rule => rule.tag === match[1].toLowerCase())) rules.push({ tag: match[1].toLowerCase(), attribute: match[2].toLowerCase() })
  }
  return rules
}

/** Apply names only to safely aligned portions; leave unrelated segments untouched. */
export function applyExplicitSpeakerTags(content: string, skipped: string, settings: string, segments: PlaybackSegment[], speakers: CharacterLike[], speechMarkings = ''): PlaybackSegment[] {
  const rules = explicitSpeakerTagRules(settings)
  if (!rules.some(rule => rule.tag === 'lumia_ooc')) rules.push({ tag: 'lumia_ooc', attribute: 'name' })
  const raw = stripSkippedTrackerBlocks(content, skipped)
  const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
  const ranges: Array<{ start: number; end: number; id: string }> = []
  for (const { tag, attribute } of rules) {
    const pattern = new RegExp(`<${escape(tag)}\\b([^>]*)>([\\s\\S]*?)<\\s*\\/?\\s*${escape(tag)}\\s*>`, 'giu')
    for (const match of raw.matchAll(pattern)) {
      const named = match[1].match(new RegExp(`(?:^|\\s)${escape(attribute)}\\s*=\\s*(["'])(.*?)\\1`, 'iu'))
      const name = named?.[2]?.trim()
      if ((!name && tag !== 'lumia_ooc') || (name && (name.length > 64 || /[<>]/u.test(name))) || !match[2].trim()) continue
      const bodyStart = match.index! + match[0].indexOf('>') + 1
      const start = preparePlaybackContent(raw.slice(0, bodyStart), '', speechMarkings).length
      const end = preparePlaybackContent(raw.slice(0, bodyStart + match[2].length), '', speechMarkings).length
      const matches = name ? speakers.filter(speaker => speakerAliases(speaker.name).some(alias => alias.toLocaleLowerCase() === name.toLocaleLowerCase())) : []
      ranges.push({ start, end, id: !name ? LUMIA_OOC_SPEAKER_ID : matches.length === 1 ? matches[0].id : unconfiguredSpeakerId(name) })
    }
  }
  if (!ranges.length) return segments
  ranges.sort((a, b) => a.start - b.start)
  if (ranges.some((range, index) => index > 0 && range.start < ranges[index - 1].end)) throw new Error('Overlapping explicit speaker tags cannot be safely assigned.')
  const source = preparePlaybackContent(raw, '', speechMarkings)
  const output: PlaybackSegment[] = []
  let cursor = 0
  const mapped = new Set<typeof ranges[number]>()
  for (const segment of segments) {
    const pattern = new RegExp(segment.text.split(/\s+/u).filter(Boolean).map(escape).join('\\s+'), 'u')
    const found = pattern.exec(source.slice(cursor))
    if (!found || !found[0]) throw new Error('Could not safely align explicit speaker tags with playback text.')
    const start = cursor + found.index
    const end = start + found[0].length
    cursor = end
    const overlapping = ranges.filter(range => range.start < end && range.end > start)
    if (!overlapping.length) { output.push(segment); continue }
    const edges = [...new Set([start, end, ...overlapping.flatMap(range => [Math.max(start, range.start), Math.min(end, range.end)])])].sort((a, b) => a - b)
    for (let i = 0; i < edges.length - 1; i++) {
      const text = source.slice(edges[i], edges[i + 1]).trim()
      if (!text) continue
      const range = overlapping.find(item => item.start <= edges[i] && item.end >= edges[i + 1])
      if (range) mapped.add(range)
      output.push({ text, speakerId: range?.id ?? segment.speakerId, debugPath: range ? ['segment-type:speech', `resolution:explicit-name-tag (${range.id})`] : segment.debugPath })
    }
  }
  if (mapped.size !== ranges.length) throw new Error('An explicit speaker tag could not be aligned to playback.')
  return output
}

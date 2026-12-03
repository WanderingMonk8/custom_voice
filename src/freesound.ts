export interface FreesoundSearchResult {
  id: number
  name: string
  username: string
  license: string
  duration: number
  url: string
  previewUrl?: string
  tags?: string[]
}

/** A titled chime or bell recording is not generic wind ambience. */
export function hasUnrequestedChimes(query: string, name: string): boolean {
  return /\b(?:chimes?|bells?)\b/iu.test(name) && !/\b(?:chimes?|bells?)\b/iu.test(query)
}

/** Require every meaningful search term to be supported by result metadata. */
export function rankAutomaticFreesoundResults(query: string, kind: 'event' | 'ambience', results: readonly FreesoundSearchResult[]): FreesoundSearchResult[] {
  const words = (value: string) => (value.toLocaleLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
    .filter(word => word.length > 2 && !['the', 'and', 'sound', 'sounds', 'effect', 'effects', 'audio', 'ambience', 'ambient', 'background', 'recording'].includes(word))
    .map(word => word.replace(/(?:ing|ed|es|s)$/u, '').replace(/e$/u, ''))
  const requested = [...new Set(words(query))]
  if (!requested.length) return []
  return results.filter(item => {
    if (!isFreesoundImportLicense(item.license) || !safeFreesoundPreviewUrl(item.previewUrl, item.id)
      || !Number.isFinite(item.duration) || item.duration <= 0 || item.duration > (kind === 'event' ? 30 : 180)) return false
    // A wind-chime recording is not generic wind, even when its tags match.
    if (hasUnrequestedChimes(query, item.name)) return false
    const available = new Set(words(`${item.name} ${(item.tags ?? []).join(' ')}`))
    return requested.every(word => available.has(word))
  })
}

/** Recognize only explicitly supported Freesound licenses. */
export function isFreesoundCc0(license: unknown): boolean {
  if (typeof license !== 'string') return false
  return /^(?:creative commons 0|cc0|https?:\/\/creativecommons\.org\/publicdomain\/zero\/1\.0\/?$)$/iu.test(license.trim())
}

export function isFreesoundImportLicense(license: unknown): boolean {
  return isFreesoundCc0(license) || (typeof license === 'string' && /^https?:\/\/creativecommons\.org\/licenses\/by\/(?:3\.0|4\.0)\/?$/iu.test(license.trim()))
}

/** Accept only canonical Freesound MP3 previews tied to the result ID. */
export function safeFreesoundPreviewUrl(value: unknown, id: number): string | undefined {
  if (typeof value !== 'string' || !Number.isSafeInteger(id) || id < 1) return undefined
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:' || url.username || url.password || url.port || url.search || url.hash) return undefined
    const prefix = url.hostname === 'cdn.freesound.org' ? '/previews/' : url.hostname === 'freesound.org' ? '/data/previews/' : ''
    if (!prefix || !new RegExp(`^${prefix}\\d+/${id}_[0-9]+-hq\\.mp3$`, 'u').test(url.pathname)) return undefined
    return url.href
  } catch { return undefined }
}

/** Accept only bounded metadata; construct links locally, never trust remote URLs. */
export function parseFreesoundSearch(payload: unknown): FreesoundSearchResult[] {
  if (!payload || typeof payload !== 'object' || !Array.isArray((payload as { results?: unknown }).results)) throw new Error('Unexpected Freesound search response.')
  const result: FreesoundSearchResult[] = []
  for (const value of (payload as { results: unknown[] }).results.slice(0, 20)) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue
    const row = value as Record<string, unknown>
    if (!Number.isSafeInteger(row.id) || (row.id as number) < 1 || typeof row.name !== 'string' || !row.name.trim()
      || typeof row.username !== 'string' || !row.username.trim() || typeof row.license !== 'string' || !row.license.trim()
      || typeof row.duration !== 'number' || !Number.isFinite(row.duration) || row.duration < 0) continue
    const previews = row.previews && typeof row.previews === 'object' && !Array.isArray(row.previews) ? row.previews as Record<string, unknown> : {}
    const previewUrl = safeFreesoundPreviewUrl(previews['preview-hq-mp3'], row.id as number)
    const tags = Array.isArray(row.tags) ? row.tags.filter((tag): tag is string => typeof tag === 'string' && !!tag.trim()).map(tag => tag.trim().slice(0, 40)).slice(0, 20) : []
    result.push({ id: row.id as number, name: row.name.trim().slice(0, 160), username: row.username.trim().slice(0, 120), license: row.license.trim().slice(0, 300), duration: row.duration, url: `https://freesound.org/s/${row.id}/`, ...(previewUrl ? { previewUrl } : {}), ...(tags.length ? { tags } : {}) })
  }
  return result
}

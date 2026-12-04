export interface PronunciationRule {
  word: string
  replacement: string
  caseSensitive: boolean
}

/** Parse comma- or newline-separated rules; phoneme mode is explicitly opt-in. */
export function parsePronunciationRules(input: string, random: () => number = Math.random): PronunciationRule[] {
  const rules: PronunciationRule[] = []
  for (const line of input.split(/[,\r\n]+/u).slice(0, 200)) {
    const colon = line.indexOf(':')
    if (colon < 1) continue
    let word = line.slice(0, colon).trim()
    const rawReplacement = line.slice(colon + 1).trim()
    const marked = /^\(([^()]+)\)$/u.exec(word)
    if (marked) word = marked[1]
    if (!word || word.length > 200 || !rawReplacement || rawReplacement.length > 400 || /[<>\[\]]/u.test(word)) continue
    const variants = rawReplacement.split('/').map(variant => {
      const value = variant.trim()
      if (!value) return ''
      if (/^phoneme\s*:/iu.test(value)) {
        const phonemes = value.replace(/^phoneme\s*:\s*/iu, '').trim().toUpperCase().replace(/\s+/gu, ' ')
        return /^[A-Z0-2 ]+$/u.test(phonemes) ? `<|phoneme_start|>${phonemes}<|phoneme_end|>` : ''
      }
      return /[<>\[\]]/u.test(value) ? '' : value.replace(/\s*-\s*/gu, '-')
    }).filter(Boolean)
    if (!variants.length) continue
    const replacement = variants.length === 1 ? variants[0] : variants[Math.min(variants.length - 1, Math.max(0, Math.floor(random() * variants.length)))]
    rules.push({ word, replacement, caseSensitive: !!marked })
  }
  return rules.sort((a, b) => b.word.length - a.word.length)
}

/** Replace only whole terms in plain-text runs; don't touch existing markup or cues. */
export function applyPronunciationRules(text: string, rules: readonly PronunciationRule[]): string {
  if (!rules.length) return text
  const alternatives = rules.map(rule => rule.word.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')).join('|')
  const matcher = new RegExp(alternatives, 'giu')
  return text.split(/(\[[^\]\r\n]*\]|<[^>\r\n]*>)/gu).map(part => {
    if (/^(?:\[[^\]\r\n]*\]|<[^>\r\n]*>)$/u.test(part)) return part
    return part.replace(matcher, (match: string, offset: number) => {
      const before = Array.from(part.slice(0, offset)).at(-1) ?? ''
      const after = Array.from(part.slice(offset + match.length))[0] ?? ''
      if ((before && /[\p{L}\p{N}\p{M}_]/u.test(before)) || (after && /[\p{L}\p{N}\p{M}_]/u.test(after))) return match
      return rules.find(rule => rule.caseSensitive ? rule.word === match : rule.word.toLocaleLowerCase() === match.toLocaleLowerCase())?.replacement ?? match
    })
  }).join('')
}

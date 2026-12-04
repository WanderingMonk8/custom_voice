export interface PronunciationRule {
  word: string
  replacement: string
  caseSensitive: boolean
}

/** Parse one rule per line; phoneme mode is explicitly opt-in. */
export function parsePronunciationRules(input: string): PronunciationRule[] {
  const rules: PronunciationRule[] = []
  for (const line of input.split(/\r?\n/u).slice(0, 200)) {
    const colon = line.indexOf(':')
    if (colon < 1) continue
    let word = line.slice(0, colon).trim()
    let replacement = line.slice(colon + 1).trim()
    const marked = /^\(([^()]+)\)$/u.exec(word)
    if (marked) word = marked[1]
    if (!word || word.length > 200 || !replacement || replacement.length > 400 || /[<>\[\]]/u.test(word)) continue
    if (/^phoneme\s*:/iu.test(replacement)) {
      const phonemes = replacement.replace(/^phoneme\s*:\s*/iu, '').trim().toUpperCase().replace(/\s+/gu, ' ')
      if (!/^[A-Z0-2 ]+$/u.test(phonemes)) continue
      replacement = `<|phoneme_start|>${phonemes}<|phoneme_end|>`
    } else {
      if (/[<>\[\]]/u.test(replacement)) continue
      replacement = replacement.replace(/\s*-\s*/gu, '-')
    }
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

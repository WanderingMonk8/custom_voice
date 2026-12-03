import { soundAlignmentText } from './sound-scene'
import { splitLargeVoicePlanSegments, type VoicePlanSegment } from './core'

export type LateTagPlacementResult = 'applied' | 'missing-or-split' | 'dispatched' | 'changed-text' | 'authored-scope' | 'would-split'

/** Update one not-yet-dispatched speech without changing sound alignment or job boundaries. */
export function applyLateTagPlacement(
  plan: VoicePlanSegment[],
  id: string,
  text: string,
  dispatched: ReadonlySet<number>,
): LateTagPlacementResult {
  const indexes = plan.flatMap((entry, index) => entry.tagId === id ? [index] : [])
  if (indexes.length !== 1) return 'missing-or-split'
  const index = indexes[0]
  if (dispatched.has(index)) return 'dispatched'
  const current = plan[index]
  // Authored scopes were restored after splitting; do not discard them.
  if (/<(?:whisper|emphasis|soft|fast|slow|stress|forceful)>/u.test(current.text)) return 'authored-scope'
  const candidate = { ...current, text }
  if (splitLargeVoicePlanSegments([candidate]).length !== 1) return 'would-split'
  const alignment = (entry: VoicePlanSegment) => soundAlignmentText(entry).replace(/\s+/gu, ' ').trim()
  if (alignment(current) !== alignment(candidate)) return 'changed-text'
  plan[index] = candidate
  return 'applied'
}

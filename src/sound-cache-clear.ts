/** Clear only the explicitly listed cache entries, retaining a count of failures. */
export async function clearAutomaticSoundCache(
  ids: readonly string[], remove: (id: string) => Promise<unknown>,
): Promise<{ removed: number; failed: number }> {
  let removed = 0
  let failed = 0
  for (const id of new Set(ids)) {
    try { await remove(id); removed++ } catch { failed++ }
  }
  return { removed, failed }
}

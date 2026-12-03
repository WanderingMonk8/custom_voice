/** Run later batches with at most two total requests, including the opening batch. */
export async function runTagPlacementQueue<T>(
  items: readonly T[],
  opening: Promise<unknown>,
  run: (item: T, index: number) => Promise<void>,
  stopped: () => boolean,
): Promise<void> {
  let next = 0
  const worker = async () => {
    while (!stopped()) {
      const index = next++
      if (index >= items.length) return
      await run(items[index], index)
    }
  }
  await Promise.all([worker(), opening.catch(() => undefined).then(worker)])
}

/** Log only tag tokens, never the surrounding speech. */
export function vocalCueDiagnostics(text: string): string[] {
  return text.match(/\[[^\]\r\n]{1,255}\]|<\/?(?:whisper|emphasis|soft|fast|slow|stress|forceful)>/giu) ?? []
}

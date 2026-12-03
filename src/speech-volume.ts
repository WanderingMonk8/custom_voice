export function readSpeechVolume(value: unknown, fallback = 1): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : fallback
}

export function readSpeechVolumes(value: unknown): Record<string, number> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  return Object.fromEntries(Object.entries(value).filter(([key, item]) => key.length <= 600 && typeof item === 'number' && Number.isFinite(item)).map(([key, item]) => [key, readSpeechVolume(item)]))
}

export function combinedSpeechVolume(global: number, individual: number): number {
  return readSpeechVolume(global) * readSpeechVolume(individual)
}

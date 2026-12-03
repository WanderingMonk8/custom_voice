export const SPEECH_SPEED_MIN = -50
export const SPEECH_SPEED_MAX = 50

export function readSpeechSpeedOffset(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(SPEECH_SPEED_MIN, Math.min(SPEECH_SPEED_MAX, Math.round(value))) : 0
}

export function readSpeechSpeedOffsets(value: unknown): Record<string, number> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  return Object.fromEntries(Object.entries(value).filter(([key, item]) => key.length <= 600 && typeof item === 'number' && Number.isFinite(item)).map(([key, item]) => [key, readSpeechSpeedOffset(item)]))
}

export function combinedSpeechSpeed(base: number, global: number, individual: number): number {
  const safeBase = Number.isFinite(base) ? base : 1
  return Math.max(0.25, Math.min(4, safeBase * (1 + readSpeechSpeedOffset(global) / 100) * (1 + readSpeechSpeedOffset(individual) / 100)))
}

export function speechSpeedKey(chatId: string, speakerId: string): string {
  return JSON.stringify([chatId, speakerId])
}

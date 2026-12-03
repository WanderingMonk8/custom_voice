/** Metadata needed to decode a PCM WAV a frame at a time. */
export interface ProgressiveWavFormat {
  channels: 1 | 2
  sampleRate: number
  bitsPerSample: 16 | 24 | 32
  floatingPoint: boolean
  blockAlign: number
  dataOffset: number
  dataBytes: number
}

/** Preserve source position at a prefix-to-complete handoff, including an underrun. */
export function progressiveWavHandoff(prefixStart: number, prefixDuration: number, readyAt: number, fullDuration: number): { start: number; offset: number; gap: number } | null {
  if (![prefixStart, prefixDuration, readyAt, fullDuration].every(Number.isFinite)
    || prefixStart < 0 || prefixDuration <= 0 || readyAt < 0 || fullDuration <= prefixDuration) return null
  const prefixEnd = prefixStart + prefixDuration
  const start = Math.max(prefixEnd, readyAt)
  return { start, offset: prefixDuration, gap: Math.max(0, start - prefixEnd) }
}

/** Schedule only the next contiguous PCM chunk; a missed chunk uses the full-file fallback. */
export function progressiveWavChunkSchedule(expectedFrame: number, startFrame: number, frames: number, sampleRate: number, previousEnd: number, readyAt: number): { start: number; end: number; nextFrame: number; gap: number } | null {
  if (![expectedFrame, startFrame, frames, sampleRate].every(Number.isSafeInteger) || expectedFrame < 0 || startFrame !== expectedFrame
    || frames <= 0 || sampleRate < 8000 || sampleRate > 192000 || !Number.isFinite(previousEnd) || previousEnd < 0 || !Number.isFinite(readyAt) || readyAt < 0) return null
  const start = Math.max(previousEnd, readyAt)
  return { start, end: start + frames / sampleRate, nextFrame: startFrame + frames, gap: Math.max(0, start - previousEnd) }
}

export interface ProgressiveWavChunk {
  channels: Float32Array[]
  startFrame: number
  sampleRate: number
}

/** Bounded, per-playback staging for chunks decoded before their cue starts. */
export class ProgressiveWavBacklog {
  private readonly chunks = new Map<string, ProgressiveWavChunk[]>()
  private readonly blocked = new Set<string>()
  private bytes = 0
  constructor(private readonly maxBytes = 8 * 1024 * 1024) {}

  add(id: string, chunk: ProgressiveWavChunk): boolean {
    if (this.blocked.has(id) || !id || ![1, 2].includes(chunk.channels.length) || !chunk.channels[0]?.length
      || chunk.channels.some(channel => !(channel instanceof Float32Array) || channel.length !== chunk.channels[0].length)
      || !Number.isSafeInteger(chunk.startFrame) || chunk.startFrame < 0 || !Number.isSafeInteger(chunk.sampleRate)
      || chunk.sampleRate < 8000 || chunk.sampleRate > 192000) return false
    const size = chunk.channels.reduce((total, channel) => total + channel.byteLength, 0)
    if (this.bytes + size > this.maxBytes) { this.blocked.add(id); return false }
    const entries = this.chunks.get(id) ?? []
    const prior = entries[entries.length - 1]
    if (prior && (prior.sampleRate !== chunk.sampleRate || prior.startFrame + prior.channels[0].length !== chunk.startFrame)) {
      this.blocked.add(id)
      return false
    }
    entries.push(chunk)
    this.chunks.set(id, entries)
    this.bytes += size
    return true
  }

  take(id: string): ProgressiveWavChunk[] {
    const entries = this.chunks.get(id) ?? []
    this.chunks.delete(id)
    for (const chunk of entries) for (const channel of chunk.channels) this.bytes -= channel.byteLength
    return entries
  }

  clear(): void { this.chunks.clear(); this.blocked.clear(); this.bytes = 0 }
}

/**
 * Inspect a prefix of a WAV file. Return null while more header bytes are
 * needed; reject unsupported or malformed files so callers can fall back to
 * the existing complete-file decoder. Does not require the data chunk itself.
 */
export function inspectProgressiveWav(bytes: Uint8Array): ProgressiveWavFormat | null {
  if (bytes.length < 12) return null
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const id = (offset: number) => String.fromCharCode(...bytes.subarray(offset, offset + 4))
  if (id(0) !== 'RIFF' || id(8) !== 'WAVE') throw new Error('Not a RIFF WAV file.')
  const fileBytes = view.getUint32(4, true) + 8
  if (fileBytes < 12 || fileBytes > 48 * 1024 * 1024) throw new Error('Invalid WAV length.')
  let format: Omit<ProgressiveWavFormat, 'dataOffset' | 'dataBytes'> | null = null
  let offset = 12
  while (offset + 8 <= bytes.length) {
    const name = id(offset)
    const size = view.getUint32(offset + 4, true)
    const start = offset + 8
    const end = start + size
    if (end > fileBytes) throw new Error('WAV chunk exceeds file length.')
    if (name === 'data') {
      if (!format || !size || size % format.blockAlign) throw new Error('Invalid WAV data.')
      if (size / format.blockAlign / format.sampleRate > 180) throw new Error('WAV exceeds duration limit.')
      return { ...format, dataOffset: start, dataBytes: size }
    }
    if (end + (size % 2) > bytes.length) return null
    if (name === 'fmt ') {
      if (size < 16) throw new Error('Invalid WAV format.')
      const encoding = view.getUint16(start, true)
      const channels = view.getUint16(start + 2, true)
      const sampleRate = view.getUint32(start + 4, true)
      const blockAlign = view.getUint16(start + 12, true)
      const bits = view.getUint16(start + 14, true)
      if ((encoding !== 1 && encoding !== 3) || (channels !== 1 && channels !== 2)
        || sampleRate < 8000 || sampleRate > 192000 || ![16, 24, 32].includes(bits)
        || (encoding === 3 && bits !== 32) || blockAlign !== channels * bits / 8) throw new Error('Unsupported WAV format.')
      format = { channels, sampleRate, bitsPerSample: bits as 16 | 24 | 32, floatingPoint: encoding === 3, blockAlign }
    }
    offset = end + (size % 2)
  }
  if (offset + 8 > fileBytes) throw new Error('WAV data chunk is missing.')
  return null
}

/** Decode complete, frame-aligned PCM bytes without retaining earlier chunks. */
export function decodeProgressiveWavFrames(bytes: Uint8Array, format: ProgressiveWavFormat): Float32Array[] {
  if (!bytes.length || bytes.length % format.blockAlign) throw new Error('Incomplete WAV frame.')
  const frames = bytes.length / format.blockAlign
  const result = Array.from({ length: format.channels }, () => new Float32Array(frames))
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const width = format.bitsPerSample / 8
  for (let frame = 0; frame < frames; frame++) for (let channel = 0; channel < format.channels; channel++) {
    const at = frame * format.blockAlign + channel * width
    let value: number
    if (format.floatingPoint) value = view.getFloat32(at, true)
    else if (width === 2) value = view.getInt16(at, true) / 32768
    else if (width === 3) value = ((view.getUint8(at) | (view.getUint8(at + 1) << 8) | (view.getInt8(at + 2) << 16)) / 8388608)
    else value = view.getInt32(at, true) / 2147483648
    if (!Number.isFinite(value)) throw new Error('Invalid WAV sample.')
    result[channel][frame] = Math.max(-1, Math.min(1, value))
  }
  return result
}

/** Decode newly received frame-aligned data from an increasing file prefix. */
export class ProgressiveWavDecoder {
  private format: ProgressiveWavFormat | null = null
  private decodedBytes = 0
  private receivedBytes = 0

  constructor(
    private readonly totalBytes: number,
    private readonly onFormat: (format: ProgressiveWavFormat) => void,
    private readonly onFrames: (channels: Float32Array[], startFrame: number) => void,
  ) {}

  push(prefix: Uint8Array): void {
    if (prefix.length < this.receivedBytes || prefix.length > this.totalBytes) throw new Error('Invalid progressive WAV prefix.')
    this.receivedBytes = prefix.length
    if (!this.format) {
      const format = inspectProgressiveWav(prefix)
      if (!format) return
      if (format.dataOffset + format.dataBytes > this.totalBytes) throw new Error('Truncated WAV data.')
      this.onFormat(format)
      this.format = format
    }
    const format = this.format
    const available = Math.max(0, Math.min(format.dataBytes, prefix.length - format.dataOffset))
    const aligned = available - available % format.blockAlign
    if (aligned > this.decodedBytes) {
      const start = format.dataOffset + this.decodedBytes
      const channels = decodeProgressiveWavFrames(prefix.subarray(start, format.dataOffset + aligned), format)
      this.onFrames(channels, this.decodedBytes / format.blockAlign)
      this.decodedBytes = aligned
    }
  }

  finish(): void {
    if (this.receivedBytes !== this.totalBytes || !this.format || this.decodedBytes !== this.format.dataBytes) {
      throw new Error('Incomplete progressive WAV download.')
    }
  }
}

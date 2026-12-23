/**
 * Optional event bridge helpers for Limelight (`limelight` Spindle extension).
 * Provides:
 * - Web Audio `AnalyserNode` RMS sampling at ~25 Hz (40ms interval)
 * - Manual segment gate for `manualSegmentAdvance`
 * - Safe typed event emission helper for `custom_voice:*` events
 */

export interface LimelightPlayMessageOptions {
  messageId: string;
  skipNarrator?: boolean;
  manualSegmentAdvance?: boolean;
  preferSavedAudio?: boolean;
}

export interface LimelightEmitterLike {
  emit?: (event: string, payload?: unknown) => void;
}

export function emitCustomVoiceEvent(
  events: unknown,
  eventName: string,
  payload: unknown,
): void {
  const emitter = events as LimelightEmitterLike | undefined;
  if (emitter && typeof emitter.emit === 'function') {
    emitter.emit(eventName, payload);
  }
}

/**
 * Attaches an `AnalyserNode` to a Web Audio graph and invokes `onRms` at ~25 Hz
 * while audio is playing. Returns a `stop()` cleanup function.
 */
export function attachRmsAnalyser(
  context: AudioContext,
  source: AudioNode,
  onRms: (rms: number) => void,
  intervalMs = 40,
): () => void {
  const analyser = context.createAnalyser();
  analyser.fftSize = 256;
  const samples = new Uint8Array(analyser.fftSize);
  source.connect(analyser);

  const timer = globalThis.setInterval(() => {
    analyser.getByteTimeDomainData(samples);
    let sum = 0;
    for (let i = 0; i < samples.length; i += 1) {
      const normalized = (samples[i] - 128) / 128;
      sum += normalized * normalized;
    }
    const rms = Math.min(1, Math.sqrt(sum / samples.length) * 2.5);
    onRms(rms);
  }, intervalMs);

  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    globalThis.clearInterval(timer);
    try {
      source.disconnect(analyser);
    } catch {
      // Node may already be disconnected
    }
    onRms(0);
  };
}

/**
 * Coordinates `manualSegmentAdvance` playback so Limelight can hold audio
 * during fade-to-black scene swaps and trigger segments via `custom_voice:play-segment`.
 */
export class ManualSegmentGate {
  private waiters = new Map<string, () => void>();
  private released = new Set<string>();

  waitFor(messageId: string, index: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.resolve();
    const key = `${messageId}\u0000${index}`;
    if (this.released.delete(key)) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      const finish = () => {
        this.waiters.delete(key);
        signal?.removeEventListener('abort', finish);
        resolve();
      };
      this.waiters.set(key, finish);
      signal?.addEventListener('abort', finish, { once: true });
    });
  }

  release(messageId: string, index: number): boolean {
    const key = `${messageId}\u0000${index}`;
    const fn = this.waiters.get(key);
    if (fn) {
      fn();
      return true;
    }
    // Remember early releases (e.g. fired synchronously during playback-plan)
    if (this.released.size > 256) {
      const first = this.released.values().next().value;
      if (first !== undefined) this.released.delete(first);
    }
    this.released.add(key);
    return true;
  }

  releaseAll(): void {
    for (const fn of Array.from(this.waiters.values())) {
      fn();
    }
    this.waiters.clear();
    this.released.clear();
  }
}

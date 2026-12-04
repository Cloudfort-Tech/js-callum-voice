// Copyright Cloudfort. All Rights Reserved.

/**
 * Noise gate — mirrors `Callum.Voice.Audio.NoiseGate` (.NET) and the served
 * `callum-v2.js`. The same adaptive-floor + hangover logic runs both in the
 * capture AudioWorklet (see worklets.ts) and here on the main thread for
 * callers that feed frames directly.
 */
export interface NoiseGateOptions {
  /** Default true */
  enabled?: boolean;
  /** RMS (0-1) at which the gate opens; 0 keeps only the adaptive floor. Default 0.012 */
  threshold?: number;
  /** How long the gate stays open after speech stops, in ms. Default 220 */
  hangoverMs?: number;
}

export class NoiseGate {
  enabled: boolean;
  threshold: number;
  hangoverMs: number;
  /** Adaptive noise floor learned while the gate is closed. */
  noiseFloor = 0;
  /** Gate open until this many ms on the provided clock. */
  openUntil = 0;
  /** RMS of the last inspected frame (0-1). */
  level = 0;

  constructor(options?: NoiseGateOptions) {
    const o = options || {};
    this.enabled = o.enabled !== false;
    this.threshold = o.threshold === undefined ? 0.012 : o.threshold;
    this.hangoverMs = o.hangoverMs === undefined ? 220 : o.hangoverMs;
  }

  /** @param samples one capture frame @param nowMs monotonic clock in ms @returns transmit this frame? */
  shouldTransmit(samples: Float32Array, nowMs: number = nowMillis()): boolean {
    const rms = NoiseGate.rms(samples);
    this.level = rms;
    if (!this.enabled) return true;

    const gate = Math.max(this.threshold, this.noiseFloor * 2.0);

    if (rms >= gate) {
      this.openUntil = nowMs + this.hangoverMs;
      return true;
    }
    if (nowMs < this.openUntil) return true;

    // Learn the floor only while closed, otherwise speech would raise the
    // threshold and clip the speaker.
    this.noiseFloor = this.noiseFloor === 0 ? rms * 0.5 : this.noiseFloor * 0.98 + rms * 0.02;
    return false;
  }

  static rms(samples: Float32Array | null): number {
    if (!samples || samples.length === 0) return 0;
    let sum = 0;
    for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
    return Math.sqrt(sum / samples.length);
  }
}

function nowMillis(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

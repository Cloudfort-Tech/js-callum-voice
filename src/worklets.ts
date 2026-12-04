// Copyright Cloudfort. All Rights Reserved.

/**
 * AudioWorklet processor source code, inlined as strings.
 * At runtime we create Blob URLs so consumers don't need to host separate files.
 *
 * These are the SDK versions of the server-delivered `capture-processor.js`
 * and `playback-processor.js`, extended for protocol v2:
 * - capture: assembles the negotiated frame size and runs the adaptive-floor
 *   + hangover noise gate on the audio rendering thread, so silence never
 *   reaches the encoder;
 * - playback: per-peer left/right spatial gains with per-quantum slewing,
 *   plus bounded jitter buffers (target depth + hard cap) so latency stays
 *   near target under clock drift and congestion.
 */

// ── Capture processor ────────────────────────────────────────────────
// Runs on the audio rendering thread; posts Float32 samples back to the main
// thread via port.postMessage. With frameSamples > 0 the raw 128-block stream
// is assembled into the negotiated Opus frame size (e.g. 960 @ 20 ms) and the
// noise gate decides, per frame, whether it is worth transmitting:
//
//   port.postMessage({ type: 'config', frameSamples, gate: {
//     enabled, threshold, hangoverMs } })        // configure
//   port.onmessage  <- { type: 'frame', samples, rms, open }
//
// The gate mirrors Callum.Voice.Audio.NoiseGate: the threshold is the larger
// of the configured floor and twice the learned noise floor, the hangover
// keeps the gate open briefly after speech stops, and the noise floor is
// learned only while the gate is closed so speech cannot raise it and clip
// the speaker. Every assembled frame is posted — including gated ones — so
// the main thread can report the microphone level even while silent.
export const CAPTURE_PROCESSOR_SOURCE = `
class CaptureProcessor extends AudioWorkletProcessor {
    constructor() {
        super();
        this.frameSamples = 0;
        this.pending = null;
        this.pendingLen = 0;
        this.enabled = true;
        this.threshold = 0.012;
        this.hangoverMs = 220;
        this.noiseFloor = 0;
        this.openUntil = 0;

        this.port.onmessage = (e) => {
            const m = e.data;
            if (m && m.type === 'config') {
                const fs = Math.max(0, Math.round(m.frameSamples || 0));
                if (fs !== this.frameSamples) {
                    this.frameSamples = fs;
                    this.pending = fs > 0 ? new Float32Array(fs) : null;
                    this.pendingLen = 0;
                }
                const g = m.gate || {};
                this.enabled = g.enabled !== false;
                this.threshold = g.threshold === undefined ? 0.012 : g.threshold;
                this.hangoverMs = g.hangoverMs === undefined ? 220 : g.hangoverMs;
            }
        };
    }

    // Mirrors NoiseGate.shouldTransmit; currentTime is monotonic ms on the
    // same clock the render thread advances on.
    gateOpen(rms) {
        const now = Date.now();
        if (!this.enabled) return true;
        const gate = Math.max(this.threshold, this.noiseFloor * 2.0);
        if (rms >= gate) {
            this.openUntil = now + this.hangoverMs;
            return true;
        }
        if (now < this.openUntil) return true;
        // Learn the floor only while closed, otherwise speech would raise the
        // threshold and clip the speaker.
        this.noiseFloor = this.noiseFloor === 0 ? rms * 0.5 : this.noiseFloor * 0.98 + rms * 0.02;
        return false;
    }

    static rms(samples) {
        let sum = 0;
        for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
        return Math.sqrt(sum / samples.length);
    }

    emitFrame(frame) {
        const rms = CaptureProcessor.rms(frame);
        const open = this.gateOpen(rms);
        this.port.postMessage({ type: 'frame', samples: frame, rms, open }, [frame.buffer]);
    }

    process(inputs) {
        const input = inputs[0][0];
        if (!input || input.length === 0) return true;

        if (this.frameSamples <= 0) {
            // Legacy raw mode: post 128-block chunks as they arrive.
            const copy = new Float32Array(input);
            this.port.postMessage({ type: 'raw', samples: copy }, [copy.buffer]);
            return true;
        }

        let offset = 0;
        while (offset < input.length) {
            const take = Math.min(this.frameSamples - this.pendingLen, input.length - offset);
            this.pending.set(input.subarray(offset, offset + take), this.pendingLen);
            this.pendingLen += take;
            offset += take;
            if (this.pendingLen === this.frameSamples) {
                this.emitFrame(this.pending.slice(0));
                this.pendingLen = 0;
            }
        }
        return true;
    }
}
registerProcessor('callum-capture-processor', CaptureProcessor);
`;

// ── Playback processor ───────────────────────────────────────────────
// Mixes peer voice audio on the audio rendering thread for proper
// device routing (earphones, Bluetooth, speakers, etc.).
//
// Latency control (from the server-delivered playback-processor.js):
// - TARGET is the desired jitter-buffer depth. When a buffer grows past it
//   (clock drift / network burst) old samples are dropped so latency stays
//   bounded. CAP is a safety net for severe stalls: the buffer is flushed and
//   only the freshest samples are kept.
//
// Spatial placement (protocol v2):
// - Each peer carries its own left/right gain, computed on the main thread
//   from the distance and azimuth between the two players.
// - Gains are smoothed per render quantum, because a position update landing
//   mid-frame would otherwise click.
// - The node is created with a stereo output; on a mono device the two gains
//   are averaged instead.
//
//   port.postMessage({ type: 'config', targetMs, capMs })   // buffer depths
//   port.postMessage({ type: 'audio', peerId, samples })    // mono PCM
//   port.postMessage({ type: 'gain', peerId, left, right }) // spatial pan
//   port.postMessage({ type: 'remove', peerId })
//   port.postMessage({ type: 'clear' })
export const PLAYBACK_PROCESSOR_SOURCE = `
const GAIN_SLEW = 0.25; // fraction of the remaining gain step per 128-sample block

class PlaybackProcessor extends AudioWorkletProcessor {
    constructor(options) {
        super();
        const opts = (options && options.processorOptions) || {};
        const rate = (options && options.sampleRate) || 48000;
        this.CAP = Math.max(16, Math.round((opts.capMs === undefined ? 400 : opts.capMs) / 1000 * rate));
        this.TARGET = Math.max(16, Math.round((opts.targetMs === undefined ? 100 : opts.targetMs) / 1000 * rate));
        this.queues = new Map();

        this.port.onmessage = (e) => {
            const msg = e.data;

            if (msg.type === 'config') {
                const rate2 = sampleRate;
                if (msg.capMs !== undefined) this.CAP = Math.max(16, Math.round(msg.capMs / 1000 * rate2));
                if (msg.targetMs !== undefined) this.TARGET = Math.max(16, Math.round(msg.targetMs / 1000 * rate2));

            } else if (msg.type === 'audio') {
                const { peerId, samples } = msg;
                let q = this.queues.get(peerId);
                if (!q) {
                    q = this.newQueue();
                    this.queues.set(peerId, q);
                }

                // ── Hard overflow: flush, keep only the newest chunk ──
                if (q.len + samples.length > this.CAP) {
                    q.buf = new Float32Array(this.CAP);
                    q.read = 0;
                    q.write = 0;
                    q.len = 0;
                    const keep = Math.min(samples.length, this.CAP);
                    const start = samples.length - keep;
                    for (let i = 0; i < keep; i++) q.buf[q.write++ % this.CAP] = samples[start + i];
                    q.len = keep;
                    return;
                }

                // ── Drift / congestion control ──
                // If the buffer has grown past the target, skip old samples
                // *before* adding the new ones so latency stays at ~TARGET.
                if (q.len > this.TARGET) {
                    const excess = q.len - this.TARGET;
                    q.read += excess;
                    q.len -= excess;
                }

                if (q.buf.length !== this.CAP) q.buf = new Float32Array(this.CAP);
                for (let i = 0; i < samples.length; i++) q.buf[q.write++ % this.CAP] = samples[i];
                q.len += samples.length;

            } else if (msg.type === 'gain') {
                // A peer can be placed before it has spoken, so the queue is
                // created here too; the gains then survive into its audio.
                let q = this.queues.get(msg.peerId);
                if (!q) {
                    q = this.newQueue();
                    this.queues.set(msg.peerId, q);
                }
                q.targetLeft = msg.left === undefined ? 1 : msg.left;
                q.targetRight = msg.right === undefined ? 1 : msg.right;

            } else if (msg.type === 'remove') {
                this.queues.delete(msg.peerId);

            } else if (msg.type === 'clear') {
                this.queues.clear();
            }
        };
    }

    newQueue() {
        return {
            buf: new Float32Array(this.CAP), write: 0, read: 0, len: 0,
            left: 1, right: 1, targetLeft: 1, targetRight: 1,
        };
    }

    process(inputs, outputs) {
        const channels = outputs[0];
        if (!channels || channels.length === 0) return true;

        const frames = channels[0].length;
        const right = channels.length > 1 ? channels[1] : null;
        channels[0].fill(0);
        if (right) right.fill(0);

        for (const [, q] of this.queues) {
            if (q.buf.length !== this.CAP) continue;
            // Approach the requested pan instead of jumping to it.
            q.left += (q.targetLeft - q.left) * GAIN_SLEW;
            q.right += (q.targetRight - q.right) * GAIN_SLEW;

            const mono = q.left * 0.5 + q.right * 0.5;
            const n = Math.min(q.len, frames);
            for (let i = 0; i < n; i++) {
                const s = q.buf[q.read++ % this.CAP];
                if (right) {
                    right[i] += s * q.right;
                    channels[0][i] += s * q.left;
                } else {
                    channels[0][i] += s * mono;
                }
            }
            q.len -= n;
        }
        return true;
    }
}
registerProcessor('callum-playback-processor', PlaybackProcessor);
`;

/**
 * Create a Blob URL from processor source code.
 * The URL can be passed to `audioContext.audioWorklet.addModule()`.
 */
export function createWorkletBlobUrl(source: string): string {
  const blob = new Blob([source], { type: 'application/javascript' });
  return URL.createObjectURL(blob);
}

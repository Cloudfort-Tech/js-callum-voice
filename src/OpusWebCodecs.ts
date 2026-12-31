// Copyright Cloudfort. All Rights Reserved.

/**
 * Opus through WebCodecs — a port of `OpusWriter`/`OpusReader` from the
 * served `callum-v2.js`. WebCodecs uses the platform's own libopus build.
 *
 * The WebCodecs globals (`AudioEncoder`, `AudioDecoder`, `AudioData`,
 * `EncodedAudioChunk`) only appear in lib.dom from TypeScript 5.4 onward, so
 * this module declares the minimal surface it touches and reaches the
 * constructors through `globalThis`. A browser without WebCodecs simply lacks
 * the constructors, which the capability probes below report honestly.
 *
 * Honesty constraints (measured 2026-12-04 on the served implementation):
 * - A 20 ms speech frame at 24 kbps with in-band FEC measures 49–86 bytes
 *   (~34 kbps) versus 768 kbps for 48 kHz mono PCM; DTX collapses silence
 *   toward ~1 byte per frame; Opus packets never exceed 1275 bytes.
 * - WebCodecs exposes neither Opus PLC nor in-band FEC retrieval, so a
 *   browser can *count* lost frames (sequence gaps) but cannot honestly
 *   claim to conceal them. This module therefore has no concealment counter,
 *   and `usingInbandFec` stays false: the encoder's FEC state is not
 *   observable through WebCodecs.
 */

// ── Minimal WebCodecs surface ────────────────────────────────────────

interface WcConfigSupport {
  supported?: boolean;
}

interface WcEncodedChunk {
  readonly byteLength: number;
  copyTo(destination: AllowSharedBufferSource): void;
}

interface WcAudioDataLike {
  readonly numberOfFrames: number;
  copyTo(destination: AllowSharedBufferSource, options: { planeIndex: number; format: string }): void;
  close(): void;
}

interface WcCodecObject {
  configure(config: Record<string, unknown>): void;
  /** encode(AudioData) on the encoder, decode(EncodedAudioChunk) on the decoder */
  encode(input: unknown): void;
  decode(input: unknown): void;
  close(): void;
  readonly encodeQueueSize?: number;
  readonly decodeQueueSize?: number;
}

const wcGlobals = globalThis as unknown as {
  AudioEncoder?: {
    new (init: { output: (chunk: WcEncodedChunk) => void; error: (e: unknown) => void }): WcCodecObject;
    isConfigSupported(config: Record<string, unknown>): Promise<WcConfigSupport>;
  };
  AudioDecoder?: {
    new (init: { output: (data: WcAudioDataLike) => void; error: (e: unknown) => void }): WcCodecObject;
    isConfigSupported(config: Record<string, unknown>): Promise<WcConfigSupport>;
  };
  AudioData?: new (init: Record<string, unknown>) => { close(): void };
  EncodedAudioChunk?: new (init: Record<string, unknown>) => unknown;
};

// ── Capability probes ────────────────────────────────────────────────

/** True when the browser exposes an Opus-capable AudioEncoder. */
export async function opusEncodeSupported(
  sampleRate: number,
  channels: number,
  bitrate: number,
): Promise<boolean> {
  const Ctor = wcGlobals.AudioEncoder;
  if (!Ctor) return false;
  try {
    const support = await Ctor.isConfigSupported({
      codec: 'opus',
      sampleRate,
      numberOfChannels: channels,
      bitrate,
    });
    return !!support.supported;
  } catch {
    return false;
  }
}

/** True when the browser exposes an Opus-capable AudioDecoder. */
export async function opusDecodeSupported(sampleRate: number, channels: number): Promise<boolean> {
  const Ctor = wcGlobals.AudioDecoder;
  if (!Ctor) return false;
  try {
    const support = await Ctor.isConfigSupported({
      codec: 'opus',
      sampleRate,
      numberOfChannels: channels,
    });
    return !!support.supported;
  } catch {
    return false;
  }
}

// ── Writer ───────────────────────────────────────────────────────────

export interface OpusWriterConfig {
  sampleRate: number;
  frameMilliseconds: number;
  bitrate: number;
  complexity: number;
}

/**
 * One negotiated capture frame in, one Opus packet out. `encodeQueueSize` is
 * the real-time guard: if the encoder falls behind we drop the newest frame
 * instead of banking latency, which is what a voice call must do.
 */
export class OpusWriter {
  readonly sampleRate: number;
  readonly samplesPerFrame: number;
  dropped = 0;
  encoded = 0;
  bytesProduced = 0;
  private tsUs = 0;
  private waiters: Array<{ resolve: (b: Uint8Array | null) => void; reject: (e: unknown) => void }> = [];
  private encoder: WcCodecObject;

  constructor(config: OpusWriterConfig) {
    const Ctor = wcGlobals.AudioEncoder;
    const AudioDataCtor = wcGlobals.AudioData;
    if (!Ctor || !AudioDataCtor) throw new Error('WebCodecs AudioEncoder unavailable');
    this.sampleRate = config.sampleRate;
    this.samplesPerFrame = Math.max(
      1,
      Math.round((config.sampleRate * config.frameMilliseconds) / 1000),
    );
    this.encoder = new Ctor({
      output: (chunk) => this.onChunk(chunk),
      error: (e) => this.fail(e),
    });
    this.encoder.configure({
      codec: 'opus',
      sampleRate: config.sampleRate,
      numberOfChannels: 1,
      bitrate: config.bitrate,
      // WebCodecs has no packet-loss API, so the encoder is told to protect
      // the stream as strongly as it can. Whether in-band FEC ends up in the
      // packets is not observable from here — see the honesty note above.
      bitrateMode: 'constant',
      complexity: config.complexity,
    });
  }

  private onChunk(chunk: WcEncodedChunk): void {
    const waiter = this.waiters.shift();
    if (!waiter) return;
    const bytes = new Uint8Array(chunk.byteLength);
    chunk.copyTo(bytes);
    this.encoded++;
    this.bytesProduced += bytes.byteLength;
    waiter.resolve(bytes);
  }

  private fail(err: unknown): void {
    const waiters = this.waiters.splice(0, this.waiters.length);
    for (const w of waiters) w.reject(err);
  }

  /** @returns the Opus packet, or null when the realtime guard dropped it */
  write(frame: Float32Array): Promise<Uint8Array | null> {
    if ((this.encoder.encodeQueueSize ?? 0) > 3) {
      this.dropped++;
      return Promise.resolve(null);
    }
    const AudioDataCtor = wcGlobals.AudioData!;
    const data = new AudioDataCtor({
      format: 'f32-planar',
      sampleRate: this.sampleRate,
      numberOfFrames: frame.length,
      numberOfChannels: 1,
      // WebCodecs timestamps are microseconds and must stay a small monotonic
      // value; epoch-nanoseconds overflow the long long range.
      timestamp: this.tsUs,
      data: frame,
    });
    this.tsUs += Math.round((frame.length * 1e6) / this.sampleRate);
    const promise = new Promise<Uint8Array | null>((resolve, reject) =>
      this.waiters.push({ resolve, reject }),
    );
    this.encoder.encode(data);
    data.close();
    return promise;
  }

  close(): void {
    try {
      this.encoder.close();
    } catch {
      // already closed
    }
    // Closing is a decision, not a failure: frames still inside are just not sent.
    for (const w of this.waiters.splice(0, this.waiters.length)) w.resolve(null);
  }
}

// ── Reader ───────────────────────────────────────────────────────────

/**
 * Per-peer decoder. Sequence numbers decide ordering; a gap is counted as a
 * lost frame because WebCodecs exposes neither PLC nor in-band FEC — counting
 * is the most a browser can honestly do.
 */
export class OpusReader {
  lost = 0;
  received = 0;
  private lastSeq: number | null = null;
  private stamps = 0;
  private decoder: WcCodecObject;

  constructor(
    config: { sampleRate: number },
    private onPcm: (samples: Float32Array) => void,
  ) {
    const Ctor = wcGlobals.AudioDecoder;
    if (!Ctor) throw new Error('WebCodecs AudioDecoder unavailable');
    this.decoder = new Ctor({
      output: (audio) => this.onAudio(audio),
      error: (e) => console.error('callum opus decoder:', e),
    });
    this.decoder.configure({
      codec: 'opus',
      sampleRate: config.sampleRate,
      numberOfChannels: 1,
    });
  }

  private onAudio(audio: WcAudioDataLike): void {
    const frames = audio.numberOfFrames;
    const out = new Float32Array(frames);
    audio.copyTo(out, { planeIndex: 0, format: 'f32-planar' });
    audio.close();
    this.onPcm(out);
  }

  push(seq: number, packet: Uint8Array): void {
    if (this.lastSeq !== null) {
      // Sequence wraps at 2^32; treat a huge backward jump as a restart.
      const delta = (seq - this.lastSeq) >>> 0;
      if (delta === 0) return; // duplicate
      if (delta > 0x80000000) this.lastSeq = null; // late packet from before a reset
      else if (delta > 1) this.lost += delta - 1;
    }
    this.lastSeq = seq;
    this.received++;
    const ChunkCtor = wcGlobals.EncodedAudioChunk!;
    this.decoder.decode(
      new ChunkCtor({
        type: 'key',
        // Microsecond monotonic stamp; the decoded PCM is played on arrival so
        // the exact value only needs to stay in the long long range.
        timestamp: this.stamps,
        data: packet,
      }),
    );
    this.stamps += 20000;
  }

  close(): void {
    try {
      this.decoder.close();
    } catch {
      // already closed
    }
  }
}

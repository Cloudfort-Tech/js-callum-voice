// Copyright Cloudfort. All Rights Reserved.

/**
 * Camera and screen share for one client connection.
 *
 * Video rides the same WebSocket and v2 framing as audio. The relay never decodes
 * it: each publisher sends up to three simulcast VP8 layers, and the relay forwards
 * exactly one of them to each subscriber, switching on keyframes as that
 * subscriber's link allows. Encoding and decoding use WebCodecs.
 *
 * Kept in step with the relay's `web/callum-video.js`.
 */

import { CODEC_VP8, MAX_LAYERS, Reassembler, VideoFragment, VideoProtocol, VideoSource } from './VideoProtocol';

const KEY_REQUEST_GAP_MS = 1000;
const PUBLISH_TIMEOUT_MS = 5000;

/** Chromium only, and missing from TypeScript's DOM library. */
declare const MediaStreamTrackProcessor:
  | (new (init: { track: MediaStreamTrack }) => { readable: ReadableStream<VideoFrame> })
  | undefined;

// ── Public types ──

/** One simulcast layer request; widths follow the captured aspect ratio, never upscaled. */
export interface VideoLayerSpec {
  height: number;
  kbps: number;
}

export interface VideoPublishOptions {
  /** At most 3. Default camera 180p/150, 360p/500, 720p/1500; screen is native size/2000 and half of it/400. */
  layers?: VideoLayerSpec[];
  /** Encode cap (default: camera 30, screen 15). */
  frameRate?: number;
  /** Periodic keyframe interval in ms (default: 3000). */
  keyframeIntervalMs?: number;
}

export interface VideoCaptureOptions extends VideoPublishOptions {
  /** Passed to getUserMedia / getDisplayMedia as `video`. */
  constraints?: MediaTrackConstraints;
}

export interface VideoConfig {
  camera?: VideoPublishOptions;
  screen?: VideoPublishOptions;
  /** Lower the encoder bitrate while the socket has more than this queued (default: 1 MiB). */
  maxBufferedBytes?: number;
}

/** A layer as the relay announces it. */
export interface VideoLayer {
  layer: number;
  width: number;
  height: number;
  kbps: number;
}

export interface VideoPublication {
  peer: string;
  source: VideoSource;
  codec: 'vp8' | 'h264';
  layers: VideoLayer[];
}

export interface VideoSubscribeOptions {
  /** 'auto' (default) lets the relay adapt to this receiver's link; a number pins the layer. */
  layer?: 'auto' | 0 | 1 | 2;
  /** Upper bound for either mode, e.g. 0 for a thumbnail tile. */
  maxLayer?: 0 | 1 | 2;
}

export interface VideoError {
  /** The refused request (video_publish, video_subscribe, ...), 'encode', or 'transport'. */
  request: string;
  peer: string;
  source: string;
  error: string;
}

export interface VideoStats {
  publishing: Record<string, {
    layers: number;
    active: number[];
    framesEncoded: number;
    framesSkipped: number;
    bytesSent: number;
    keyframes: number;
    bitrateScale: number;
    bitratesKbps: number[];
  }>;
  /** Keyed 'peer/source'. */
  receiving: Record<string, {
    layer: number;
    width: number;
    height: number;
    framesLost: number;
    framesDecoded: number;
    bytesReceived: number;
    keyframeRequests: number;
  }>;
}

/** Event names and arguments, the same as the served script-tag build. */
export interface VideoEvents {
  'videoPublished': [publication: VideoPublication];
  'videoUnpublished': [info: { peer: string; source: VideoSource }];
  'videoLayerChanged': [info: { peer: string; source: VideoSource; layer: number }];
  'local-video-published': [source: VideoSource];
  'local-video-unpublished': [source: VideoSource];
  'camera-ended': [];
  'screenShareEnded': [];
  'video-error': [error: VideoError];
}

// ── Internal types ──

interface VideoPublisherInit {
  source: VideoSource;
  stream: MediaStream;
  send: (frame: Uint8Array) => void;
  room: () => string | null;
  peerId: string;
  /** Socket bytes not yet sent. */
  bufferedAmount: () => number;
  onError: (err: unknown) => void;
  options?: VideoPublishOptions & { maxBufferedBytes?: number };
}

export interface VideoSessionInit {
  peerId: string;
  sendText: (text: string) => void;
  sendBinary: (frame: Uint8Array) => void;
  room: () => string | null;
  bufferedAmount: () => number;
  emit: <K extends keyof VideoEvents>(event: K, ...args: VideoEvents[K]) => void;
  options?: VideoConfig;
}

interface Wanted {
  peer: string;
  source: VideoSource;
  layer: 'auto' | 0 | 1 | 2;
  maxLayer?: number;
  live: boolean;
}

interface PendingPublish {
  resolve: (stream: MediaStream) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  stream: MediaStream;
}

// ── Capability ──

export function isVideoSupported(): boolean {
  return typeof VideoEncoder === 'function' && typeof VideoDecoder === 'function' &&
    typeof VideoFrame === 'function' && typeof EncodedVideoChunk === 'function';
}

export async function vp8Supported(width: number, height: number, bitrate: number): Promise<boolean> {
  if (!isVideoSupported()) return false;
  try {
    const [enc, dec] = await Promise.all([
      VideoEncoder.isConfigSupported({ codec: 'vp8', width, height, bitrate, latencyMode: 'realtime' }),
      VideoDecoder.isConfigSupported({ codec: 'vp8' }),
    ]);
    return !!(enc.supported && dec.supported);
  } catch (_) {
    return false;
  }
}

// ── Publishing ──

export const DEFAULT_LAYERS: Record<VideoSource, VideoLayerSpec[]> = {
  camera: [
    { height: 180, kbps: 150 },
    { height: 360, kbps: 500 },
    { height: 720, kbps: 1500 },
  ],
  screen: [
    { height: 540, kbps: 400 },
    { height: 1080, kbps: 2000 },
  ],
};
const DEFAULT_FPS: Record<VideoSource, number> = { camera: 30, screen: 15 };

function even(n: number): number { return Math.max(2, Math.round(n / 2) * 2); }

/**
 * Layers that fit the captured size, smallest first. A layer taller than the
 * source is clamped to the source size, and nothing above it is kept, so the
 * top layer is the source itself and nothing is upscaled.
 */
export function planLayers(spec: VideoLayerSpec[], srcWidth: number, srcHeight: number): VideoLayer[] {
  const aspect = srcWidth / Math.max(1, srcHeight);
  const sorted = spec.slice(0, MAX_LAYERS).sort((a, b) => a.height - b.height);
  const out: VideoLayer[] = [];
  for (const l of sorted) {
    if (out.length > 0 && out[out.length - 1].height >= srcHeight) break;
    const h = even(Math.min(l.height, srcHeight));
    out.push({ layer: out.length, width: even(h * aspect), height: h, kbps: l.kbps });
  }
  return out;
}

/**
 * One captured track → one VP8 encoder per simulcast layer. Only the layers
 * the relay says someone receives are encoded (video_layers), so a webinar
 * where every viewer sits on the middle layer costs the publisher one
 * encoder, not three.
 */
export class VideoPublisher {
  readonly source: VideoSource;
  readonly stream: MediaStream;
  readonly track: MediaStreamTrack;
  layers: VideoLayer[] = [];
  active = new Set<number>();
  acked = false;
  stats = { framesEncoded: 0, framesSkipped: 0, bytesSent: 0, keyframes: 0, bitrateScale: 1, bitratesKbps: [] as number[] };
  onResize: ((msg: object) => void) | null = null;
  private readonly sourceId: number;
  private readonly send: (frame: Uint8Array) => void;
  private readonly room: () => string | null;
  private readonly peerId: string;
  private readonly bufferedAmount: () => number;
  private readonly layerSpec: VideoLayerSpec[];
  private readonly nativeScreenLayers: boolean;
  private readonly fps: number;
  private readonly keyframeIntervalMs: number;
  private readonly maxBufferedBytes: number;
  private readonly onError: (err: unknown) => void;
  private encoders: VideoEncoder[] = [];
  private seq = [0, 0, 0];
  private forceKey = [true, true, true];
  private lastKeyAt = [0, 0, 0];
  private srcW = 0;
  private srcH = 0;
  private bitrateChangedAt = -Infinity;
  private _lastFrameAt = 0;
  private _canvas: Array<OffscreenCanvas | HTMLCanvasElement | undefined> = [];
  private _stopped = false;
  private _reader: ReadableStreamDefaultReader<VideoFrame> | null = null;
  private _video: HTMLVideoElement | null = null;

  constructor(o: VideoPublisherInit) {
    const opt = o.options || {};
    this.source = o.source;
    this.sourceId = VideoProtocol.parseSource(o.source);
    this.stream = o.stream;
    this.track = o.stream.getVideoTracks()[0];
    this.send = o.send;
    this.room = o.room;
    this.peerId = o.peerId;
    this.bufferedAmount = o.bufferedAmount;
    this.layerSpec = opt.layers || DEFAULT_LAYERS[o.source];
    this.nativeScreenLayers = o.source === 'screen' && !opt.layers;
    this.fps = opt.frameRate || DEFAULT_FPS[o.source];
    this.keyframeIntervalMs = opt.keyframeIntervalMs || 3000;
    this.maxBufferedBytes = opt.maxBufferedBytes || 1 << 20;
    this.onError = o.onError;
  }

  /** Size the layers from the first real frame, then start pumping. */
  start(): VideoLayer[] {
    const s = this.track.getSettings();
    this._configure(s.width || 1280, s.height || 720);
    this._pump().catch((err) => this.onError(err));
    return this.layers;
  }

  private _configure(width: number, height: number): void {
    this.srcW = width;
    this.srcH = height;
    this.layers = planLayers(this.nativeScreenLayers ? [{ height: height / 2, kbps: 400 }, { height, kbps: 2000 }] : this.layerSpec, width, height);
    this.stats.bitratesKbps = this.layers.map(l => Math.round(l.kbps * this.stats.bitrateScale));
    for (const e of this.encoders) { try { if (e) e.close(); } catch (_) {} }
    this.encoders = [];
    for (const l of this.layers) {
      const enc = new VideoEncoder({
        output: (chunk) => this._onChunk(l.layer, chunk),
        error: (err) => this.onError(err),
      });
      this.encoders.push(enc);
      enc.configure({
        codec: 'vp8', width: l.width, height: l.height,
        bitrate: this.stats.bitratesKbps[l.layer] * 1000, framerate: this.fps,
        latencyMode: 'realtime',
      });
    }
    this.forceKey = [true, true, true];
  }

  publishMessage(): object {
    return { type: 'video_publish', source: this.source, codec: 'vp8', layers: this.layers };
  }

  setActiveLayers(layers: number[]): void {
    const next = new Set((layers || []).filter((l) => l >= 0 && l < this.layers.length));
    for (const l of next) if (!this.active.has(l)) this.forceKey[l] = true;
    this.active = next;
  }

  requestKeyframe(layer: number): void {
    if (layer >= 0 && layer < MAX_LAYERS) this.forceKey[layer] = true;
  }

  /** The relay forgot this publication (room switch); encode nothing until it acks again. */
  serverForgot(): void {
    this.acked = false;
    this.active = new Set();
  }

  private async _pump(): Promise<void> {
    if (typeof MediaStreamTrackProcessor === 'function') {
      const reader = new MediaStreamTrackProcessor({ track: this.track }).readable.getReader();
      this._reader = reader;
      while (!this._stopped) {
        const r = await reader.read().catch(() => null);
        if (!r || r.done) break;
        this._onFrame(r.value);
      }
      return;
    }
    // Firefox and Safari: let a muted <video> play the track and grab
    // each painted frame from it.
    const v = document.createElement('video');
    v.muted = true;
    v.playsInline = true;
    v.srcObject = this.stream;
    this._video = v;
    await v.play().catch(() => {});
    const grab = (): void => {
      if (this._stopped) return;
      if (v.videoWidth > 0) {
        let frame: VideoFrame | null = null;
        try { frame = new VideoFrame(v, { timestamp: Math.round(performance.now() * 1000) }); } catch (_) {}
        if (frame) this._onFrame(frame);
      }
      if ('requestVideoFrameCallback' in v) v.requestVideoFrameCallback(grab);
      else setTimeout(grab, 1000 / this.fps);
    };
    grab();
  }

  private _adaptBitrate(buffered: number, now: number): void {
    const current = this.stats.bitrateScale;
    let next = current;
    if (buffered > this.maxBufferedBytes && now - this.bitrateChangedAt >= 1000) next = Math.max(0.25, current * 0.75);
    else if (buffered < this.maxBufferedBytes / 4 && now - this.bitrateChangedAt >= 2000) next = Math.min(1, current + 0.1);
    else if (buffered >= this.maxBufferedBytes / 4 && buffered <= this.maxBufferedBytes) this.bitrateChangedAt = now;
    if (next === current) return;
    this.bitrateChangedAt = now;
    this.stats.bitrateScale = next;
    this.stats.bitratesKbps = this.layers.map(l => Math.round(l.kbps * next));
    for (const l of this.layers) {
      const encoder = this.encoders[l.layer];
      if (encoder.state !== 'configured') continue;
      encoder.configure({ codec: 'vp8', width: l.width, height: l.height, bitrate: this.stats.bitratesKbps[l.layer] * 1000, framerate: this.fps, latencyMode: 'realtime' });
      this.forceKey[l.layer] = true;
    }
  }

  private _onFrame(frame: VideoFrame): void {
    try {
      const now = performance.now();
      if (this._stopped || !this.acked || this.active.size === 0 ||
        now - this._lastFrameAt < 1000 / this.fps - 2) {
        return;
      }
      const buffered = this.bufferedAmount();
      this._adaptBitrate(buffered, now);
      if (buffered > this.maxBufferedBytes * 2) {
        this.stats.framesSkipped++;
        return;
      }
      this._lastFrameAt = now;
      const w = frame.displayWidth, h = frame.displayHeight;
      if (w !== this.srcW || h !== this.srcH) {
        // A resized shared window or a rotated camera: new layer sizes,
        // and the relay has to hear about them.
        this._configure(w, h);
        if (this.onResize) this.onResize(this.publishMessage());
        this.active = new Set([...this.active].filter((l) => l < this.layers.length));
        return;
      }
      for (const l of this.active) {
        const enc = this.encoders[l];
        if (!enc || enc.state !== 'configured' || enc.encodeQueueSize > 2) continue;
        const spec = this.layers[l];
        const keyFrame = this.forceKey[l] || now - this.lastKeyAt[l] >= this.keyframeIntervalMs;
        if (buffered > this.maxBufferedBytes && l > 0 && !keyFrame) { this.stats.framesSkipped++; continue; }
        const input = spec.width === w && spec.height === h ? frame : this._scale(l, frame, spec);
        if (!input) continue;
        enc.encode(input, { keyFrame });
        if (input !== frame) input.close();
        if (keyFrame) { this.forceKey[l] = false; this.lastKeyAt[l] = now; }
      }
    } finally {
      frame.close();
    }
  }

  private _scale(l: number, frame: VideoFrame, spec: VideoLayer): VideoFrame | null {
    let c = this._canvas[l];
    if (!c || c.width !== spec.width || c.height !== spec.height) {
      c = typeof OffscreenCanvas === 'function'
        ? new OffscreenCanvas(spec.width, spec.height)
        : Object.assign(document.createElement('canvas'), { width: spec.width, height: spec.height });
      this._canvas[l] = c;
    }
    const ctx = c.getContext('2d') as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
    if (!ctx) return null;
    ctx.drawImage(frame, 0, 0, spec.width, spec.height);
    try { return new VideoFrame(c, { timestamp: frame.timestamp }); } catch (_) { return null; }
  }

  private _onChunk(layer: number, chunk: EncodedVideoChunk): void {
    // A chunk still in the encoder when the room changed belongs to no
    // publication the relay knows.
    const room = this.room();
    if (this._stopped || !this.acked || !room) return;
    const bytes = new Uint8Array(chunk.byteLength);
    chunk.copyTo(bytes);
    const key = chunk.type === 'key';
    const frames = VideoProtocol.packetize(room, this.peerId, {
      keyframe: key, layer, source: this.sourceId, codec: CODEC_VP8,
      frameSeq: ++this.seq[layer], timestampUs: chunk.timestamp,
    }, bytes);
    if (!frames) { this.forceKey[layer] = true; return; }
    for (const f of frames) {
      this.send(f);
      this.stats.bytesSent += f.byteLength;
    }
    this.stats.framesEncoded++;
    if (key) this.stats.keyframes++;
  }

  stop(): void {
    this._stopped = true;
    for (const e of this.encoders) { try { if (e && e.state !== 'closed') e.close(); } catch (_) {} }
    this.encoders = [];
    if (this._reader) this._reader.cancel().catch(() => {});
    if (this._video) { this._video.srcObject = null; this._video = null; }
    for (const t of this.stream.getTracks()) t.stop();
  }
}

// ── Receiving ──

/** One remote (peer, source): reassembly, a VP8 decoder and a canvas to paint. */
export class VideoReceiver {
  readonly asm = new Reassembler();
  readonly stats = { framesDecoded: 0, bytesReceived: 0, keyframeRequests: 0 };
  layer = -1;
  width = 0;
  height = 0;
  private decoder: VideoDecoder | null = null;
  private canvas: HTMLCanvasElement | null = null;
  private ownsCanvas = false;
  private _keyAskedAt = -Infinity;

  constructor(
    readonly peer: string,
    readonly source: VideoSource,
    private readonly requestKeyframe: (peer: string, source: VideoSource) => void,
  ) {}

  /** Paint into a canvas, or into a new canvas filling a container element. */
  attach(el: HTMLElement): HTMLCanvasElement {
    this.detach();
    if (typeof HTMLCanvasElement !== 'undefined' && el instanceof HTMLCanvasElement) {
      this.canvas = el;
    } else {
      const c = document.createElement('canvas');
      c.style.width = '100%';
      c.style.height = '100%';
      c.style.objectFit = 'contain';
      el.appendChild(c);
      this.canvas = c;
      this.ownsCanvas = true;
    }
    return this.canvas;
  }

  detach(): void {
    if (this.canvas && this.ownsCanvas && this.canvas.parentNode) this.canvas.parentNode.removeChild(this.canvas);
    this.canvas = null;
    this.ownsCanvas = false;
  }

  private _ensureDecoder(): VideoDecoder {
    if (this.decoder && this.decoder.state === 'configured') return this.decoder;
    if (this.decoder) { try { this.decoder.close(); } catch (_) {} }
    const decoder = new VideoDecoder({
      output: (frame) => this._paint(frame),
      error: () => { if (this.decoder === decoder) this.decoder = null; this.asm.reset(); this._askKey(); },
    });
    decoder.configure({ codec: 'vp8', optimizeForLatency: true });
    this.decoder = decoder;
    return decoder;
  }

  push(frag: VideoFragment, wireBytes: number): void {
    this.stats.bytesReceived += wireBytes;
    const frame = this.asm.push(frag);
    if (!frame) {
      if (this.asm.stalled) this._askKey();
      return;
    }
    const dec = this._ensureDecoder();
    if (!frame.keyframe && dec.decodeQueueSize > 3) {
      this.asm.lose();
      this._askKey();
      return;
    }
    this.layer = frame.layer;
    dec.decode(new EncodedVideoChunk({
      type: frame.keyframe ? 'key' : 'delta',
      timestamp: frame.timestampUs,
      data: frame.data,
    }));
  }

  private _askKey(): void {
    const now = performance.now();
    if (now - this._keyAskedAt < KEY_REQUEST_GAP_MS) return;
    this._keyAskedAt = now;
    this.stats.keyframeRequests++;
    this.requestKeyframe(this.peer, this.source);
  }

  private _paint(frame: VideoFrame): void {
    try {
      this.stats.framesDecoded++;
      this.width = frame.displayWidth;
      this.height = frame.displayHeight;
      const c = this.canvas;
      if (!c) return;
      if (c.width !== frame.displayWidth || c.height !== frame.displayHeight) {
        c.width = frame.displayWidth;
        c.height = frame.displayHeight;
      }
      c.getContext('2d')?.drawImage(frame, 0, 0);
    } finally {
      frame.close();
    }
  }

  reset(): void {
    this.asm.reset();
    if (this.decoder) { try { this.decoder.close(); } catch (_) {} }
    this.decoder = null;
    this.layer = -1;
  }

  close(): void {
    this.reset();
    this.detach();
  }
}

// ── Session: everything video for one client connection ──

function keyOf(peer: string, source: string): string { return peer + '\u0000' + source; }

export class VideoSession {
  readonly publishers = new Map<VideoSource, VideoPublisher>();
  private readonly peerId: string;
  private readonly options: VideoConfig;
  private readonly remote = new Map<string, VideoPublication>();
  private readonly receivers = new Map<string, VideoReceiver>();
  private readonly wanted = new Map<string, Wanted>();
  private readonly pending = new Map<VideoSource, PendingPublish>();

  constructor(private readonly o: VideoSessionInit) {
    this.peerId = o.peerId;
    this.options = o.options || {};
  }

  private emit<K extends keyof VideoEvents>(event: K, ...args: VideoEvents[K]): void {
    this.o.emit(event, ...args);
  }

  private _send(msg: object): void { this.o.sendText(JSON.stringify(msg)); }

  // ── publishing ─────────────────────────────────────────────

  /** Resolves with the stream once the relay acks, rejects with its refusal. */
  async publish(source: VideoSource, stream: MediaStream, options?: VideoPublishOptions): Promise<MediaStream> {
    if (!isVideoSupported()) throw new Error('this browser has no WebCodecs video encoder');
    const running = this.publishers.get(source);
    if (running) return running.stream;
    const opt = Object.assign({ maxBufferedBytes: this.options.maxBufferedBytes },
      this.options[source], options);
    const pub = new VideoPublisher({
      source, stream, options: opt,
      peerId: this.peerId,
      room: this.o.room,
      bufferedAmount: this.o.bufferedAmount,
      send: this.o.sendBinary,
      onError: (err) => this.emit('video-error', { request: 'encode', peer: '', source, error: err instanceof Error ? err.message : String(err) }),
    });
    pub.onResize = (msg) => { pub.acked = false; this._send(msg); };
    pub.track.addEventListener('ended', () => {
      if (this.publishers.get(source) !== pub) return;
      this.unpublish(source);
      if (source === 'screen') this.emit('screenShareEnded');
      else this.emit('camera-ended');
    });
    this.publishers.set(source, pub);
    try { pub.start(); } catch (err) {
      this.publishers.delete(source);
      pub.stop();
      throw err;
    }
    this._send(pub.publishMessage());
    return new Promise<MediaStream>((resolve, reject) => {
      const timer = setTimeout(() => this._settle(source, new Error('relay did not answer video_publish')),
        PUBLISH_TIMEOUT_MS);
      this.pending.set(source, { resolve, reject, timer, stream });
    });
  }

  private _settle(source: VideoSource, err: Error | null): void {
    const p = this.pending.get(source);
    if (!p) return;
    this.pending.delete(source);
    clearTimeout(p.timer);
    if (!err) { p.resolve(p.stream); return; }
    const pub = this.publishers.get(source);
    if (pub) {
      this.publishers.delete(source);
      pub.stop();
      this.emit('local-video-unpublished', source);
    }
    p.reject(err);
  }

  unpublish(source: VideoSource): boolean {
    const pub = this.publishers.get(source);
    if (!pub) return false;
    this.publishers.delete(source);
    this._settle(source, new Error(source + ' unpublished before the relay answered'));
    pub.stop();
    this._send({ type: 'video_unpublish', source });
    this.emit('local-video-unpublished', source);
    return true;
  }

  localStream(source: VideoSource): MediaStream | null {
    const pub = this.publishers.get(source);
    return pub ? pub.stream : null;
  }

  // ── subscribing ────────────────────────────────────────────

  subscribe(peer: string, source: VideoSource, opts?: VideoSubscribeOptions): void {
    const o = opts || {};
    const w: Wanted = { peer, source, layer: o.layer === undefined ? 'auto' : o.layer, maxLayer: o.maxLayer, live: false };
    const prev = this.wanted.get(keyOf(peer, source));
    // The natural call site is the video-published handler, which runs after
    // a republish has already resubscribed.
    if (prev && prev.live && prev.layer === w.layer && prev.maxLayer === w.maxLayer) return;
    this.wanted.set(keyOf(peer, source), w);
    this._receiver(peer, source);
    if (this.remote.has(keyOf(peer, source))) this._sendSubscribe(w);
  }

  private _sendSubscribe(w: Wanted): void {
    const msg: Record<string, unknown> = { type: 'video_subscribe', peer: w.peer, source: w.source, layer: w.layer };
    if (typeof w.maxLayer === 'number') msg.max_layer = w.maxLayer;
    w.live = true;
    this._send(msg);
  }

  unsubscribe(peer: string, source: VideoSource): void {
    const k = keyOf(peer, source);
    const w = this.wanted.get(k);
    this.wanted.delete(k);
    const r = this.receivers.get(k);
    if (r) { r.close(); this.receivers.delete(k); }
    if (w && w.live) this._send({ type: 'video_unsubscribe', peer, source });
  }

  attach(peer: string, source: VideoSource, el: HTMLElement): HTMLCanvasElement { return this._receiver(peer, source).attach(el); }

  detach(peer: string, source: VideoSource): void {
    const r = this.receivers.get(keyOf(peer, source));
    if (r) r.detach();
  }

  private _receiver(peer: string, source: VideoSource): VideoReceiver {
    const k = keyOf(peer, source);
    let r = this.receivers.get(k);
    if (!r) {
      r = new VideoReceiver(peer, source, (p, s) => {
        const w = this.wanted.get(keyOf(p, s));
        if (w && w.live) this._send({ type: 'video_keyframe_request', peer: p, source: s });
      });
      this.receivers.set(k, r);
    }
    return r;
  }

  publications(): VideoPublication[] { return Array.from(this.remote.values()); }

  // ── wire ───────────────────────────────────────────────────

  /** Takes a parsed control message; true when it was video-only. */
  onControl(msg: any): boolean {
    switch (msg.type) {
      case 'hello_ack':
      case 'join_ack':
        if (Array.isArray(msg.video)) this._replaceRemote(msg.video);
        return false;
      case 'video_published':
        if (msg.peer === this.peerId) {
          const pub = this.publishers.get(msg.source);
          if (pub) pub.acked = true;
          this._settle(msg.source, null);
          this.emit('local-video-published', msg.source);
        } else {
          this._addRemote(msg);
        }
        return true;
      case 'video_unpublished':
        if (msg.peer === this.peerId) {
          const pub = this.publishers.get(msg.source);
          if (pub) pub.serverForgot();
        } else {
          this._removeRemote(msg.peer, msg.source);
        }
        return true;
      case 'video_layers': {
        const pub = this.publishers.get(msg.source);
        if (pub) pub.setActiveLayers(msg.layers);
        return true;
      }
      case 'keyframe_request': {
        const pub = this.publishers.get(msg.source);
        if (pub) pub.requestKeyframe(msg.layer);
        return true;
      }
      case 'video_layer':
        this.emit('videoLayerChanged', { peer: msg.peer, source: msg.source, layer: msg.layer });
        return true;
      case 'error':
        if (typeof msg.request !== 'string' || !msg.request.startsWith('video_')) return false;
        this._onError(msg);
        return true;
      default:
        return false;
    }
  }

  private _onError(msg: any): void {
    const pub = this.publishers.get(msg.source);
    if (msg.request === 'video_publish' && pub) {
      if (this.pending.has(msg.source)) {
        this._settle(msg.source, new Error(msg.error));
      } else {
        // A refused re-publish (room switch, resize): capture stops too.
        this.publishers.delete(msg.source);
        pub.stop();
        this.emit('local-video-unpublished', msg.source);
      }
    }
    if (msg.request === 'video_subscribe') {
      const w = this.wanted.get(keyOf(msg.peer, msg.source));
      if (w) w.live = false;
    }
    this.emit('video-error', { request: msg.request, peer: msg.peer || '', source: msg.source || '', error: msg.error });
  }

  private _addRemote(p: VideoPublication): void {
    const info = { peer: p.peer, source: p.source, codec: p.codec, layers: p.layers || [] };
    const k = keyOf(p.peer, p.source);
    const existed = this.remote.has(k);
    this.remote.set(k, info);
    const w = this.wanted.get(k);
    if (w && !w.live) this._sendSubscribe(w);
    if (!existed) this.emit('videoPublished', info);
  }

  private _removeRemote(peer: string, source: VideoSource): void {
    const k = keyOf(peer, source);
    const info = this.remote.get(k);
    this.remote.delete(k);
    const w = this.wanted.get(k);
    if (w) w.live = false;
    const r = this.receivers.get(k);
    if (r) r.reset();
    if (info) this.emit('videoUnpublished', { peer, source });
  }

  private _replaceRemote(list: VideoPublication[]): void {
    const next = new Set(list.map((p) => keyOf(p.peer, p.source)));
    for (const info of Array.from(this.remote.values())) {
      if (!next.has(keyOf(info.peer, info.source))) this._removeRemote(info.peer, info.source);
    }
    for (const p of list) if (p.peer !== this.peerId) this._addRemote(p);
  }

  /** One TypeVideo frame from the relay; wireBytes is its full size, for the stats. */
  onFrame(peer: string, payload: Uint8Array, wireBytes: number): void {
    if (peer === this.peerId) return;
    const frag = VideoProtocol.decodePayload(payload);
    if (!frag) return;
    this.receivers.get(keyOf(peer, VideoProtocol.sourceName(frag.source)))?.push(frag, wireBytes);
  }

  // ── lifecycle ──────────────────────────────────────────────

  /**
   * A new room: the old room's publications and subscriptions are gone,
   * and our own publications have to be announced again. Call right after
   * the join message, so the relay sees the join first.
   */
  roomChanged(): void {
    this.forgetRemote();
    for (const pub of this.publishers.values()) {
      pub.serverForgot();
      this._send(pub.publishMessage());
    }
  }

  /** Remote state only; local capture keeps running (reconnects reuse it). */
  forgetRemote(): void {
    for (const info of Array.from(this.remote.values())) this._removeRemote(info.peer, info.source);
    for (const r of this.receivers.values()) r.close();
    this.receivers.clear();
    this.wanted.clear();
    for (const pub of this.publishers.values()) pub.serverForgot();
  }

  close(): void {
    this.forgetRemote();
    for (const source of Array.from(this.pending.keys())) this._settle(source, new Error('video session closed'));
    for (const [source, pub] of this.publishers) {
      pub.stop();
      this.emit('local-video-unpublished', source);
    }
    this.publishers.clear();
  }

  stats(): VideoStats {
    const pubs: VideoStats['publishing'] = {};
    for (const [source, p] of this.publishers) {
      pubs[source] = Object.assign({ layers: p.layers.length, active: Array.from(p.active).sort() }, p.stats);
    }
    const subs: VideoStats['receiving'] = {};
    for (const [k, r] of this.receivers) {
      subs[k.replace('\u0000', '/')] = Object.assign({ layer: r.layer, width: r.width, height: r.height,
        framesLost: r.asm.framesLost }, r.stats);
    }
    return { publishing: pubs, receiving: subs };
  }
}

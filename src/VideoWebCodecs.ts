import { encode, tryDecode } from './CallumProtocol';

export type VideoSource = 'camera' | 'screen';
export interface VideoLayerSpec { height: number; kbps: number }
export interface VideoLayer extends VideoLayerSpec { layer: number; width: number }
export interface VideoPublishOptions {
  layers?: VideoLayerSpec[];
  frameRate?: number;
  keyframeIntervalMs?: number;
  maxBufferedBytes?: number;
}
export interface VideoCaptureOptions extends VideoPublishOptions { constraints?: MediaTrackConstraints }
export interface VideoOptions {
  camera?: VideoPublishOptions;
  screen?: VideoPublishOptions;
  maxBufferedBytes?: number;
}
export interface VideoSubscribeOptions { layer?: 'auto' | 0 | 1 | 2; maxLayer?: 0 | 1 | 2 }
export interface VideoPublication { peer: string; source: VideoSource; codec: 'vp8' | 'h264'; layers: VideoLayer[] }
export interface VideoError { request: string; peer?: string; source?: string; error: string }
export interface VideoLayerChange { peer: string; source: VideoSource; layer: number }
export interface VideoStats {
  publishing: Record<string, { layers: number; active: number[]; framesEncoded: number; framesSkipped: number; bytesSent: number; keyframes: number; bitrateScale: number; bitratesKbps: number[] }>;
  receiving: Record<string, { layer: number; width: number; height: number; framesLost: number; framesDecoded: number; bytesReceived: number; keyframeRequests: number }>;
}
export interface VideoEventMap {
  'videoPublished': [VideoPublication];
  'videoUnpublished': [{ peer: string; source: VideoSource }];
  'videoLayerChanged': [VideoLayerChange];
  'local-video-published': [VideoSource];
  'local-video-unpublished': [VideoSource];
  'camera-ended': [];
  'screenShareEnded': [];
  'video-error': [VideoError];
}

export const TYPE_VIDEO = 0x09;
const HEADER_BYTES = 18, MAX_PAYLOAD_BYTES = 8192, MAX_CHUNK = MAX_PAYLOAD_BYTES - HEADER_BYTES;
const MAX_FRAGMENTS = 256, MAX_LAYERS = 3, CODEC_VP8 = 1, CODEC_H264 = 2;
const SOURCE_CAMERA = 0, SOURCE_SCREEN = 1;
const SOURCES: VideoSource[] = ['camera', 'screen'];
interface VideoMeta { keyframe?: boolean; layer?: number; source?: number; codec?: number; frameSeq: number; timestampUs?: number | bigint }
export interface VideoFragment {
  keyframe: boolean; layer: number; source: number; codec: number; frameSeq: number; timestampUs: number;
  fragIndex: number; fragCount: number; data: Uint8Array;
}
type CompleteFrame = Omit<VideoFragment, 'source' | 'fragIndex' | 'fragCount'>;

export const VideoProtocol = {
  TYPE_VIDEO, HEADER_BYTES, MAX_CHUNK, MAX_FRAGMENTS, MAX_LAYERS, CODEC_VP8, CODEC_H264, SOURCE_CAMERA, SOURCE_SCREEN,
  sourceName(source: number): VideoSource | '' { return SOURCES[source] || ''; },
  parseSource(source: string): number { return SOURCES.indexOf(source as VideoSource); },
  encodePayload(f: VideoMeta & { fragIndex: number; fragCount: number; data?: Uint8Array }): Uint8Array {
    const data = f.data || new Uint8Array(0);
    const out = new Uint8Array(HEADER_BYTES + data.byteLength);
    const dv = new DataView(out.buffer);
    out[0] = (f.keyframe ? 0x80 : 0) | (((f.layer || 0) & 3) << 2) | ((f.source || 0) & 3);
    out[1] = f.codec || CODEC_VP8;
    dv.setUint32(2, f.frameSeq >>> 0, false);
    dv.setBigUint64(6, typeof f.timestampUs === 'bigint' ? f.timestampUs : BigInt(Math.max(0, Math.floor(f.timestampUs || 0))), false);
    dv.setUint16(14, f.fragIndex, false);
    dv.setUint16(16, f.fragCount, false);
    out.set(data, HEADER_BYTES);
    return out;
  },
  decodePayload(payload: Uint8Array): VideoFragment | null {
    if (!payload || payload.byteLength <= HEADER_BYTES || payload.byteLength > MAX_PAYLOAD_BYTES) return null;
    const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
    const flags = payload[0], layer = (flags >> 2) & 3, source = flags & 3, codec = payload[1];
    if ((flags & 0x70) || layer >= MAX_LAYERS || source > SOURCE_SCREEN || (codec !== CODEC_VP8 && codec !== CODEC_H264)) return null;
    const fragIndex = dv.getUint16(14, false), fragCount = dv.getUint16(16, false);
    if (fragCount < 1 || fragCount > MAX_FRAGMENTS || fragIndex >= fragCount) return null;
    return { keyframe: !!(flags & 0x80), layer, source, codec, frameSeq: dv.getUint32(2, false),
      timestampUs: Number(dv.getBigUint64(6, false)), fragIndex, fragCount, data: payload.subarray(HEADER_BYTES) };
  },
  encodeFrame(room: string, peer: string, f: VideoMeta & { fragIndex: number; fragCount: number; data?: Uint8Array }): Uint8Array {
    return encode(TYPE_VIDEO, room, peer, this.encodePayload(f));
  },
  packetize(room: string, peer: string, meta: VideoMeta, bytes: Uint8Array): Uint8Array[] | null {
    const count = Math.max(1, Math.ceil(bytes.byteLength / MAX_CHUNK));
    if (count > MAX_FRAGMENTS) return null;
    return Array.from({ length: count }, (_, i) => this.encodeFrame(room, peer, { ...meta,
      fragIndex: i, fragCount: count, data: bytes.subarray(i * MAX_CHUNK, (i + 1) * MAX_CHUNK) }));
  },
  isVideoFrame(bytes: Uint8Array): boolean {
    return !!bytes && bytes.byteLength > 3 && bytes[0] === 0xcf && bytes[1] === 0x02 && bytes[2] === TYPE_VIDEO;
  },
};

export class Reassembler {
  cur: (Omit<CompleteFrame, 'data'> & { count: number; parts: Uint8Array[]; bytes: number }) | null = null;
  needKeyframe = true;
  lastLayer = -1;
  lastSeq = -1;
  framesLost = 0;
  stalled = false;
  push(f: VideoFragment): CompleteFrame | null {
    const c = this.cur;
    if (c && (c.layer !== f.layer || c.frameSeq !== f.frameSeq)) {
      if (f.keyframe && f.fragIndex === 0) { this.framesLost++; this.cur = null; }
      else this.lose();
    }
    if (!this.cur) {
      if (f.fragIndex !== 0) { this.lose(); return null; }
      this.cur = { layer: f.layer, frameSeq: f.frameSeq, keyframe: f.keyframe, codec: f.codec,
        timestampUs: f.timestampUs, count: f.fragCount, parts: [], bytes: 0 };
    }
    const cur = this.cur;
    if (f.fragIndex !== cur.parts.length || f.fragCount !== cur.count) { this.lose(); return null; }
    cur.parts.push(f.data.slice());
    cur.bytes += f.data.byteLength;
    if (cur.parts.length < cur.count) return null;
    this.cur = null;
    const gap = cur.layer !== this.lastLayer || ((cur.frameSeq - this.lastSeq) >>> 0) !== 1;
    if (!cur.keyframe && (this.needKeyframe || gap)) {
      this.needKeyframe = true; this.framesLost++; this.stalled = true;
      return null;
    }
    this.needKeyframe = false; this.stalled = false;
    this.lastLayer = cur.layer; this.lastSeq = cur.frameSeq;
    const data = new Uint8Array(cur.bytes);
    let offset = 0;
    for (const p of cur.parts) { data.set(p, offset); offset += p.byteLength; }
    return { keyframe: cur.keyframe, layer: cur.layer, frameSeq: cur.frameSeq, timestampUs: cur.timestampUs, codec: cur.codec, data };
  }
  lose(): void { this.framesLost++; this.stalled = true; this.cur = null; this.needKeyframe = true; }
  reset(): void { this.cur = null; this.needKeyframe = true; this.stalled = false; this.lastLayer = -1; this.lastSeq = -1; }
}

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
  } catch { return false; }
}
export const DEFAULT_LAYERS: Record<VideoSource, VideoLayerSpec[]> = {
  camera: [{ height: 180, kbps: 150 }, { height: 360, kbps: 500 }, { height: 720, kbps: 1500 }],
  screen: [{ height: 540, kbps: 400 }, { height: 1080, kbps: 2000 }],
};
const even = (n: number): number => Math.max(2, Math.round(n / 2) * 2);
export function planLayers(spec: VideoLayerSpec[], srcWidth: number, srcHeight: number): VideoLayer[] {
  const aspect = srcWidth / Math.max(1, srcHeight), out: VideoLayer[] = [];
  for (const l of spec.slice(0, MAX_LAYERS).sort((a, b) => a.height - b.height)) {
    if (out.length > 0 && out[out.length - 1].height >= srcHeight) break;
    const height = even(Math.min(l.height, srcHeight));
    out.push({ layer: out.length, width: even(height * aspect), height, kbps: l.kbps });
  }
  return out;
}
interface PublisherConfig {
  source: VideoSource; stream: MediaStream; send: (bytes: Uint8Array) => void; room: () => string | null;
  peerId: string; bufferedAmount: () => number; options?: VideoPublishOptions; onError: (err: Error) => void;
}
export class VideoPublisher {
  readonly source: VideoSource;
  readonly stream: MediaStream;
  readonly track: MediaStreamTrack;
  layers: VideoLayer[] = [];
  active = new Set<number>();
  acked = false;
  encoders: VideoEncoder[] = [];
  seq = [0, 0, 0];
  forceKey = [true, true, true];
  lastKeyAt = [0, 0, 0];
  stats = { framesEncoded: 0, framesSkipped: 0, bytesSent: 0, keyframes: 0, bitrateScale: 1, bitratesKbps: [] as number[] };
  private bitrateChangedAt = -Infinity;
  private readonly nativeScreenLayers: boolean;
  onResize?: (msg: { type: string; source: VideoSource; codec: string; layers: VideoLayer[] }) => void;
  private readonly layerSpec: VideoLayerSpec[];
  private readonly fps: number;
  private readonly keyframeIntervalMs: number;
  private readonly maxBufferedBytes: number;
  private srcW = 0;
  private srcH = 0;
  private lastFrameAt = 0;
  private canvases: (OffscreenCanvas | HTMLCanvasElement)[] = [];
  private stopped = false;
  private reader?: ReadableStreamDefaultReader<VideoFrame>;
  private video?: HTMLVideoElement;
  constructor(private readonly o: PublisherConfig) {
    this.source = o.source; this.stream = o.stream; this.track = o.stream.getVideoTracks()[0];
    const opt = o.options || {};
    this.layerSpec = opt.layers || DEFAULT_LAYERS[o.source];
    this.nativeScreenLayers = o.source === 'screen' && !opt.layers;
    this.fps = opt.frameRate || (o.source === 'camera' ? 30 : 15);
    this.keyframeIntervalMs = opt.keyframeIntervalMs || 3000;
    this.maxBufferedBytes = opt.maxBufferedBytes || (1 << 20);
  }
  start(): VideoLayer[] {
    const s = this.track.getSettings();
    this.configure(s.width || 1280, s.height || 720);
    void this.pump().catch((err: Error) => this.o.onError(err));
    return this.layers;
  }
  private configure(width: number, height: number): void {
    this.srcW = width; this.srcH = height;
    this.layers = planLayers(this.nativeScreenLayers ? [{ height: height / 2, kbps: 400 }, { height, kbps: 2000 }] : this.layerSpec, width, height);
    this.stats.bitratesKbps = this.layers.map(l => Math.round(l.kbps * this.stats.bitrateScale));
    for (const e of this.encoders) { if (e.state !== 'closed') e.close(); }
    this.encoders = [];
    for (const l of this.layers) {
      const enc = new VideoEncoder({ output: (chunk) => this._onChunk(l.layer, chunk), error: this.o.onError });
      this.encoders.push(enc);
      enc.configure({ codec: 'vp8', width: l.width, height: l.height, bitrate: this.stats.bitratesKbps[l.layer] * 1000, framerate: this.fps, latencyMode: 'realtime' });
    }
    this.forceKey = [true, true, true];
  }
  publishMessage() { return { type: 'video_publish', source: this.source, codec: 'vp8', layers: this.layers }; }
  setActiveLayers(layers: number[]): void {
    const next = new Set((layers || []).filter((l) => l >= 0 && l < this.layers.length));
    for (const l of next) if (!this.active.has(l)) this.forceKey[l] = true;
    this.active = next;
  }
  requestKeyframe(layer: number): void { if (layer >= 0 && layer < MAX_LAYERS) this.forceKey[layer] = true; }
  serverForgot(): void { this.acked = false; this.active = new Set(); }
  private async pump(): Promise<void> {
    const Processor = (globalThis as typeof globalThis & {
      MediaStreamTrackProcessor?: new (o: { track: MediaStreamTrack }) => { readable: ReadableStream<VideoFrame> };
    }).MediaStreamTrackProcessor;
    // A phone's sensor is mounted sideways, so its frames carry a rotation that a <video>
    // always honours and a raw track frame may not. Take them from the element there.
    const phoneCamera = this.o.source === 'camera' && /Android/i.test(navigator.userAgent || '');
    if (typeof Processor === 'function' && !phoneCamera) {
      this.reader = new Processor({ track: this.track }).readable.getReader();
      while (!this.stopped) {
        const r = await this.reader.read().catch(() => ({ done: true as const, value: undefined }));
        if (r.done) break;
        this.onFrame(r.value);
      }
      return;
    }
    const v = document.createElement('video');
    v.muted = true; v.playsInline = true; v.srcObject = this.stream; this.video = v;
    await v.play().catch(() => {});
    const grab = () => {
      if (this.stopped) return;
      if (v.videoWidth > 0) {
        let frame: VideoFrame | null = null;
        try { frame = new VideoFrame(v, { timestamp: Math.round(performance.now() * 1000) }); } catch {}
        if (frame) this.onFrame(frame, v);
      }
      if (v.requestVideoFrameCallback) v.requestVideoFrameCallback(grab);
      else setTimeout(grab, 1000 / this.fps);
    };
    grab();
  }
  private adaptBitrate(buffered: number, now: number): void {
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
  /** image, when given, is what gets drawn in place of the frame: the <video> it came from. */
  private onFrame(frame: VideoFrame, image?: HTMLVideoElement): void {
    try {
      const now = performance.now();
      if (this.stopped || !this.acked || this.active.size === 0 || now - this.lastFrameAt < 1000 / this.fps - 2) return;
      const buffered = this.o.bufferedAmount();
      this.adaptBitrate(buffered, now);
      if (buffered > this.maxBufferedBytes * 2) { this.stats.framesSkipped++; return; }
      this.lastFrameAt = now;
      const w = image ? image.videoWidth : frame.displayWidth, h = image ? image.videoHeight : frame.displayHeight;
      // The encoder ignores a frame's rotation, so only an upright frame may skip the canvas.
      const { rotation, flip } = frame as VideoFrame & { rotation?: number; flip?: boolean };
      const upright = !image && !rotation && !flip;
      if (w !== this.srcW || h !== this.srcH) {
        this.configure(w, h);
        this.onResize?.(this.publishMessage());
        this.active = new Set([...this.active].filter((l) => l < this.layers.length));
        return;
      }
      for (const l of this.active) {
        const enc = this.encoders[l];
        if (!enc || enc.state !== 'configured' || enc.encodeQueueSize > 2) continue;
        const spec = this.layers[l];
        const keyFrame = this.forceKey[l] || now - this.lastKeyAt[l] >= this.keyframeIntervalMs;
        if (buffered > this.maxBufferedBytes && l > 0 && !keyFrame) { this.stats.framesSkipped++; continue; }
        const input = upright && spec.width === w && spec.height === h ? frame : this.scale(l, image || frame, spec, frame.timestamp);
        if (!input) continue;
        enc.encode(input, { keyFrame });
        if (input !== frame) input.close();
        if (keyFrame) { this.forceKey[l] = false; this.lastKeyAt[l] = now; }
      }
    } finally { frame.close(); }
  }
  private scale(layer: number, image: VideoFrame | HTMLVideoElement, spec: VideoLayer, timestamp: number): VideoFrame | null {
    let c = this.canvases[layer];
    if (!c || c.width !== spec.width || c.height !== spec.height) {
      c = typeof OffscreenCanvas === 'function' ? new OffscreenCanvas(spec.width, spec.height)
        : Object.assign(document.createElement('canvas'), { width: spec.width, height: spec.height });
      this.canvases[layer] = c;
    }
    (c.getContext('2d') as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D).drawImage(image, 0, 0, spec.width, spec.height);
    try { return new VideoFrame(c, { timestamp }); } catch { return null; }
  }
  _onChunk(layer: number, chunk: EncodedVideoChunk): void {
    const room = this.o.room();
    if (this.stopped || !this.acked || !room) return;
    const bytes = new Uint8Array(chunk.byteLength);
    chunk.copyTo(bytes);
    const key = chunk.type === 'key';
    const frames = VideoProtocol.packetize(room, this.o.peerId, { keyframe: key, layer, source: VideoProtocol.parseSource(this.source),
      codec: CODEC_VP8, frameSeq: ++this.seq[layer], timestampUs: chunk.timestamp }, bytes);
    if (!frames) { this.forceKey[layer] = true; return; }
    for (const f of frames) { this.o.send(f); this.stats.bytesSent += f.byteLength; }
    this.stats.framesEncoded++;
    if (key) this.stats.keyframes++;
  }
  stop(): void {
    this.stopped = true;
    for (const e of this.encoders) { if (e.state !== 'closed') e.close(); }
    this.encoders = [];
    void this.reader?.cancel().catch(() => {});
    if (this.video) { this.video.srcObject = null; this.video = undefined; }
    for (const t of this.stream.getTracks()) t.stop();
  }
}

export class VideoReceiver {
  readonly asm = new Reassembler();
  private decoder: VideoDecoder | null = null;
  private canvas: HTMLCanvasElement | null = null;
  private ownsCanvas = false;
  layer = -1;
  width = 0;
  height = 0;
  private keyAskedAt = -Infinity;
  readonly stats = { framesDecoded: 0, bytesReceived: 0, keyframeRequests: 0 };
  constructor(readonly peer: string, readonly source: VideoSource, private readonly requestKeyframe: (peer: string, source: VideoSource) => void) {}
  attach(el: HTMLElement): HTMLCanvasElement {
    this.detach();
    if (typeof HTMLCanvasElement !== 'undefined' && el instanceof HTMLCanvasElement) this.canvas = el;
    else {
      const c = document.createElement('canvas');
      c.style.width = '100%'; c.style.height = '100%'; c.style.objectFit = 'contain';
      el.appendChild(c); this.canvas = c; this.ownsCanvas = true;
    }
    return this.canvas;
  }
  detach(): void {
    if (this.canvas && this.ownsCanvas) this.canvas.remove();
    this.canvas = null; this.ownsCanvas = false;
  }
  private ensureDecoder(): VideoDecoder {
    if (this.decoder?.state === 'configured') return this.decoder;
    if (this.decoder && this.decoder.state !== 'closed') this.decoder.close();
    this.decoder = new VideoDecoder({ output: (f) => this.paint(f), error: () => { this.decoder = null; this.asm.reset(); this.askKey(); } });
    this.decoder.configure({ codec: 'vp8', optimizeForLatency: true });
    return this.decoder;
  }
  push(frag: VideoFragment, wireBytes: number): void {
    this.stats.bytesReceived += wireBytes;
    const frame = this.asm.push(frag);
    if (!frame) { if (this.asm.stalled) this.askKey(); return; }
    const dec = this.ensureDecoder();
    if (!frame.keyframe && dec.decodeQueueSize > 3) { this.asm.lose(); this.askKey(); return; }
    this.layer = frame.layer;
    dec.decode(new EncodedVideoChunk({ type: frame.keyframe ? 'key' : 'delta', timestamp: frame.timestampUs, data: frame.data }));
  }
  private askKey(): void {
    const now = performance.now();
    if (now - this.keyAskedAt < 1000) return;
    this.keyAskedAt = now; this.stats.keyframeRequests++;
    this.requestKeyframe(this.peer, this.source);
  }
  private paint(frame: VideoFrame): void {
    try {
      this.stats.framesDecoded++; this.width = frame.displayWidth; this.height = frame.displayHeight;
      const c = this.canvas;
      if (!c) return;
      if (c.width !== frame.displayWidth || c.height !== frame.displayHeight) { c.width = frame.displayWidth; c.height = frame.displayHeight; }
      c.getContext('2d')!.drawImage(frame, 0, 0);
    } finally { frame.close(); }
  }
  reset(): void {
    this.asm.reset();
    if (this.decoder && this.decoder.state !== 'closed') this.decoder.close();
    this.decoder = null; this.layer = -1;
  }
  close(): void { this.reset(); this.detach(); }
}

const keyOf = (peer: string, source: string): string => peer + '\u0000' + source;
interface Wanted { peer: string; source: VideoSource; layer: 'auto' | 0 | 1 | 2; maxLayer?: number; live: boolean }
type VideoControl =
  | { type: 'hello_ack' | 'join_ack'; video: VideoPublication[] }
  | ({ type: 'video_published' } & VideoPublication)
  | { type: 'video_unpublished'; peer: string; source: VideoSource }
  | { type: 'video_layers'; source: VideoSource; layers: number[] }
  | { type: 'keyframe_request'; source: VideoSource; layer: number }
  | ({ type: 'video_layer' } & VideoLayerChange)
  | ({ type: 'error' } & VideoError);
interface SessionConfig {
  peerId: string; sendText: (text: string) => void; sendBinary: (bytes: ArrayBuffer) => void;
  room: () => string | null; bufferedAmount: () => number;
  emit: <K extends keyof VideoEventMap>(event: K, ...args: VideoEventMap[K]) => void;
  options?: VideoOptions;
}
export class VideoSession {
  readonly publishers = new Map<VideoSource, VideoPublisher>();
  readonly remote = new Map<string, VideoPublication>();
  readonly receivers = new Map<string, VideoReceiver>();
  readonly wanted = new Map<string, Wanted>();
  private readonly pending = new Map<VideoSource, { resolve: (stream: MediaStream) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout>; stream: MediaStream }>();
  constructor(private readonly o: SessionConfig) {}
  private send(msg: object): void { this.o.sendText(JSON.stringify(msg)); }
  async publish(source: VideoSource, stream: MediaStream, options?: VideoPublishOptions): Promise<MediaStream> {
    if (!isVideoSupported()) throw new Error('this browser has no WebCodecs video encoder');
    const existing = this.publishers.get(source);
    if (existing) return existing.stream;
    const opt = { maxBufferedBytes: this.o.options?.maxBufferedBytes, ...this.o.options?.[source], ...options };
    const pub = new VideoPublisher({ source, stream, options: opt, peerId: this.o.peerId, room: this.o.room,
      bufferedAmount: this.o.bufferedAmount, send: (bytes) => this.o.sendBinary(bytes.buffer as ArrayBuffer),
      onError: (err) => this.o.emit('video-error', { request: 'encode', source, error: err.message || String(err) }) });
    pub.onResize = (msg) => { pub.acked = false; this.send(msg); };
    pub.track.addEventListener('ended', () => {
      if (this.publishers.get(source) !== pub) return;
      this.unpublish(source);
      if (source === 'screen') this.o.emit('screenShareEnded'); else this.o.emit('camera-ended');
    });
    this.publishers.set(source, pub);
    try { pub.start(); } catch (err) { this.publishers.delete(source); pub.stop(); throw err; }
    this.send(pub.publishMessage());
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.settle(source, new Error('relay did not answer video_publish')), 5000);
      this.pending.set(source, { resolve, reject, timer, stream });
    });
  }
  private settle(source: VideoSource, err: Error | null): void {
    const p = this.pending.get(source);
    if (!p) return;
    this.pending.delete(source); clearTimeout(p.timer);
    if (!err) { p.resolve(p.stream); return; }
    const pub = this.publishers.get(source);
    if (pub) { this.publishers.delete(source); pub.stop(); this.o.emit('local-video-unpublished', source); }
    p.reject(err);
  }
  unpublish(source: VideoSource): boolean {
    const pub = this.publishers.get(source);
    if (!pub) return false;
    this.publishers.delete(source);
    this.settle(source, new Error(source + ' unpublished before the relay answered'));
    pub.stop(); this.send({ type: 'video_unpublish', source });
    this.o.emit('local-video-unpublished', source);
    return true;
  }
  localStream(source: VideoSource): MediaStream | null { return this.publishers.get(source)?.stream || null; }
  subscribe(peer: string, source: VideoSource, opts: VideoSubscribeOptions = {}): void {
    const w: Wanted = { peer, source, layer: opts.layer === undefined ? 'auto' : opts.layer, maxLayer: opts.maxLayer, live: false };
    const prev = this.wanted.get(keyOf(peer, source));
    if (prev?.live && prev.layer === w.layer && prev.maxLayer === w.maxLayer) return;
    this.wanted.set(keyOf(peer, source), w); this.receiver(peer, source);
    if (this.remote.has(keyOf(peer, source))) this.sendSubscribe(w);
  }
  private sendSubscribe(w: Wanted): void {
    w.live = true;
    this.send({ type: 'video_subscribe', peer: w.peer, source: w.source, layer: w.layer,
      ...(typeof w.maxLayer === 'number' ? { max_layer: w.maxLayer } : {}) });
  }
  unsubscribe(peer: string, source: VideoSource): void {
    const k = keyOf(peer, source), w = this.wanted.get(k);
    this.wanted.delete(k); this.receivers.get(k)?.close(); this.receivers.delete(k);
    if (w?.live) this.send({ type: 'video_unsubscribe', peer, source });
  }
  attach(peer: string, source: VideoSource, el: HTMLElement): HTMLCanvasElement { return this.receiver(peer, source).attach(el); }
  detach(peer: string, source: VideoSource): void { this.receivers.get(keyOf(peer, source))?.detach(); }
  private receiver(peer: string, source: VideoSource): VideoReceiver {
    const k = keyOf(peer, source);
    let r = this.receivers.get(k);
    if (!r) {
      r = new VideoReceiver(peer, source, (p, s) => {
        if (this.wanted.get(keyOf(p, s))?.live) this.send({ type: 'video_keyframe_request', peer: p, source: s });
      });
      this.receivers.set(k, r);
    }
    return r;
  }
  publications(): VideoPublication[] { return [...this.remote.values()]; }
  onControlText(text: string): boolean {
    if (!text.includes('video') && !text.includes('keyframe')) return false;
    let msg: VideoControl;
    try { msg = JSON.parse(text); } catch { return false; }
    if (!msg || typeof msg !== 'object') return false;
    switch (msg.type) {
      case 'hello_ack': case 'join_ack':
        if (Array.isArray(msg.video)) this.replaceRemote(msg.video);
        return false;
      case 'video_published':
        if (msg.peer === this.o.peerId) {
          const pub = this.publishers.get(msg.source);
          if (pub) pub.acked = true;
          this.settle(msg.source, null); this.o.emit('local-video-published', msg.source);
        } else this.addRemote(msg);
        return true;
      case 'video_unpublished':
        if (msg.peer === this.o.peerId) this.publishers.get(msg.source)?.serverForgot();
        else this.removeRemote(msg.peer, msg.source);
        return true;
      case 'video_layers': this.publishers.get(msg.source)?.setActiveLayers(msg.layers); return true;
      case 'keyframe_request': this.publishers.get(msg.source)?.requestKeyframe(msg.layer); return true;
      case 'video_layer': this.o.emit('videoLayerChanged', { peer: msg.peer, source: msg.source, layer: msg.layer }); return true;
      case 'error':
        if (typeof msg.request !== 'string' || !msg.request.startsWith('video_')) return false;
        this.onError(msg); return true;
      default: return false;
    }
  }
  private onError(msg: VideoError): void {
    const source = msg.source as VideoSource;
    if (msg.request === 'video_publish' && this.publishers.has(source)) {
      if (this.pending.has(source)) this.settle(source, new Error(msg.error));
      else {
        const pub = this.publishers.get(source)!;
        this.publishers.delete(source); pub.stop(); this.o.emit('local-video-unpublished', source);
      }
    }
    if (msg.request === 'video_subscribe') {
      const w = this.wanted.get(keyOf(msg.peer || '', source));
      if (w) w.live = false;
    }
    this.o.emit('video-error', { request: msg.request, peer: msg.peer || '', source: msg.source || '', error: msg.error });
  }
  private addRemote(p: VideoPublication): void {
    const info = { peer: p.peer, source: p.source, codec: p.codec, layers: p.layers || [] };
    const k = keyOf(p.peer, p.source), existed = this.remote.has(k);
    this.remote.set(k, info);
    const w = this.wanted.get(k);
    if (w && !w.live) this.sendSubscribe(w);
    if (!existed) this.o.emit('videoPublished', info);
  }
  private removeRemote(peer: string, source: VideoSource): void {
    const k = keyOf(peer, source), info = this.remote.get(k);
    this.remote.delete(k);
    const w = this.wanted.get(k);
    if (w) w.live = false;
    this.receivers.get(k)?.reset();
    if (info) this.o.emit('videoUnpublished', { peer, source });
  }
  private replaceRemote(list: VideoPublication[]): void {
    const next = new Set(list.map((p) => keyOf(p.peer, p.source)));
    for (const p of this.remote.values()) if (!next.has(keyOf(p.peer, p.source))) this.removeRemote(p.peer, p.source);
    for (const p of list) if (p.peer !== this.o.peerId) this.addRemote(p);
  }
  tryHandleBinary(bytes: Uint8Array): boolean {
    if (!VideoProtocol.isVideoFrame(bytes)) return false;
    const pkt = tryDecode(bytes);
    if (!pkt || pkt.peer === this.o.peerId) return true;
    const frag = VideoProtocol.decodePayload(pkt.payload);
    if (!frag) return true;
    this.receivers.get(keyOf(pkt.peer, VideoProtocol.sourceName(frag.source)))?.push(frag, bytes.byteLength);
    return true;
  }
  roomChanged(): void {
    this.forgetRemote();
    for (const pub of this.publishers.values()) { pub.serverForgot(); this.send(pub.publishMessage()); }
  }
  forgetRemote(): void {
    for (const p of [...this.remote.values()]) this.removeRemote(p.peer, p.source);
    for (const r of this.receivers.values()) r.close();
    this.receivers.clear(); this.wanted.clear();
    for (const pub of this.publishers.values()) pub.serverForgot();
  }
  close(): void {
    this.forgetRemote();
    for (const source of [...this.pending.keys()]) this.settle(source, new Error('video session closed'));
    for (const [source, pub] of this.publishers) { pub.stop(); this.o.emit('local-video-unpublished', source); }
    this.publishers.clear();
  }
  stats(): VideoStats {
    const publishing: VideoStats['publishing'] = {}, receiving: VideoStats['receiving'] = {};
    for (const [source, p] of this.publishers) publishing[source] = { layers: p.layers.length, active: [...p.active].sort(), ...p.stats };
    for (const [k, r] of this.receivers) receiving[k.replace('\u0000', '/')] = { layer: r.layer, width: r.width, height: r.height, framesLost: r.asm.framesLost, ...r.stats };
    return { publishing, receiving };
  }
}

// Copyright Cloudfort. All Rights Reserved.

/**
 * Video wire format: camera and screen share as v2 frame type 0x09.
 *
 *   video payload = [flags][codec][4B frameSeq][8B timestampUs][2B fragIndex][2B fragCount][chunk]
 *   flags  bit7 keyframe · bits2-3 layer (0..2) · bits0-1 source (0 camera, 1 screen) · bits4-6 zero
 *   codec  1 VP8 · 2 H.264
 *
 * Everything big-endian. Every fragment of a keyframe carries the keyframe bit.
 * Kept in step with the relay's `web/callum-video.js` and `internal/protocol/video.go`.
 */

import { encode } from './CallumProtocol';

export type VideoSource = 'camera' | 'screen';

export interface VideoFragment {
  keyframe: boolean;
  layer: number;
  source: number;
  codec: number;
  frameSeq: number;
  timestampUs: number;
  fragIndex: number;
  fragCount: number;
  data: Uint8Array;
}

export type VideoFragmentInput = Partial<Omit<VideoFragment, 'timestampUs'>> &
  Pick<VideoFragment, 'frameSeq' | 'fragIndex' | 'fragCount'> & { timestampUs?: number | bigint };

export type VideoFrameMeta = Omit<VideoFragmentInput, 'fragIndex' | 'fragCount' | 'data'>;

/** One whole encoded frame, put back together. */
export interface EncodedFrame {
  keyframe: boolean;
  layer: number;
  frameSeq: number;
  timestampUs: number;
  codec: number;
  data: Uint8Array;
}

interface PartialFrame extends Omit<EncodedFrame, 'data'> {
  count: number;
  parts: Uint8Array[];
  bytes: number;
}

export const TYPE_VIDEO = 0x09;
const HEADER_BYTES = 18;
const MAX_PAYLOAD_BYTES = 8192;
const MAX_CHUNK = MAX_PAYLOAD_BYTES - HEADER_BYTES;
const MAX_FRAGMENTS = 256;
export const MAX_LAYERS = 3;
export const CODEC_VP8 = 1;
const CODEC_H264 = 2;
const SOURCE_CAMERA = 0;
const SOURCE_SCREEN = 1;
const SOURCES: readonly VideoSource[] = ['camera', 'screen'];

export const VideoProtocol = {
  TYPE_VIDEO, HEADER_BYTES, MAX_CHUNK, MAX_FRAGMENTS, MAX_LAYERS,
  CODEC_VP8, CODEC_H264, SOURCE_CAMERA, SOURCE_SCREEN,

  sourceName(source: number): VideoSource | '' { return SOURCES[source] || ''; },
  parseSource(name: string): number { return SOURCES.indexOf(name as VideoSource); },

  /** One TypeVideo payload. */
  encodePayload(f: VideoFragmentInput): Uint8Array {
    const data = f.data || new Uint8Array(0);
    const out = new Uint8Array(HEADER_BYTES + data.byteLength);
    const dv = new DataView(out.buffer);
    out[0] = (f.keyframe ? 0x80 : 0) | (((f.layer || 0) & 3) << 2) | ((f.source || 0) & 3);
    out[1] = f.codec || CODEC_VP8;
    dv.setUint32(2, f.frameSeq >>> 0, false);
    const ts = typeof f.timestampUs === 'bigint' ? f.timestampUs : BigInt(Math.max(0, Math.floor(f.timestampUs || 0)));
    dv.setBigUint64(6, ts, false);
    dv.setUint16(14, f.fragIndex, false);
    dv.setUint16(16, f.fragCount, false);
    out.set(data, HEADER_BYTES);
    return out;
  },

  /** Same checks as the relay; null for anything it would refuse. */
  decodePayload(payload: Uint8Array | null | undefined): VideoFragment | null {
    if (!payload || payload.byteLength <= HEADER_BYTES || payload.byteLength > MAX_PAYLOAD_BYTES) return null;
    const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
    const flags = payload[0];
    if (flags & 0x70) return null;
    const layer = (flags >> 2) & 3;
    const source = flags & 3;
    const codec = payload[1];
    if (layer >= MAX_LAYERS || source > SOURCE_SCREEN || (codec !== CODEC_VP8 && codec !== CODEC_H264)) return null;
    const fragIndex = dv.getUint16(14, false);
    const fragCount = dv.getUint16(16, false);
    if (fragCount < 1 || fragCount > MAX_FRAGMENTS || fragIndex >= fragCount) return null;
    return {
      keyframe: (flags & 0x80) !== 0,
      layer, source, codec,
      frameSeq: dv.getUint32(2, false),
      timestampUs: Number(dv.getBigUint64(6, false)),
      fragIndex, fragCount,
      data: payload.subarray(HEADER_BYTES),
    };
  },

  encodeFrame(roomId: string, peerId: string, f: VideoFragmentInput): Uint8Array {
    return encode(TYPE_VIDEO, roomId, peerId, this.encodePayload(f));
  },

  /** Split one encoded frame into wire-ready v2 frames. */
  packetize(roomId: string, peerId: string, meta: VideoFrameMeta, bytes: Uint8Array): Uint8Array[] | null {
    const count = Math.max(1, Math.ceil(bytes.byteLength / MAX_CHUNK));
    if (count > MAX_FRAGMENTS) return null;
    const out = new Array<Uint8Array>(count);
    for (let i = 0; i < count; i++) {
      out[i] = this.encodeFrame(roomId, peerId, Object.assign({}, meta, {
        fragIndex: i, fragCount: count,
        data: bytes.subarray(i * MAX_CHUNK, Math.min(bytes.byteLength, (i + 1) * MAX_CHUNK)),
      }));
    }
    return out;
  },

  isVideoFrame(bytes: Uint8Array | null | undefined): boolean {
    return !!bytes && bytes.byteLength > 3 && bytes[0] === 0xcf && bytes[1] === 0x02 && bytes[2] === TYPE_VIDEO;
  },
};

/**
 * Turns fragments back into frames for one (peer, source). The relay keeps
 * the order and forwards whole frames or nothing, except when a subscriber's
 * queue overflows mid-frame; then the frame is incomplete, and every delta
 * until the next keyframe is useless. needKeyframe says so.
 */
export class Reassembler {
  private cur: PartialFrame | null = null;
  needKeyframe = true;
  private lastLayer = -1;
  private lastSeq = -1;
  framesLost = 0;
  // True only after a real loss. The initial needKeyframe is not one: the
  // relay starts every subscription on a keyframe by itself.
  stalled = false;

  /** A complete frame, or null while one is still being assembled. */
  push(f: VideoFragment): EncodedFrame | null {
    const c = this.cur;
    if (c && (c.layer !== f.layer || c.frameSeq !== f.frameSeq)) {
      // A keyframe cutting in (a layer switch) recovers by itself.
      if (f.keyframe && f.fragIndex === 0) { this.framesLost++; this.cur = null; } else this.lose();
    }
    if (!this.cur) {
      if (f.fragIndex !== 0) { this.lose(); return null; }
      this.cur = { layer: f.layer, frameSeq: f.frameSeq, keyframe: f.keyframe, codec: f.codec,
        timestampUs: f.timestampUs, count: f.fragCount, parts: [], bytes: 0 };
    }
    const cur = this.cur;
    if (f.fragIndex !== cur.parts.length || f.fragCount !== cur.count) { this.lose(); return null; }
    cur.parts.push(f.data.slice(0));
    cur.bytes += f.data.byteLength;
    if (cur.parts.length < cur.count) return null;

    this.cur = null;
    const gap = cur.layer !== this.lastLayer || ((cur.frameSeq - this.lastSeq) >>> 0) !== 1;
    if (!cur.keyframe && (this.needKeyframe || gap)) {
      this.needKeyframe = true;
      this.framesLost++;
      this.stalled = true;
      return null;
    }
    this.needKeyframe = false;
    this.stalled = false;
    this.lastLayer = cur.layer;
    this.lastSeq = cur.frameSeq;
    const data = new Uint8Array(cur.bytes);
    let o = 0;
    for (const p of cur.parts) { data.set(p, o); o += p.byteLength; }
    return { keyframe: cur.keyframe, layer: cur.layer, frameSeq: cur.frameSeq,
      timestampUs: cur.timestampUs, codec: cur.codec, data };
  }

  /** Something between the last good frame and the next keyframe is gone. */
  lose(): void {
    this.framesLost++;
    this.stalled = true;
    this.cur = null;
    this.needKeyframe = true;
  }

  reset(): void {
    this.cur = null;
    this.needKeyframe = true;
    this.stalled = false;
    this.lastLayer = -1;
    this.lastSeq = -1;
  }
}

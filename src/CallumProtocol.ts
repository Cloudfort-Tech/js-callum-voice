// Copyright Cloudfort. All Rights Reserved.

/**
 * Callum protocol v2 framing — byte-identical to the Go relay, the .NET,
 * Java and Unity SDKs and the served `callum-v2.js`:
 *
 *   [1B magic=0xCF][1B version=0x02][1B type][1B roomLen][room][1B peerLen][peer][payload]
 *   audio payload = [4B big-endian seq][Opus packet | int16 little-endian mono PCM]
 *   types: 01 handshake 02 audio 03 spatial 04 ping 05 pong 06 bye 07 ack 08 error
 *
 * This module is carrier-agnostic: the same bytes travel over a WebSocket
 * binary message (browsers have no raw UDP) or a UDP datagram (native SDKs),
 * and the relay does not care which one a v2 frame arrived on.
 */

// ── Constants ────────────────────────────────────────────────────────

export const PROTO_MAGIC = 0xcf;
export const PROTO_VERSION = 0x02;

export const TYPE_HANDSHAKE = 0x01;
export const TYPE_AUDIO = 0x02;
export const TYPE_SPATIAL = 0x03;
export const TYPE_PING = 0x04;
export const TYPE_PONG = 0x05;
export const TYPE_BYE = 0x06;
export const TYPE_ACK = 0x07;
export const TYPE_ERROR = 0x08;

export const CODEC_OPUS = 'opus';
export const CODEC_PCM16 = 'pcm16';
export type CallumCodec = typeof CODEC_OPUS | typeof CODEC_PCM16;

/** Bytes of the big-endian sequence header in an audio payload. */
export const SEQ_BYTES = 4;

/** The relay truncates ids to fit the one-byte length header. */
export const MAX_ID_BYTES = 255;

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8');

/** Monotonic wall clock in nanoseconds; the pong echoes our stamp back. */
export function nowNs(): number {
  return Math.round((performance.timeOrigin + performance.now()) * 1e6);
}

export function utf8Encode(value: string): Uint8Array {
  return utf8Encoder.encode(value || '');
}

export function utf8Decode(bytes: Uint8Array): string {
  return utf8Decoder.decode(bytes);
}

// ── Ids ──────────────────────────────────────────────────────────────

/**
 * Ids are UTF-8 bytes (the Go relay keys rooms on raw `[]byte(id)`, so a
 * Persian room name matches across clients). Lengths travel in one byte: an
 * over-long id is clamped to 255 bytes on a code-point boundary — never
 * mid-character, which would corrupt the id — and the header is never
 * smaller than the bytes actually written.
 */
export function clampId(value: string): Uint8Array {
  const bytes = utf8Encode(value);
  if (bytes.length <= MAX_ID_BYTES) return bytes;
  let end = MAX_ID_BYTES;
  // Back off continuation bytes (10xxxxxx) so the id ends on a boundary.
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end);
}

// ── Frames ───────────────────────────────────────────────────────────

export interface V2Packet {
  version: number;
  type: number;
  room: string;
  peer: string;
  payload: Uint8Array;
}

/** True when the bytes start with the v2 magic and version. */
export function isV2(bytes: Uint8Array | ArrayBuffer | null | undefined): boolean {
  if (!bytes) return false;
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  return view.byteLength >= 2 && view[0] === PROTO_MAGIC && view[1] === PROTO_VERSION;
}

/** Encode a v2 frame: [magic][version][type][roomLen][room][peerLen][peer][payload]. */
export function encode(
  type: number,
  roomId: string,
  peerId: string,
  payload?: Uint8Array,
): Uint8Array {
  const room = clampId(String(roomId || ''));
  const peer = clampId(String(peerId || ''));
  const len = payload ? payload.byteLength : 0;
  const buf = new Uint8Array(3 + 1 + room.length + 1 + peer.length + len);
  let o = 0;
  buf[o++] = PROTO_MAGIC;
  buf[o++] = PROTO_VERSION;
  buf[o++] = type;
  buf[o++] = room.length;
  buf.set(room, o);
  o += room.length;
  buf[o++] = peer.length;
  buf.set(peer, o);
  o += peer.length;
  if (payload && len) buf.set(payload, o);
  return buf;
}

/** Audio frame: payload = [4B big-endian seq][opus packet | int16-LE mono pcm]. */
export function encodeAudio(
  roomId: string,
  peerId: string,
  seq: number,
  frame: Uint8Array,
): Uint8Array {
  const payload = new Uint8Array(SEQ_BYTES + frame.byteLength);
  new DataView(payload.buffer).setUint32(0, seq >>> 0, false);
  payload.set(frame, SEQ_BYTES);
  return encode(TYPE_AUDIO, roomId, peerId, payload);
}

/**
 * Spatial frame: payload JSON is `{"x":..,"y":..,"z":..,"gain":..}` in exactly
 * this key order — the relay's Go marshaller emits that layout and the shared
 * test vectors pin it.
 */
export function encodeSpatial(
  roomId: string,
  peerId: string,
  x: number,
  y: number,
  z: number,
  gain: number = 1,
): Uint8Array {
  return encode(
    TYPE_SPATIAL,
    roomId,
    peerId,
    utf8Encode(JSON.stringify({ x, y, z, gain })),
  );
}

/** Handshake frame payload: the JSON the relay's v2 handshake parser expects. */
export interface HandshakePayload {
  token: string;
  room: string;
  peer: string;
  proto: number;
  codec: CallumCodec;
  frame_ms: number;
  spatial: boolean;
  bitrate_bps: number;
  client_ts_ns: number;
}

export function encodeHandshake(hs: HandshakePayload): Uint8Array {
  const payload: HandshakePayload = {
    token: hs.token,
    room: hs.room,
    peer: hs.peer,
    proto: PROTO_VERSION === 0x02 ? 2 : hs.proto,
    codec: hs.codec,
    frame_ms: hs.frame_ms,
    spatial: hs.spatial,
    bitrate_bps: hs.bitrate_bps,
    client_ts_ns: hs.client_ts_ns,
  };
  // The frame header carries our ids; the JSON repeats them like the native SDKs.
  return encode(TYPE_HANDSHAKE, hs.room, hs.peer, utf8Encode(JSON.stringify(payload)));
}

/**
 * RTT payload for ping/pong: two big-endian int64 nanosecond stamps
 * (client, server). Nanoseconds exceed Number precision, so they cross
 * this boundary as BigInt.
 */
export function encodeRTT(clientTsNs: bigint | number, serverTsNs: bigint | number): Uint8Array {
  const buf = new Uint8Array(16);
  const view = new DataView(buf.buffer);
  view.setBigInt64(0, BigInt(clientTsNs), false);
  view.setBigInt64(8, BigInt(serverTsNs), false);
  return buf;
}

export function encodePing(roomId: string, peerId: string, clientTsNs: bigint | number): Uint8Array {
  return encode(TYPE_PING, roomId, peerId, encodeRTT(clientTsNs, 0));
}

/** Split an audio payload into its sequence number and encoded frame. */
export function readAudioSeq(payload: Uint8Array): { seq: number; frame: Uint8Array } | null {
  if (payload.byteLength < SEQ_BYTES) return null;
  return {
    seq: new DataView(payload.buffer, payload.byteOffset, payload.byteLength).getUint32(0, false),
    frame: payload.subarray(SEQ_BYTES),
  };
}

/**
 * Read an RTT payload. The native SDKs write 16 bytes (client, server);
 * a legacy 8-byte stamp-only payload is also accepted.
 */
export function readRtt(payload: Uint8Array): { clientTsNs: bigint; serverTsNs: bigint } | null {
  if (payload.byteLength < 8) return null;
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const clientTsNs = view.getBigInt64(0, false);
  const serverTsNs = payload.byteLength >= 16 ? view.getBigInt64(8, false) : 0n;
  return { clientTsNs, serverTsNs };
}

/** Round-trip time in microseconds from a pong payload stamped with our clock. */
export function rttMicros(payload: Uint8Array): number | null {
  const rtt = readRtt(payload);
  if (!rtt) return null;
  return Math.max(0, Math.round((Number(BigInt(nowNs()) - rtt.clientTsNs)) / 1000));
}

/** Returns null for anything that is not a well-formed v2 frame. */
export function tryDecode(buffer: Uint8Array | ArrayBuffer): V2Packet | null {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  if (bytes.byteLength < 5) return null;
  if (bytes[0] !== PROTO_MAGIC || bytes[1] !== PROTO_VERSION) return null;

  const roomLen = bytes[3];
  const peerAt = 4 + roomLen;
  if (bytes.byteLength < peerAt + 1) return null;
  const peerLen = bytes[peerAt];
  const payloadAt = peerAt + 1 + peerLen;
  if (bytes.byteLength < payloadAt) return null;

  return {
    version: bytes[1],
    type: bytes[2],
    room: utf8Decode(bytes.subarray(4, peerAt)),
    peer: utf8Decode(bytes.subarray(peerAt + 1, payloadAt)),
    payload: bytes.subarray(payloadAt),
  };
}

export function toHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, '0');
  return out;
}

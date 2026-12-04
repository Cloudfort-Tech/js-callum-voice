// Copyright Cloudfort. All Rights Reserved.
//
// Protocol v2 wire-format tests, run with plain Node (v24 strips the TS types
// from src/*.ts at import). The three hex vectors are the ones asserted by the
// Go relay's TestWebSDKFramesMatchServerEncoder and the Java SDK — captured
// from the shared encoder, they fail the moment any client changes the layout.
//
//   node test/protocol.test.mjs

import assert from 'node:assert/strict';
import {
  PROTO_MAGIC,
  PROTO_VERSION,
  TYPE_AUDIO,
  TYPE_SPATIAL,
  TYPE_PING,
  clampId,
  encode,
  encodeAudio,
  encodeSpatial,
  encodeRTT,
  encodeHandshake,
  isV2,
  tryDecode,
  readAudioSeq,
  readRtt,
  toHex,
} from '../src/CallumProtocol.ts';

let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`ok   ${name}`);
  } catch (err) {
    console.error(`FAIL ${name}`);
    console.error(err);
    process.exitCode = 1;
  }
}

const AUDIO_HEX =
  'cf020207726f6f6d2d343206706565722d4112345678e803d007b80ba00f88137017581b401f';
const SPATIAL_HEX =
  'cf020307726f6f6d2d343206706565722d417b2278223a312e352c2279223a302c227a223a2d322e32352c226761696e223a317d';
const PING_HEX = 'cf02040172017017979cfe362a000017979cfe362be240';

/** int16 little-endian mono PCM, exactly the Go test fixture (1000..8000 step 1000). */
function pcmLe(samples) {
  const buf = new Uint8Array(samples.length * 2);
  const view = new DataView(buf.buffer);
  for (let i = 0; i < samples.length; i++) view.setInt16(i * 2, samples[i], true);
  return buf;
}

// ── Vector 1: audio frame ────────────────────────────────────────────

test('audio frame matches the shared hex vector', () => {
  const frame = pcmLe([1000, 2000, 3000, 4000, 5000, 6000, 7000, 8000]);
  const bytes = encodeAudio('room-42', 'peer-A', 0x12345678, frame);
  assert.equal(toHex(bytes), AUDIO_HEX);
});

test('audio frame decodes back into fields', () => {
  const wire = Uint8Array.from(AUDIO_HEX.match(/../g).map((h) => parseInt(h, 16)));
  assert.equal(isV2(wire), true);
  const pkt = tryDecode(wire);
  assert.ok(pkt, 'tryDecode returned null');
  assert.equal(pkt.version, PROTO_VERSION);
  assert.equal(pkt.type, TYPE_AUDIO);
  assert.equal(pkt.room, 'room-42');
  assert.equal(pkt.peer, 'peer-A');
  const audio = readAudioSeq(pkt.payload);
  assert.ok(audio);
  assert.equal(audio.seq, 305419896, 'seq must be 0x12345678');
  assert.deepEqual(
    Array.from(new Int16Array(audio.frame.buffer, audio.frame.byteOffset, 8)),
    [1000, 2000, 3000, 4000, 5000, 6000, 7000, 8000],
  );
});

test('sequence header is 4-byte big-endian', () => {
  const bytes = encodeAudio('r', 'p', 1, pcmLe([0]));
  // header: magic version type roomLen 'r' peerLen 'p' -> seq at offset 7
  assert.deepEqual(Array.from(bytes.subarray(7, 11)), [0x00, 0x00, 0x00, 0x01]);
  const big = encodeAudio('r', 'p', 0xdeadbeef, pcmLe([0]));
  assert.deepEqual(Array.from(big.subarray(7, 11)), [0xde, 0xad, 0xbe, 0xef]);
});

// ── Vector 2: spatial frame ──────────────────────────────────────────

test('spatial frame matches the shared hex vector', () => {
  const bytes = encodeSpatial('room-42', 'peer-A', 1.5, 0, -2.25, 1);
  assert.equal(toHex(bytes), SPATIAL_HEX);
});

test('spatial frame decodes back into JSON position fields', () => {
  const wire = Uint8Array.from(SPATIAL_HEX.match(/../g).map((h) => parseInt(h, 16)));
  const pkt = tryDecode(wire);
  assert.equal(pkt.type, TYPE_SPATIAL);
  assert.equal(pkt.room, 'room-42');
  assert.equal(pkt.peer, 'peer-A');
  const pos = JSON.parse(new TextDecoder().decode(pkt.payload));
  assert.deepEqual(pos, { x: 1.5, y: 0, z: -2.25, gain: 1 });
});

// ── Vector 3: ping frame ─────────────────────────────────────────────

test('ping frame matches the shared hex vector', () => {
  const bytes = encode(
    TYPE_PING,
    'r',
    'p',
    encodeRTT(1700000000000000000n, 1700000000000123456n),
  );
  assert.equal(toHex(bytes), PING_HEX);
});

test('ping RTT payload decodes as two big-endian int64 stamps', () => {
  const wire = Uint8Array.from(PING_HEX.match(/../g).map((h) => parseInt(h, 16)));
  const pkt = tryDecode(wire);
  assert.equal(pkt.type, TYPE_PING);
  assert.equal(pkt.room, 'r');
  assert.equal(pkt.peer, 'p');
  const rtt = readRtt(pkt.payload);
  assert.equal(rtt.clientTsNs, 1700000000000000000n);
  assert.equal(rtt.serverTsNs, 1700000000000123456n);
});

test('8-byte RTT payload is accepted (legacy stamp-only form)', () => {
  const short = encodeRTT(8500000000000000000n, 0n).subarray(0, 8);
  const rtt = readRtt(short);
  assert.equal(rtt.clientTsNs, 8500000000000000000n);
  assert.equal(rtt.serverTsNs, 0n);
});

// ── Ids: UTF-8, boundary-safe clamping ───────────────────────────────

test('persian room and peer ids round-trip byte-identically', () => {
  const room = 'اتاق-گیم-۴۲';
  const peer = 'هم‌صحبت-یک';
  const bytes = encodeAudio(room, peer, 5, pcmLe([1, 2, 3]));
  const pkt = tryDecode(bytes);
  assert.equal(pkt.room, room);
  assert.equal(pkt.peer, peer);
  // The header must announce the exact UTF-8 byte length actually written.
  assert.equal(bytes[3], new TextEncoder().encode(room).length);
  assert.equal(bytes[4 + bytes[3]], new TextEncoder().encode(peer).length);
});

test('ids longer than 255 bytes clamp to 255 (like the Go encoder)', () => {
  const long = 'x'.repeat(300);
  const frame = encode(TYPE_AUDIO, long, long, pcmLe([7]));
  assert.equal(frame[3], 255, 'roomLen header must be 255');
  assert.equal(frame[4 + 255], 255, 'peerLen header must be 255');
  // 3 + 1 + 255 + 1 + 255 + payload(2) — matches Go TestWebSDKTruncatesIdsLikeTheServer.
  assert.equal(frame.length, 3 + 1 + 255 + 1 + 255 + 2);
});

test('clamp never splits a multi-byte code point', () => {
  // 254 ASCII bytes + a 2-byte character would land the 255 boundary inside
  // the character; the clamp must back off to the code-point boundary.
  const split = 'x'.repeat(254) + 'ا';
  const clamped = clampId(split);
  assert.equal(clamped.length, 254);
  assert.equal(new TextDecoder().decode(clamped), 'x'.repeat(254));
  // Exactly 255 bytes stays 255 — no premature backing-off.
  const exact = clampId('x'.repeat(255));
  assert.equal(exact.length, 255);
  // Round-trip through a real frame: header length == written length.
  const frame = encode(TYPE_AUDIO, split, 'p', new Uint8Array(0));
  assert.equal(frame[3], clamped.length);
});

// ── Framing basics ───────────────────────────────────────────────────

test('isV2 separates v2 from legacy v1 frames', () => {
  assert.equal(isV2(Uint8Array.from([PROTO_MAGIC, PROTO_VERSION, TYPE_AUDIO])), true);
  // v1: [roomLen][room]... a 7-byte room starting 'room-42' — first byte 0x07,
  // not the 0xCF magic.
  assert.equal(isV2(Uint8Array.from([0x07, 0x72, 0x6f, 0x6f, 0x6d])), false);
  assert.equal(isV2(new Uint8Array(0)), false);
  assert.equal(isV2(null), false);
});

test('tryDecode rejects malformed frames', () => {
  assert.equal(tryDecode(new Uint8Array([PROTO_MAGIC])), null, 'too short');
  assert.equal(
    tryDecode(Uint8Array.from([PROTO_MAGIC, 0x03, TYPE_AUDIO, 0x00, 0x00])),
    null,
    'wrong version',
  );
  // roomLen promises 10 bytes but the frame ends before that
  assert.equal(
    tryDecode(Uint8Array.from([PROTO_MAGIC, PROTO_VERSION, TYPE_AUDIO, 10, 0x72, 0x72])),
    null,
    'truncated room',
  );
});

test('handshake frame carries the canonical JSON payload', () => {
  const bytes = encodeHandshake({
    token: 'tk_1',
    room: 'r',
    peer: 'p',
    proto: 2,
    codec: 'opus',
    frame_ms: 20,
    spatial: true,
    bitrate_bps: 24000,
    client_ts_ns: 123,
  });
  assert.equal(bytes[2], 0x01, 'type must be 01 handshake');
  const pkt = tryDecode(bytes);
  const hs = JSON.parse(new TextDecoder().decode(pkt.payload));
  assert.deepEqual(hs, {
    token: 'tk_1',
    room: 'r',
    peer: 'p',
    proto: 2,
    codec: 'opus',
    frame_ms: 20,
    spatial: true,
    bitrate_bps: 24000,
    client_ts_ns: 123,
  });
});

console.log(`\n${passed} test group(s) passed${process.exitCode ? ', WITH FAILURES' : ''}`);

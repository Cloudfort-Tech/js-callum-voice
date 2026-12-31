// Copyright Cloudfort. All Rights Reserved.
//
// Video through the documented VoiceChatSDK surface: rooms, reconnects and errors.
// Encoding and painting need a browser. Run after `npm run build` with:
//
//   node test/video-lifecycle.test.mjs

import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const { VoiceChatSDK, VideoProtocol } = createRequire(import.meta.url)('../dist/index.js');

let sockets = [];
let online = true;
class FakeWebSocket {
  static OPEN = 1;
  bufferedAmount = 0;
  constructor() {
    this.readyState = 0;
    this.sent = [];
    sockets.push(this);
    setTimeout(() => {
      if (!online) return this.drop();
      this.readyState = 1;
      this.onopen?.();
    }, 0);
  }
  send(data) { this.sent.push(data); }
  close() { this.readyState = 3; }
  drop() { this.readyState = 3; this.onerror?.(); this.onclose?.({ code: 1006, reason: '' }); }
  say(msg) { this.onmessage({ data: JSON.stringify(msg) }); }
  controls() { return this.sent.filter((d) => typeof d === 'string').map((d) => JSON.parse(d)); }
  types() { return this.controls().map((m) => m.type).filter((t) => /^(join|leave|video_)/.test(t)); }
}
globalThis.WebSocket = FakeWebSocket;
globalThis.AudioWorkletNode = class { port = { postMessage() {} }; connect() {} disconnect() {} };
globalThis.AudioContext = class {
  sampleRate = 48000;
  state = 'running';
  destination = {};
  audioWorklet = { addModule: async () => {} };
  addEventListener() {}
  removeEventListener() {}
  close() { return Promise.resolve(); }
};
globalThis.VideoEncoder = class {
  state = 'unconfigured';
  configure() { this.state = 'configured'; }
  close() { this.state = 'closed'; }
};
globalThis.VideoDecoder = class {};
globalThis.VideoFrame = class {};
globalThis.EncodedVideoChunk = class {};
globalThis.MediaStreamTrackProcessor = class {
  readable = { getReader: () => ({ read: () => new Promise(() => {}), cancel: async () => {} }) };
};

let captures = [];
let beforeCapture = async () => {};
async function capture() {
  const track = { stopped: false, stop() { this.stopped = true; }, getSettings: () => ({ width: 1280, height: 720 }), addEventListener() {} };
  const stream = { track, getTracks: () => [track], getVideoTracks: () => [track] };
  captures.push(stream);
  await beforeCapture();
  return stream;
}
Object.defineProperty(globalThis, 'navigator', {
  configurable: true, value: { mediaDevices: { getUserMedia: capture, getDisplayMedia: capture } },
});

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(what, ok) {
  for (let i = 0; i < 400; i++) {
    if (ok()) return;
    await wait(5);
  }
  throw new Error(`timed out waiting for ${what}`);
}
const last = () => sockets[sockets.length - 1];

async function inRoom() {
  sockets = [];
  captures = [];
  online = true;
  beforeCapture = async () => {};
  const c = new VoiceChatSDK({ server: 'relay.test', apiKey: 'k', peerId: 'me', reconnectDelayMs: 10, maxReconnectAttempts: 2 });
  c.log = [];
  for (const ev of ['videoPublished', 'videoUnpublished', 'local-video-published', 'local-video-unpublished', 'video-error', 'error', 'transport-degraded']) {
    c.on(ev, (arg) => c.log.push([ev, arg]));
  }
  // Node has no Opus encoder, so every client here reports that; it is not what is tested.
  c.names = () => c.log.map(([ev]) => ev).filter((ev) => ev !== 'transport-degraded');
  await c.connect();
  await c.joinRoom('one');
  last().say({ type: 'join_ack', codec: 'pcm16', peers: [], video: [] });
  return c;
}

async function withCamera() {
  const c = await inRoom();
  const pending = c.enableCamera();
  await until('video_publish', () => last().types().includes('video_publish'));
  last().say({ type: 'video_published', peer: 'me', source: 'camera', codec: 'vp8', layers: [] });
  assert.equal(await pending, captures[0]);
  return c;
}

const tests = {
  async 'the camera is published and a peer video is announced under the served event names'() {
    const c = await withCamera();
    last().say({ type: 'video_published', peer: 'A', source: 'screen', codec: 'vp8', layers: [] });
    assert.deepEqual(c.names(), ['local-video-published', 'videoPublished']);
    assert.deepEqual(c.getVideoPublications().map((p) => p.peer), ['A']);
    c.subscribeVideo('A', 'screen', { maxLayer: 1 });
    assert.deepEqual(last().controls().at(-1), { type: 'video_subscribe', peer: 'A', source: 'screen', layer: 'auto', max_layer: 1 });
    const frame = VideoProtocol.encodeFrame('one', 'A', { keyframe: true, source: 1, frameSeq: 1, fragIndex: 0, fragCount: 2, data: new Uint8Array([1]) });
    last().onmessage({ data: frame.buffer });
    assert.equal(c.getStats().video.receiving['A/screen'].bytesReceived, frame.byteLength);
    assert.deepEqual(c.getPeers(), [], 'a video frame was taken for audio');
    c.dispose();
  },

  async 'leaving the room stops the capture and tells the relay first'() {
    const c = await withCamera();
    await c.leaveRoom();
    assert.ok(captures[0].track.stopped);
    assert.equal(c.getLocalVideoStream(), null);
    assert.deepEqual(last().types().slice(-2), ['video_unpublish', 'leave']);
    c.dispose();
  },

  async 'switching rooms keeps the capture and publishes it in the new room'() {
    const c = await withCamera();
    await c.joinRoom('two');
    assert.ok(!captures[0].track.stopped);
    assert.deepEqual(last().types().slice(-3), ['leave', 'join', 'video_publish']);
    c.dispose();
  },

  async 'a reconnect keeps the capture and publishes it again'() {
    const c = await withCamera();
    last().drop();
    await until('the republish', () => sockets.length === 2 && last().types().includes('video_publish'));
    assert.deepEqual(last().types(), ['join', 'video_publish']);
    assert.ok(!captures[0].track.stopped);
    c.dispose();
    assert.ok(captures[0].track.stopped, 'dispose left the camera on');
  },

  async 'the camera is released when reconnecting gives up'() {
    const c = await withCamera();
    online = false;
    last().drop();
    await until('the camera to stop', () => captures[0].track.stopped);
    assert.deepEqual(c.log.filter(([ev]) => ev === 'video-error').map(([, e]) => e.request), ['transport']);
    c.dispose();
  },

  async 'a refused publish rejects, frees the camera and leaves audio alone'() {
    const c = await inRoom();
    const pending = c.enableCamera();
    await until('video_publish', () => last().types().includes('video_publish'));
    last().say({ type: 'error', request: 'video_publish', source: 'camera', peer: '', error: 'limit reached' });
    await assert.rejects(pending, /limit reached/);
    assert.ok(captures[0].track.stopped);
    assert.ok(!c.log.some(([ev, reason]) => ev === 'transport-degraded' && /limit/.test(reason)));
    c.dispose();
  },

  async 'a capture granted after leaving the room is released'() {
    const c = await inRoom();
    beforeCapture = () => c.leaveRoom();
    await assert.rejects(c.enableCamera(), /ended during capture/);
    assert.ok(captures[0].track.stopped);
    await assert.rejects(c.enableCamera(), /Must be in a room/);
    c.dispose();
  },
};

let failed = 0;
for (const [name, fn] of Object.entries(tests)) {
  try {
    await fn();
    console.log(`  ok  ${name}`);
  } catch (err) {
    failed++;
    console.log(`  FAIL ${name}\n      ${err.stack}`);
  }
}
process.exit(failed ? 1 : 0);

// Copyright Cloudfort. All Rights Reserved.
//
// Reconnect, leave and refused joins — run after `npm run build` with:
//
//   node test/reconnect.test.mjs

import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const { VoiceClient, VoiceClientState, createVoiceConfig } = createRequire(import.meta.url)('../dist/index.js');

let sockets = [];
let online = true;
class FakeWebSocket {
  static OPEN = 1;
  constructor() {
    this.readyState = 0;
    this.sent = [];
    sockets.push(this);
    const up = online; // settled at dial time, whatever the test flips next
    setTimeout(() => {
      if (up) {
        this.readyState = 1;
        this.onopen?.();
      } else {
        this.drop();
      }
    }, 0);
  }
  send(data) { this.sent.push(data); }
  close() { this.readyState = 3; setTimeout(() => this.onclose?.({ code: 1000, reason: '' }), 0); }
  drop(code = 1006) { this.readyState = 3; this.onerror?.(); this.onclose?.({ code, reason: '' }); }
  controls() { return this.sent.filter((d) => typeof d === 'string').map((d) => JSON.parse(d)); }
}
globalThis.WebSocket = FakeWebSocket;

const node = () => ({ port: { postMessage() {} }, connect() {}, disconnect() {} });
globalThis.AudioWorkletNode = class { constructor() { Object.assign(this, node()); } };
globalThis.AudioContext = class {
  sampleRate = 48000;
  state = 'running';
  destination = {};
  audioWorklet = { addModule: async () => {} };
  close() { return Promise.resolve(); }
};

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(what, ok) {
  for (let i = 0; i < 400; i++) {
    if (ok()) return;
    await wait(5);
  }
  throw new Error(`timed out waiting for ${what}`);
}

function client(extra = {}) {
  sockets = [];
  online = true;
  const c = new VoiceClient(createVoiceConfig({
    server: 'relay.test', apiKey: 'k', peerId: 'me', reconnectDelayMs: 10, maxReconnectAttempts: 4, ...extra,
  }));
  c.errors = [];
  c.attempts = [];
  c.setListener({ onError: (e) => c.errors.push(e.message), onReconnecting: (n) => c.attempts.push(n) });
  return c;
}

let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ok  ${name}`);
  } catch (err) {
    process.exitCode = 1;
    console.log(`  FAIL ${name}\n      ${err.stack}`);
  }
}

await test('a dropped connection comes back and re-joins the room', async () => {
  const c = client();
  await c.connect();
  await c.joinRoom('general');
  sockets[0].drop();
  assert.equal(c.isConnected, false);
  assert.equal(c.state, VoiceClientState.Reconnecting);
  await until('the room', () => c.isInRoom);
  assert.equal(sockets.length, 2);
  assert.equal(c.currentRoomId, 'general');
  assert.ok(sockets[1].controls().some((m) => m.type === 'join' && m.room === 'general'));
  c.dispose();
});

await test('failed attempts are retried and the room is not forgotten', async () => {
  const c = client();
  await c.connect();
  await c.joinRoom('general');
  online = false;
  sockets[0].drop();
  await until('third attempt', () => sockets.length === 4);
  online = true;
  await until('the room', () => c.isInRoom);
  assert.equal(c.currentRoomId, 'general');
  assert.deepEqual(c.attempts, [1, 2, 3, 4]);
  c.dispose();
});

await test('it gives up after maxReconnectAttempts, and says so', async () => {
  const c = client({ maxReconnectAttempts: 2 });
  await c.connect();
  online = false;
  sockets[0].drop();
  await until('giving up', () => c.errors.some((e) => /Reconnect failed after 2/.test(e)));
  await wait(40);
  assert.equal(sockets.length, 3);
  assert.equal(c.state, VoiceClientState.Disconnected);
});

await test('disconnect() while reconnecting stays disconnected', async () => {
  const c = client();
  await c.connect();
  sockets[0].drop();
  c.disconnect();
  await wait(40);
  assert.equal(sockets.length, 1);
  assert.equal(c.state, VoiceClientState.Disconnected);
});

await test('a refused key is not retried', async () => {
  const c = client();
  await c.connect();
  sockets[0].drop(1008);
  await wait(40);
  assert.equal(sockets.length, 1);
});

await test('a first connect() that fails rejects and leaves no half-open state', async () => {
  const c = client();
  online = false;
  await assert.rejects(c.connect());
  await wait(20);
  assert.equal(c.state, VoiceClientState.Disconnected);
  assert.equal(sockets.length, 1);
});

await test('leaveRoom() tells the relay', async () => {
  const c = client();
  await c.connect();
  await c.joinRoom('a');
  await c.joinRoom('b');
  assert.deepEqual(sockets[0].controls().map((m) => m.type).filter((t) => t === 'join' || t === 'leave'),
    ['join', 'leave', 'join']);
  c.dispose();
});

await test('a refused join does not leave the client "in" the room', async () => {
  const c = client();
  await c.connect();
  await c.joinRoom('full');
  sockets[0].onmessage({ data: JSON.stringify({ type: 'error', request: 'join', room: 'full', error: 'room full' }) });
  await until('the refusal', () => c.errors.length > 0);
  assert.match(c.errors[0], /full.*room full/);
  assert.equal(c.isInRoom, false);
  assert.equal(c.isConnected, true);
  c.dispose();
});

console.log(`${passed} passed`);

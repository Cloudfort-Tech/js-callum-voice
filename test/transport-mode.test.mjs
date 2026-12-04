// Copyright Cloudfort. All Rights Reserved.
//
// transportMode / udpHostOverride / udpPortOverride behaviour on web — run with:
//
//   node test/transport-mode.test.mjs   (after `npm run build`)
//
// A browser cannot open a raw UDP socket, so the web SDK must never fake it.
// These cases pin the honest contract:
//   * 'auto' keeps the shipped behaviour: the relay's udp_token is adopted as
//     the v2 handshake credential, audio rides the control WebSocket,
//   * 'websocket' refuses the UDP credential outright (no attempt survives),
//   * 'udp' fails LOUDLY on the existing transport-degraded event naming the
//     browser limitation — and audio stays on the WebSocket plane,
//   * udpHostOverride/udpPortOverride are validated and reported as INERT
//     (never silently dropped), and malformed ones fall back + are reported,
//   * an unknown mode spelling is normalized to 'auto' and reported.
//
// The WebSocket is stubbed: the client only ever sees this fake socket, so any
// "UDP attempt" could only be the token adoption below.

import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const bundle = require('../dist/index.js');

let passed = 0;
const queue = [];
function test(name, fn) {
  queue.push({ name, fn });
}
async function run() {
  for (const { name, fn } of queue) {
    try {
      await fn();
      passed++;
      console.log(`  ok  ${name}`);
    } catch (err) {
      process.exitCode = 1;
      console.log(`  FAIL ${name}\n      ${err.message}`);
    }
  }
}

// ── Fake WebSocket ────────────────────────────────────────────────────
// Text frames the client sends are captured; tests inject relay messages via
// pushText(). readyState stays OPEN so sendText/sendBinary go straight out.
let sockets = [];
class FakeWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;

  constructor(url) {
    this.url = url;
    this.readyState = FakeWebSocket.OPEN;
    this.binaryType = 'blob';
    this.sent = [];
    this.onopen = null;
    this.onmessage = null;
    this.onclose = null;
    this.onerror = null;
    sockets.push(this);
    setTimeout(() => this.onopen && this.onopen(), 0);
  }

  send(data) {
    this.sent.push(data);
  }

  close() {
    this.readyState = FakeWebSocket.CLOSED;
  }

  pushText(text) {
    if (this.onmessage) this.onmessage({ data: text });
  }
}
globalThis.WebSocket = FakeWebSocket;

function makeClient(options) {
  const client = new bundle.VoiceClient(bundle.createVoiceConfig({
    server: 'callem.cloudfort.ir',
    apiKey: 'vc_live_test',
    peerId: 'peer-tm',
    ...options,
  }));
  const events = [];
  client.setListener({
    onTransportDegraded: (reason) => events.push(reason),
    onCodecChanged: (codec) => events.push('codec:' + codec),
  });
  return { client, events };
}

// Relay's UDP token push, as the hosted relay sends it (control plane is the
// proxied domain; UDP only answers on the raw IP).
const TOKEN_PUSH = JSON.stringify({
  type: 'udp_token',
  host: 'callem.cloudfort.ir',
  port: 443,
  token: 'tk-abc',
  room_codec: 'opus',
});

async function connected(options) {
  const { client, events } = makeClient(options);
  await client.connect();
  return { client, events, socket: sockets[sockets.length - 1] };
}

console.log('web transportMode');

// ── Pure helpers (canonical vocabulary across SDKs) ──────────────────

test('TRANSPORT_MODES and normalizeTransportMode match the canonical spelling', () => {
  assert.deepEqual([...bundle.TRANSPORT_MODES], ['auto', 'websocket', 'udp']);
  assert.equal(bundle.normalizeTransportMode('udp'), 'udp');
  assert.equal(bundle.normalizeTransportMode(' WebSocket '), 'websocket');
  assert.equal(bundle.normalizeTransportMode('tcp'), 'auto');
  assert.equal(bundle.normalizeTransportMode(undefined), 'auto');
});

test('resolveUdpEndpoint: overrides beat advertised, malformed ones are reported', () => {
  const pinned = bundle.resolveUdpEndpoint('callem.cloudfort.ir', 443, {
    udpHostOverride: '194.62.43.188',
    udpPortOverride: 1111,
  });
  assert.equal(pinned.host, '194.62.43.188');
  assert.equal(pinned.port, 1111);
  assert.equal(pinned.hostOverridden && pinned.portOverridden, true);
  assert.equal(pinned.invalidHostOverride || pinned.invalidPortOverride, false);

  const bad = bundle.resolveUdpEndpoint('relay.example', 443, {
    udpHostOverride: 'https://relay.example/',
    udpPortOverride: 70000,
  });
  assert.equal(bad.host, 'relay.example', 'malformed host falls back to advertised');
  assert.equal(bad.port, 443, 'out-of-range port falls back to advertised');
  assert.equal(bad.invalidHostOverride, true);
  assert.equal(bad.invalidPortOverride, true);

  const none = bundle.resolveUdpEndpoint('relay.example', 443, { udpHostOverride: '', udpPortOverride: 0 });
  assert.equal(none.host, 'relay.example');
  assert.equal(none.port, 443);
});

test('createVoiceConfig defaults: auto mode, no overrides', () => {
  const cfg = bundle.createVoiceConfig({ server: 's', apiKey: 'k', peerId: 'p' });
  assert.equal(cfg.transportMode, 'auto');
  assert.equal(cfg.udpHostOverride, '');
  assert.equal(cfg.udpPortOverride, 0);
});

// ── Modes, driven through the stubbed socket ─────────────────────────

test('auto (default): the udp_token is adopted as the v2 credential, plane stays websocket', async () => {
  const t = connected({});
  return t.then(({ client, events, socket }) => {
    socket.pushText(TOKEN_PUSH);
    const s = client.getStats();
    assert.equal(s.transport, 'websocket');
    assert.equal(s.transportMode, 'auto');
    assert.equal(s.udpTokenSeen, true);
    assert.equal(s.udpSuppressed, false);
    assert.equal(s.udpEndpoint, 'callem.cloudfort.ir:443');
    assert.equal(client.v2Token, 'tk-abc', 'handshake credential adopted');
    assert.equal(client.usingProtocolV2, true, 'codec negotiation unaffected');
    assert.deepEqual(events, [], 'clean auto default emits no transport-degraded notes');
    client.disconnect();
  });
});

test('websocket mode: a udp_token push is refused outright — no credential survives', async () => {
  const t = connected({ transportMode: 'websocket' });
  return t.then(({ client, events, socket }) => {
    socket.pushText(TOKEN_PUSH);
    const s = client.getStats();
    assert.equal(s.transportMode, 'websocket');
    assert.equal(s.udpTokenSeen, true, 'the relay did push a token');
    assert.equal(s.udpSuppressed, true, 'the refusal is observable');
    assert.equal(s.udpEndpoint, null);
    assert.equal(client.v2Token, null, 'no UDP credential adopted');
    assert.equal(client.usingProtocolV2, true, 'v2 framing stays byte-identical on the WebSocket');
    assert.equal(client.getStats().transport, 'websocket');
    assert.deepEqual(events, [], 'a deliberate pinning is quiet, not a degradation');
    client.disconnect();
  });
});

test('udp mode: fails loudly on transport-degraded naming the browser limitation', async () => {
  const t = connected({ transportMode: 'udp' });
  return t.then(({ client, events, socket }) => {
    assert.equal(events.length, 1, 'exactly one loud note at connect');
    assert.match(events[0], /transportMode "udp"/);
    assert.match(events[0], /browser/);
    assert.match(events[0], /WebSocket/);
    socket.pushText(TOKEN_PUSH);
    const s = client.getStats();
    assert.equal(s.transportMode, 'udp');
    // Honest web outcome: audio stays on the WS plane rather than going silent.
    assert.equal(s.transport, 'websocket');
    assert.equal(s.protocolV2, true);
    client.disconnect();
  });
});

test('sdk projection: getTransportMode() answers per mode while getTransport() stays websocket', async () => {
  const sdk = new bundle.VoiceChatSDK({
    server: 'callem.cloudfort.ir',
    apiKey: 'vc_live_test',
    peerId: 'peer-tm-2',
    transportMode: 'udp',
  });
  assert.equal(sdk.getTransportMode(), 'udp');
  assert.equal(sdk.getTransport(), 'websocket');
  sdk.dispose();
});

test('valid overrides: resolved endpoint wins over advertised, reported as inert', async () => {
  const t = connected({
    transportMode: 'auto',
    udpHostOverride: '194.62.43.188',
    udpPortOverride: 1111,
  });
  return t.then(({ client, events, socket }) => {
    const note = events[0];
    assert.match(note, /INERT on web/);
    assert.match(note, /194\.62\.43\.188:1111/);
    socket.pushText(TOKEN_PUSH);
    assert.equal(client.getStats().udpEndpoint, '194.62.43.188:1111', 'override beats advertised');
    client.disconnect();
  });
});

test('malformed overrides: fall back to advertised and are reported, never silently dropped', async () => {
  const t = connected({ udpHostOverride: 'https://x/', udpPortOverride: 70000 });
  return t.then(({ client, events, socket }) => {
    assert.equal(events.length, 1);
    assert.match(events[0], /udpHostOverride .* is not a plain host/);
    assert.match(events[0], /udpPortOverride 70000 is not an integer port 1-65535/);
    socket.pushText(TOKEN_PUSH);
    assert.equal(client.getStats().udpEndpoint, 'callem.cloudfort.ir:443', 'advertised used');
    client.disconnect();
  });
});

test('unknown mode spelling "tcp": normalized to auto and reported', async () => {
  const t = connected({ transportMode: 'tcp' });
  return t.then(({ client, events, socket }) => {
    assert.equal(events.length, 1);
    assert.match(events[0], /unknown transportMode "tcp"; using "auto"/);
    assert.equal(client.transportMode, 'auto');
    socket.pushText(TOKEN_PUSH);
    assert.equal(client.getStats().udpTokenSeen, true, 'normalized auto keeps auto behaviour');
    client.disconnect();
  });
});

test('enableUdp parity flag is live on web: reported inert via transport-degraded', async () => {
  const t = connected({ enableUdp: true });
  return t.then(({ client, events }) => {
    assert.equal(events.length, 1);
    assert.match(events[0], /enableUdp .*inert on web/);
    client.disconnect();
  });
});

await run();
console.log(`\n${passed} transport-mode case(s) passed${process.exitCode ? ', WITH FAILURES' : ''}`);

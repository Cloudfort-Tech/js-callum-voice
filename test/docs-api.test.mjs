// Copyright Cloudfort. All Rights Reserved.
//
// The web docs (cloudfort.ir/docs/js and the API reference) publish one exact
// snippet. This test pins the surface that snippet needs — package export name,
// constructor options, event names and the live-state accessors — so a rename or
// a signature change breaks a test instead of silently breaking every copied
// example. Run the build first, then:
//
//   node test/docs-api.test.mjs

import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const pkg = require('../package.json');
const bundle = require('../dist/index.js');

let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  ok  ${name}`);
  } catch (err) {
    process.exitCode = 1;
    console.log(`  FAIL ${name}\n      ${err.message}`);
  }
}

console.log('docs API surface');

test('package is published under the coordinate the docs advertise', () => {
  assert.equal(pkg.name, '@cloudfort/callum-voice');
  assert.equal(pkg.repository.url, 'https://github.com/Cloudfort-Tech/js-callum-voice.git');
});

test('VoiceChatSDK is exported from the bundle', () => {
  assert.equal(typeof bundle.VoiceChatSDK, 'function');
  assert.equal(typeof bundle.VoiceClient, 'function');
});

// Exactly the object literal from the docs.
const documentedOptions = {
  server: 'callem.cloudfort.ir',
  apiKey: 'vc_live_YOUR_API_KEY',
  peerId: 'user-123',
  sampleRate: 48000,
  autoReconnect: true,
  echoCancellation: true,
  noiseSuppression: true,
  autoGainControl: true,
};

const documentedMethods = [
  'connect', 'disconnect', 'joinRoom', 'enableMic', 'disableMic', 'toggleMic',
  'getPeers', 'isPeerSpeaking', 'getCurrentRoom', 'on', 'off',
];

test('the documented methods all exist', () => {
  const client = new bundle.VoiceChatSDK(documentedOptions);
  for (const m of documentedMethods) {
    assert.equal(typeof client[m], 'function', `${m}() is missing`);
  }
});

test('the documented options reach the config', () => {
  const client = new bundle.VoiceChatSDK(documentedOptions);
  const cfg = client.config;
  assert.equal(cfg.server, 'callem.cloudfort.ir');
  assert.equal(cfg.apiKey, 'vc_live_YOUR_API_KEY');
  assert.equal(cfg.peerId, 'user-123');
  assert.equal(cfg.sampleRate, 48000);
  assert.equal(cfg.autoReconnect, true);
  assert.equal(cfg.echoCancellation, true);
  assert.equal(cfg.noiseSuppression, true);
  assert.equal(cfg.autoGainControl, true);
});

test('server and api key are required, not defaulted to something silent', () => {
  assert.throws(() => new bundle.VoiceChatSDK({ apiKey: 'k' }), /server host/);
  assert.throws(() => new bundle.VoiceChatSDK({ server: 'callem.cloudfort.ir' }), /apiKey/);
});

test('the events the docs subscribe to are the emitted names', () => {
  const client = new bundle.VoiceChatSDK(documentedOptions);
  const seen = [];
  const handlers = new Map();
  for (const ev of ['connected', 'room-joined', 'peer-joined', 'peer-speaking', 'peer-left', 'auth-failed', 'error']) {
    const cb = (...args) => seen.push([ev, ...args]);
    handlers.set(ev, cb);
    client.on(ev, cb);
  }
  // peer-speaking carries (peerId, speaking) as the docs' callback signature shows.
  client.emit('peer-speaking', 'u2', true);
  assert.deepEqual(seen, [['peer-speaking', 'u2', true]]);

  client.off('peer-speaking', handlers.get('peer-speaking'));
  client.emit('peer-speaking', 'u2', false);
  assert.equal(seen.length, 1, 'off() must detach');
});

test('live-state accessors answer before a room exists', () => {
  const client = new bundle.VoiceChatSDK(documentedOptions);
  assert.deepEqual(client.getPeers(), []);
  assert.equal(client.getCurrentRoom(), null);
  assert.equal(client.isPeerSpeaking('nobody'), false);
  assert.equal(client.isConnected, false);
});

test('protocol v2 is on by default, as the v2 claims require', () => {
  const client = new bundle.VoiceChatSDK(documentedOptions);
  assert.equal(client.config.useProtocolV2, true);
  assert.equal(client.getTransport(), 'websocket');
  assert.equal(typeof client.getLatencyMs(), 'number');
});

console.log(`\n${passed} test group(s) passed${process.exitCode ? ', WITH FAILURES' : ''}`);

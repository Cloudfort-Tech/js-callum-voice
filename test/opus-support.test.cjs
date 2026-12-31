'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');

let supported = true;
let encoders = [];
global.AudioEncoder = class {
    static async isConfigSupported() { return { supported }; }
    constructor(init) { this.init = init; this.encodeQueueSize = 0; encoders.push(this); }
    configure() { this.state = 'configured'; }
    encode() { if (this.state !== 'configured') throw new Error('closed'); if (this.answer) this.init.output({ byteLength: 60, copyTo: (b) => b.fill(7) }); }
    close() { this.state = 'closed'; }
};
let decoded = [];
global.AudioDecoder = class {
    static async isConfigSupported() { return { supported }; }
    configure() {}
    decode(c) { decoded.push(c.data.byteLength); }
    close() {}
};
global.AudioData = class { close() {} };
global.EncodedAudioChunk = class { constructor(o) { Object.assign(this, o); } };
let sockets = [];
global.WebSocket = class {
    static OPEN = 1;
    constructor(url) { this.url = url; this.readyState = 1; this.sent = []; sockets.push(this); setTimeout(() => this.onopen && this.onopen(), 0); }
    send(m) { this.sent.push(m); }
    close() { this.readyState = 3; }
};

const { VoiceClient, createVoiceConfig } = require('../dist/index.js');
const { TYPE_AUDIO, encodeAudio, tryDecode, readAudioSeq } = require('../dist/CallumProtocol.js');
const tick = () => new Promise((r) => setTimeout(r, 5));

async function client({ opus = true, inRoom = true } = {}) {
    supported = opus; encoders = []; decoded = []; sockets = [];
    const c = new VoiceClient(createVoiceConfig({ server: 'localhost', apiKey: 'k', peerId: 'me', autoReconnect: false, useProtocolV2: true, enableNoiseGate: false }));
    const notes = [];
    c.setListener({ onTransportDegraded: (r) => notes.push(r) });
    await c.connect();
    const ws = sockets[0];
    if (inRoom) c.currentRoom = 'r';
    const ack = (codec) => c.handleControlText(JSON.stringify({ type: 'join_ack', room: 'r', codec, peers: [] }));
    const hellos = () => ws.sent.filter((m) => typeof m === 'string').map((m) => JSON.parse(m)).filter((m) => m.type === 'hello').map((m) => m.codec);
    const audio = () => ws.sent.filter((m) => typeof m !== 'string').map((m) => tryDecode(new Uint8Array(m.buffer || m))).filter((p) => p.type === TYPE_AUDIO).map((p) => readAudioSeq(p.payload).frame.byteLength);
    return { c, ws, ack, notes, hellos, audio };
}
const LOST = 'opus unavailable in this browser, using pcm16';

test('the codec offered is the one this browser has', async () => {
    assert.match((await client()).ws.url, /codec=opus/);
    const { ws, c, ack, notes } = await client({ opus: false });
    assert.match(ws.url, /codec=pcm16/);
    assert.equal(JSON.parse(c.helloJson()).codec, 'pcm16');
    ack('pcm16'); ack('pcm16');
    await tick();
    assert.deepEqual(notes, [LOST], 'told once');
});

test('disconnect while the codec is probed never dials', async () => {
    supported = true; sockets = [];
    const c = new VoiceClient(createVoiceConfig({ server: 'localhost', apiKey: 'k', peerId: 'me', autoReconnect: false, useProtocolV2: true }));
    const p = c.connect();
    c.disconnect();
    await assert.rejects(p, /cancelled/);
    assert.equal(sockets.length, 0);
});

test('a room moved to pcm16 mid-call: one encoder, closed quietly, still talking', async () => {
    const { c, ack, notes, audio } = await client();
    ack('opus'); ack('opus');
    await tick();
    assert.equal(encoders.length, 1);
    c.pushCaptureFrame(new Float32Array(960));
    await tick();
    ack('pcm16');
    await tick();
    assert.equal(encoders[0].state, 'closed');
    c.pushCaptureFrame(new Float32Array(960));
    await tick();
    assert.deepEqual(audio(), [1920]);
    assert.deepEqual(notes, []);
    ack('opus'); ack('pcm16'); // changed its mind while probing
    await tick();
    assert.equal(encoders.length, 1);
});

test('an encoder that breaks asks the relay for pcm16, once', async () => {
    const { c, ack, notes, hellos, audio } = await client();
    ack('opus');
    await tick();
    c.pushCaptureFrame(new Float32Array(960));
    await tick();
    encoders[0].init.error(new Error('boom'));
    await tick();
    assert.deepEqual(hellos(), ['pcm16']);
    ack('opus'); // an older relay keeps the room as it was
    await tick();
    assert.deepEqual(hellos(), ['pcm16']);
    assert.deepEqual(notes, [LOST]);
    c.pushCaptureFrame(new Float32Array(960));
    await tick();
    assert.deepEqual(audio(), [1920]);
});

test('frames are told apart by size', async () => {
    const { c, ack } = await client();
    const heard = [];
    c.handlePeerAudio = (p, s) => heard.push(s.length);
    const from = (n) => c.handleBinaryMessage(encodeAudio('r', 'b', n, new Uint8Array(n)));
    ack('opus');
    await tick();
    from(60); from(1920);
    assert.deepEqual([decoded, heard], [[60], [960]]);
    ack('pcm16');
    from(61); from(1920);
    assert.deepEqual([decoded, heard], [[60], [960, 960]]);
});

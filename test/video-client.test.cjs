'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { VoiceChatSDK, VoiceClientState } = require('../dist/index.js');

global.WebSocket = class { static OPEN = 1; };
global.VideoEncoder = class {
    constructor() { this.state = 'unconfigured'; this.encodeQueueSize = 0; }
    configure() { this.state = 'configured'; }
    close() { this.state = 'closed'; }
};
global.VideoDecoder = class {};
global.VideoFrame = class {};
global.EncodedVideoChunk = class {};
global.MediaStreamTrackProcessor = class {
    constructor() { this.readable = { getReader: () => ({ read: () => new Promise(() => {}), cancel: () => Promise.resolve() }) }; }
};
function stream() {
    const track = { stopped: false, getSettings: () => ({ width: 640, height: 360 }), addEventListener() {}, stop() { this.stopped = true; } };
    return { track, getTracks: () => [track], getVideoTracks: () => [track] };
}
function sdk(config = {}) {
    const c = new VoiceChatSDK({ server: 'localhost', apiKey: 'test', peerId: 'me', autoReconnect: false, ...config });
    const sent = [];
    c.inner.ws = { readyState: 1, bufferedAmount: 0, send: (m) => sent.push(typeof m === 'string' ? JSON.parse(m) : m), close() {} };
    c.inner._state = VoiceClientState.InRoom;
    c.inner.currentRoom = 'r';
    c.inner.ensureVideo();
    return { c, sent };
}
function ack(c, source = 'camera') {
    c.inner.handleControlText(JSON.stringify({ type: 'video_published', peer: 'me', source }));
}

test('camera resolves on ack, config reaches the publisher and video events cross the facade', async () => {
    const { c, sent } = sdk({ video: { camera: { frameRate: 12, layers: [{ height: 180, kbps: 100 }] } } });
    const capture = stream();
    let constraints;
    Object.defineProperty(global, 'navigator', { configurable: true, value: { mediaDevices: { getUserMedia: async (o) => { constraints = o; return capture; } } } });
    const seen = [];
    c.on('local-video-published', (s) => seen.push(s));
    const p = c.enableCamera();
    await new Promise(setImmediate);
    assert.equal(constraints.audio, false);
    assert.equal(sent[0].type, 'video_publish');
    assert.deepEqual(sent[0].layers, [{ layer: 0, width: 320, height: 180, kbps: 100 }]);
    ack(c);
    assert.equal(await p, capture);
    assert.deepEqual(seen, ['camera']);
    assert.equal(c.getLocalVideoStream(), capture);
    assert.equal(c.getStats().video.publishing.camera.layers, 1);
    c.disconnect();
    assert.equal(capture.track.stopped, true);
    assert.equal(c.getLocalVideoStream(), null);
});

test('capture that resolves after disconnect is stopped, never published', async () => {
    const { c, sent } = sdk();
    const capture = stream();
    let resolve;
    navigator.mediaDevices.getUserMedia = () => new Promise((r) => { resolve = r; });
    const pending = c.enableCamera();
    c.disconnect();
    resolve(capture);
    await assert.rejects(pending, /session ended during capture/);
    assert.equal(capture.track.stopped, true);
    assert.equal(sent.some((s) => s.type === 'video_publish'), false);
});

test('screen uses detail content, no audio, and relay refusal releases the track', async () => {
    const { c } = sdk();
    const capture = stream();
    let constraints;
    navigator.mediaDevices.getDisplayMedia = async (o) => { constraints = o; return capture; };
    const p = c.startScreenShare();
    await new Promise(setImmediate);
    assert.equal(constraints.audio, false);
    assert.equal(capture.track.contentHint, 'detail');
    const errors = [];
    c.on('video-error', (e) => errors.push(e));
    c.inner.handleControlText(JSON.stringify({ type: 'error', request: 'video_publish', source: 'screen', error: 'screen share already active by A' }));
    await assert.rejects(p, /already active/);
    assert.equal(capture.track.stopped, true);
    assert.equal(errors.length, 1);
    c.disconnect();
});

test('no room and v1 both refuse video before asking for capture', async () => {
    const { c } = sdk({ useProtocolV2: false });
    await assert.rejects(c.enableCamera(), /protocol v2/);
    c.inner._state = VoiceClientState.Connected;
    await assert.rejects(c.enableCamera(), /Must be in a room/);
    c.disconnect();
});

test('join ack publication events and idempotent subscriptions work through the facade', () => {
    const { c, sent } = sdk();
    c.on('videoPublished', ({ peer, source }) => c.subscribeVideo(peer, source, { maxLayer: 0 }));
    c.inner.handleControlText(JSON.stringify({ type: 'join_ack', codec: 'pcm16', video: [{ peer: 'A', source: 'camera', codec: 'vp8', layers: [] }] }));
    assert.deepEqual(c.getVideoPublications().map(p => p.peer), ['A']);
    c.subscribeVideo('A', 'camera', { maxLayer: 0 });
    assert.equal(sent.filter(s => s.type === 'video_subscribe').length, 1);
    c.disconnect();
});

test('a disconnect with no retry releases capture and emits transport error', async () => {
    const { c } = sdk();
    const capture = stream();
    const p = c.inner.video.publish('camera', capture);
    ack(c);
    await p;
    const errors = [];
    c.on('video-error', (e) => errors.push(e));
    c.inner.handleDisconnect();
    assert.equal(capture.track.stopped, true);
    assert.equal(c.getStats().video, null);
    assert.equal(errors[0].request, 'transport');
});

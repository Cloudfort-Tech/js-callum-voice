// node test/video-session.test.cjs
// VideoSession's control logic against stubbed WebCodecs and capture: what it
// sends, what it emits and what it routes. Encoding and painting need a browser.
'use strict';

const assert = require('assert');

class FakeEncoder {
    constructor(init) { this.init = init; this.state = 'unconfigured'; this.encodeQueueSize = 0; this.encoded = []; FakeEncoder.all.push(this); }
    configure(c) { this.config = c; this.state = 'configured'; }
    encode(frame, opts) { this.encoded.push(opts); }
    close() { this.state = 'closed'; }
}
FakeEncoder.all = [];
global.VideoEncoder = FakeEncoder;
global.VideoDecoder = class { constructor() { this.state = 'unconfigured'; this.decodeQueueSize = 0; } configure() { this.state = 'configured'; } decode() {} close() { this.state = 'closed'; } };
global.VideoFrame = class {};
global.EncodedVideoChunk = class {};
// The pump waits forever: frames are fed by hand where a test needs them.
global.MediaStreamTrackProcessor = class { constructor() { this.readable = { getReader: () => ({ read: () => new Promise(() => {}), cancel() { return Promise.resolve(); } }) }; } };

const V2 = { Protocol: require('../dist/CallumProtocol.js') };
const { VideoSession, VideoProtocol: P } = require('../dist/VideoWebCodecs.js');

function fakeStream(width, height) {
    const listeners = {};
    const track = {
        stopped: false,
        getSettings: () => ({ width, height }),
        addEventListener: (ev, fn) => { listeners[ev] = fn; },
        stop() { this.stopped = true; },
        fire: (ev) => listeners[ev] && listeners[ev](),
    };
    return { track, getVideoTracks: () => [track], getTracks: () => [track] };
}

function session(peerId) {
    const s = { sent: [], bin: [], events: [], room: 'r' };
    s.v = new VideoSession({
        peerId: peerId || 'me',
        sendText: (t) => s.sent.push(JSON.parse(t)),
        sendBinary: (b) => s.bin.push(new Uint8Array(b)),
        room: () => s.room,
        bufferedAmount: () => 0,
        emit: (ev, ...args) => s.events.push([ev, ...args]),
    });
    s.ctl = (msg) => s.v.onControlText(JSON.stringify(msg));
    s.take = () => { const out = s.sent; s.sent = []; return out; };
    s.eventsOf = (name) => s.events.filter((e) => e[0] === name).map((e) => e[1]);
    return s;
}

const tick = () => new Promise((r) => setImmediate(r));

const tests = [];
const test = (name, fn) => tests.push([name, fn]);

test('publish resolves on the relay ack and announces the planned layers', async () => {
    const s = session();
    const stream = fakeStream(1280, 720);
    let resolved = null;
    s.v.publish('camera', stream).then((x) => { resolved = x; });
    const [msg] = s.take();
    assert.deepStrictEqual(msg, { type: 'video_publish', source: 'camera', codec: 'vp8', layers: [
        { layer: 0, width: 320, height: 180, kbps: 150 },
        { layer: 1, width: 640, height: 360, kbps: 500 },
        { layer: 2, width: 1280, height: 720, kbps: 1500 },
    ] });
    await tick();
    assert.strictEqual(resolved, null, 'resolved before the ack');
    assert.strictEqual(s.ctl({ type: 'video_published', peer: 'me', source: 'camera', codec: 'vp8', layers: msg.layers }), true);
    await tick();
    assert.strictEqual(resolved, stream);
    assert.deepStrictEqual(s.eventsOf('local-video-published'), ['camera']);
    assert.deepStrictEqual(s.eventsOf('videoPublished'), [], 'own publication reported as remote');
});

test('a refused publish rejects with the relay reason and releases the capture', async () => {
    const s = session();
    const stream = fakeStream(1920, 1080);
    const p = s.v.publish('screen', stream);
    s.take();
    s.ctl({ type: 'error', request: 'video_publish', source: 'screen', peer: '', error: 'screen share already active by A' });
    await assert.rejects(p, /screen share already active by A/);
    assert.ok(stream.track.stopped);
    assert.strictEqual(s.v.localStream('screen'), null);
    assert.deepStrictEqual(s.eventsOf('video-error').map((e) => e.error), ['screen share already active by A']);
});

test('layers and keyframe requests drive the encoders', async () => {
    const s = session();
    s.v.publish('camera', fakeStream(1280, 720));
    s.ctl({ type: 'video_published', peer: 'me', source: 'camera' });
    const pub = s.v.publishers.get('camera');
    assert.strictEqual(s.ctl({ type: 'video_layers', source: 'camera', layers: [1, 7] }), true);
    assert.deepStrictEqual([...pub.active], [1], 'a layer the publisher does not have was accepted');
    pub.forceKey = [false, false, false];
    s.ctl({ type: 'keyframe_request', source: 'camera', layer: 2 });
    assert.deepStrictEqual(pub.forceKey, [false, false, true]);
});

test('encoder output before the ack, or with no room, never reaches the wire', () => {
    const s = session();
    s.v.publish('camera', fakeStream(640, 360));
    const pub = s.v.publishers.get('camera');
    const chunk = { byteLength: 3, type: 'key', timestamp: 0, copyTo: (b) => b.set([1, 2, 3]) };
    pub._onChunk(0, chunk);
    assert.strictEqual(s.bin.length, 0, 'unacked chunk sent');
    s.ctl({ type: 'video_published', peer: 'me', source: 'camera' });
    pub._onChunk(0, chunk);
    assert.strictEqual(s.bin.length, 1);
    const pkt = V2.Protocol.tryDecode(s.bin[0]);
    assert.strictEqual(pkt.room, 'r');
    assert.strictEqual(pkt.peer, 'me');
    const f = P.decodePayload(pkt.payload);
    assert.ok(f.keyframe && f.frameSeq === 1 && f.source === P.SOURCE_CAMERA);
    s.room = null;
    pub._onChunk(0, chunk);
    assert.strictEqual(s.bin.length, 1, 'chunk sent with no room');
});

test('a subscription made early starts when the peer publishes, and survives in the ack list', () => {
    const s = session();
    s.v.subscribe('A', 'screen', { layer: 'auto', maxLayer: 0 });
    assert.deepStrictEqual(s.take(), [], 'subscribed to a publication that does not exist');
    s.ctl({ type: 'video_published', peer: 'A', source: 'screen', codec: 'vp8', layers: [] });
    assert.deepStrictEqual(s.take(), [{ type: 'video_subscribe', peer: 'A', source: 'screen', layer: 'auto', max_layer: 0 }]);
    assert.deepStrictEqual(s.eventsOf('videoPublished').map((p) => p.peer + '/' + p.source), ['A/screen']);

    // An ack is not video-only: v2 still needs it.
    assert.strictEqual(s.ctl({ type: 'join_ack', room: 'r', video: [{ peer: 'A', source: 'screen', codec: 'vp8', layers: [] },
        { peer: 'B', source: 'camera', codec: 'vp8', layers: [] }, { peer: 'me', source: 'camera', codec: 'vp8', layers: [] }] }), false);
    assert.deepStrictEqual(s.eventsOf('videoPublished').map((p) => p.peer + '/' + p.source), ['A/screen', 'B/camera']);
    assert.deepStrictEqual(s.v.publications().map((p) => p.peer).sort(), ['A', 'B']);

    s.ctl({ type: 'video_unpublished', peer: 'A', source: 'screen' });
    assert.deepStrictEqual(s.eventsOf('videoUnpublished'), [{ peer: 'A', source: 'screen' }]);
    s.ctl({ type: 'video_published', peer: 'A', source: 'screen', codec: 'vp8', layers: [] });
    assert.strictEqual(s.take().filter((m) => m.type === 'video_subscribe').length, 1, 'no resubscribe after a republish');
});

test('subscribing again from the video-published handler sends nothing new; new options do', () => {
    const s = session();
    s.ctl({ type: 'video_published', peer: 'A', source: 'camera' });
    s.v.subscribe('A', 'camera', { maxLayer: 1 });
    assert.strictEqual(s.take().length, 1);
    s.ctl({ type: 'video_unpublished', peer: 'A', source: 'camera' });
    s.events.length = 0;
    s.ctl({ type: 'video_published', peer: 'A', source: 'camera' });
    assert.strictEqual(s.eventsOf('videoPublished').length, 1);
    s.v.subscribe('A', 'camera', { maxLayer: 1 });
    assert.deepStrictEqual(s.take(), [{ type: 'video_subscribe', peer: 'A', source: 'camera', layer: 'auto', max_layer: 1 }]);
    s.v.subscribe('A', 'camera', { layer: 2 });
    assert.deepStrictEqual(s.take(), [{ type: 'video_subscribe', peer: 'A', source: 'camera', layer: 2 }]);
});

test('binary frames: video is claimed and routed, other v2 frames are not', () => {
    const s = session();
    const audio = V2.Protocol.encodeAudio('r', 'A', 1, new Uint8Array([1, 2]));
    assert.strictEqual(s.v.tryHandleBinary(audio), false);
    const video = P.encodeFrame('r', 'A', { keyframe: true, codec: P.CODEC_VP8, frameSeq: 1, fragIndex: 0, fragCount: 2, data: new Uint8Array([9]) });
    assert.strictEqual(s.v.tryHandleBinary(video), true, 'unsubscribed video must still be claimed');
    s.ctl({ type: 'video_published', peer: 'A', source: 'camera' });
    s.v.subscribe('A', 'camera');
    s.v.tryHandleBinary(video);
    const st = s.v.stats().receiving['A/camera'];
    assert.strictEqual(st.bytesReceived, video.byteLength);
    assert.strictEqual(st.keyframeRequests, 0, 'a keyframe in flight asked for another');
    const garbage = new Uint8Array([0xcf, 0x02, 0x09, 0x01, 0x72, 0x01, 0x41, 0xff]);
    assert.strictEqual(s.v.tryHandleBinary(garbage), true);
});

test('a torn frame asks the relay for a keyframe for that publication', () => {
    const s = session();
    s.ctl({ type: 'video_published', peer: 'A', source: 'camera' });
    s.v.subscribe('A', 'camera');
    s.take();
    const k = P.packetize('r', 'A', { keyframe: true, codec: P.CODEC_VP8, frameSeq: 1 }, new Uint8Array(10));
    const d = P.packetize('r', 'A', { keyframe: false, codec: P.CODEC_VP8, frameSeq: 3 }, new Uint8Array(10));
    s.v.tryHandleBinary(k[0]);
    s.v.tryHandleBinary(d[0]);
    assert.deepStrictEqual(s.take(), [{ type: 'video_keyframe_request', peer: 'A', source: 'camera' }]);
});

test('a room switch forgets the old room and republishes local video', () => {
    const s = session();
    s.v.publish('camera', fakeStream(1280, 720));
    s.ctl({ type: 'video_published', peer: 'me', source: 'camera' });
    s.ctl({ type: 'video_published', peer: 'A', source: 'screen' });
    s.v.subscribe('A', 'screen');
    s.take();
    s.v.roomChanged();
    assert.deepStrictEqual(s.take().map((m) => m.type + ':' + m.source), ['video_publish:camera']);
    assert.strictEqual(s.v.publishers.get('camera').acked, false);
    assert.deepStrictEqual(s.eventsOf('videoUnpublished'), [{ peer: 'A', source: 'screen' }]);
    assert.deepStrictEqual(s.v.publications(), []);
    // The relay drops a publication on a room switch and says so; capture keeps going.
    s.ctl({ type: 'video_unpublished', peer: 'me', source: 'camera' });
    assert.ok(s.v.localStream('camera'));
});

test('a track ended by the browser unpublishes and names the source', () => {
    const s = session();
    const stream = fakeStream(1920, 1080);
    s.v.publish('screen', stream);
    s.ctl({ type: 'video_published', peer: 'me', source: 'screen' });
    s.take();
    stream.track.fire('ended');
    assert.deepStrictEqual(s.take(), [{ type: 'video_unpublish', source: 'screen' }]);
    assert.strictEqual(s.eventsOf('screenShareEnded').length, 1);
    assert.deepStrictEqual(s.eventsOf('local-video-unpublished'), ['screen']);
});

test('unpublish before the ack rejects the pending publish', async () => {
    const s = session();
    const p = s.v.publish('camera', fakeStream(640, 360));
    s.v.unpublish('camera');
    await assert.rejects(p, /unpublished before the relay answered/);
    assert.deepStrictEqual(s.eventsOf('local-video-unpublished'), ['camera']);
});

test('encoder configuration failure releases every encoder and capture', async () => {
    const s = session();
    const stream = fakeStream(1280, 720);
    const configure = FakeEncoder.prototype.configure;
    const first = FakeEncoder.all.length;
    FakeEncoder.prototype.configure = function (c) {
        configure.call(this, c);
        if (c.height === 360) throw new Error('unsupported encoder configuration');
    };
    try {
        await assert.rejects(s.v.publish('camera', stream), /unsupported encoder/);
        assert.ok(stream.track.stopped);
        assert.strictEqual(s.v.localStream('camera'), null);
        assert.ok(FakeEncoder.all.slice(first).every(e => e.state === 'closed'));
    } finally { FakeEncoder.prototype.configure = configure; }
});

test('resize waits for a new ack without consuming the first keyframe', () => {
    const s = session();
    s.v.publish('camera', fakeStream(1280, 720));
    s.ctl({ type: 'video_published', peer: 'me', source: 'camera' });
    s.ctl({ type: 'video_layers', source: 'camera', layers: [0] });
    const pub = s.v.publishers.get('camera');
    pub.lastFrameAt = -Infinity;
    let closed = false;
    pub.onFrame({ displayWidth: 640, displayHeight: 360, close() { closed = true; } });
    assert.ok(closed);
    assert.strictEqual(pub.acked, false);
    assert.strictEqual(pub.encoders[0].encoded.length, 0);
    assert.strictEqual(pub.forceKey[0], true);
    s.ctl({ type: 'video_published', peer: 'me', source: 'camera' });
    assert.strictEqual(pub.forceKey[0], true);
});

// VP8 carries no rotation, so a phone's rotated frame must be drawn upright first.
test('a rotated camera frame is redrawn even when a layer matches its size', () => {
    const s = session();
    s.v.publish('camera', fakeStream(480, 640));
    s.ctl({ type: 'video_published', peer: 'me', source: 'camera' });
    const pub = s.v.publishers.get('camera');
    pub.setActiveLayers([2]);
    const drawn = [];
    global.OffscreenCanvas = class { constructor(w, h) { this.width = w; this.height = h; } getContext() { return { drawImage: (...a) => drawn.push(a) }; } };
    global.VideoFrame = class { close() {} };
    const upright = { displayWidth: 480, displayHeight: 640, close() {} };
    const rotated = { displayWidth: 480, displayHeight: 640, rotation: 90, close() {} };
    pub.lastFrameAt = -Infinity; // or the frame-rate limit drops it on a fast start
    pub.onFrame(upright);
    assert.strictEqual(drawn.length, 0);
    pub.lastFrameAt = -Infinity;
    pub.onFrame(rotated);
    assert.deepStrictEqual(drawn, [[rotated, 0, 0, 480, 640]]);
    assert.strictEqual(pub.encoders[2].encoded.length, 2);
});

test('publisher reduces encoder bitrate under pressure and recovers with a keyframe', () => {
    const s = session();
    s.v.publish('camera', fakeStream(1280, 720));
    s.ctl({ type: 'video_published', peer: 'me', source: 'camera' });
    const pub = s.v.publishers.get('camera');
    pub.adaptBitrate(2 << 20, 0);
    assert.strictEqual(pub.stats.bitrateScale, 0.75);
    assert.strictEqual(pub.encoders[2].config.bitrate, 1125000);
    pub.adaptBitrate(2 << 20, 500);
    assert.strictEqual(pub.stats.bitrateScale, 0.75, 'reconfigured too frequently');
    pub.forceKey.fill(false);
    pub.adaptBitrate(0, 2000);
    assert.strictEqual(pub.stats.bitrateScale, 0.85);
    assert.ok(pub.forceKey.every(Boolean));
    for (let now = 4000; now <= 10000; now += 2000) pub.adaptBitrate(0, now);
    assert.strictEqual(pub.stats.bitrateScale, 1);
    assert.deepStrictEqual(pub.stats.bitratesKbps, [150, 500, 1500]);
});

test('high-layer raw deltas are skipped without consuming encoder references', () => {
    const s = session();
    s.v.publish('camera', fakeStream(1280, 720));
    s.ctl({ type: 'video_published', peer: 'me', source: 'camera' });
    const pub = s.v.publishers.get('camera');
    pub.setActiveLayers([2]);
    pub.adaptBitrate(1.5 * (1 << 20), performance.now());
    pub.forceKey.fill(false);
    pub.lastKeyAt.fill(performance.now());
    pub.lastFrameAt = -Infinity;
    pub.o.bufferedAmount = () => 1.5 * (1 << 20);
    let closed = false;
    pub.onFrame({ displayWidth: 1280, displayHeight: 720, close() { closed = true; } });
    assert.ok(closed);
    assert.strictEqual(pub.encoders[2].encoded.length, 0);
    assert.strictEqual(pub.seq[2], 0);
    pub.o.bufferedAmount = () => 0;
    pub.lastFrameAt = -Infinity;
    pub.requestKeyframe(2);
    pub.onFrame({ displayWidth: 1280, displayHeight: 720, close() {} });
    assert.strictEqual(pub.encoders[2].encoded[0].keyFrame, true);
});

test('screen defaults follow native size and half size rather than a 1080p cap', () => {
    const s = session();
    s.v.publish('screen', fakeStream(2560, 1440));
    assert.deepStrictEqual(s.take()[0].layers, [
        { layer: 0, width: 1280, height: 720, kbps: 400 },
        { layer: 1, width: 2560, height: 1440, kbps: 2000 },
    ]);
});

test('plain non-video errors are left to the transport handler', () => {
    const s = session();
    assert.strictEqual(s.ctl({ type: 'error', error: 'video unavailable' }), false);
});

(async () => {
    let failed = 0;
    for (const [name, fn] of tests) {
        try {
            await fn();
            console.log('ok   ' + name);
        } catch (err) {
            failed++;
            console.log('FAIL ' + name + '\n     ' + (err && err.stack));
        }
    }
    console.log(failed ? failed + ' of ' + tests.length + ' failed' : 'all ' + tests.length + ' passed');
    // Publish timeouts would hold the loop open for 5 s.
    process.exit(failed ? 1 : 0);
})();

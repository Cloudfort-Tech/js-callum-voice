// Run after `npm run build`: node test/video-protocol.test.mjs
// Vectors are byte-for-byte the ones in internal/protocol/video_test.go.

import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const callum = createRequire(import.meta.url)('../dist/index.js');
const V2 = { Protocol: callum };
const { VideoProtocol: P, Reassembler, planLayers, DEFAULT_LAYERS } = callum;

const hex = (b) => Buffer.from(b).toString('hex');
const unhex = (s) => new Uint8Array(Buffer.from(s, 'hex'));

const vectors = [
    {
        name: 'screen keyframe layer1',
        frag: { keyframe: true, layer: 1, source: P.SOURCE_SCREEN, codec: P.CODEC_VP8,
            frameSeq: 7, timestampUs: 1000000n, fragIndex: 0, fragCount: 2, data: Buffer.from('ab') },
        room: 'r', peer: 'p',
        hex: 'cf02090172017085010000000700000000000f4240000000026162',
    },
    {
        name: 'camera delta layer2 last fragment',
        frag: { keyframe: false, layer: 2, source: P.SOURCE_CAMERA, codec: P.CODEC_VP8,
            frameSeq: 0xDEADBEEF, timestampUs: 0x0102030405060708n, fragIndex: 255, fragCount: 256, data: unhex('ff') },
        room: 'lobby', peer: 'alice',
        hex: 'cf0209056c6f62627905616c69636508' + '01deadbeef0102030405060708' + '00ff0100' + 'ff',
    },
    {
        name: 'camera h264 single fragment',
        frag: { keyframe: true, layer: 0, source: P.SOURCE_CAMERA, codec: P.CODEC_H264,
            frameSeq: 1, timestampUs: 33333n, fragIndex: 0, fragCount: 1, data: unhex('000001') },
        room: 'r', peer: 'p',
        hex: 'cf02090172017080020000000100000000000082350000000100' + '0001',
    },
];

const tests = [];
const test = (name, fn) => tests.push([name, fn]);

test('vectors encode and decode like the relay', () => {
    for (const v of vectors) {
        const got = P.encodeFrame(v.room, v.peer, v.frag);
        assert.strictEqual(hex(got), v.hex, v.name);
        assert.ok(P.isVideoFrame(got), v.name);
        const pkt = V2.Protocol.tryDecode(got);
        assert.strictEqual(pkt.type, P.TYPE_VIDEO);
        assert.strictEqual(pkt.room, v.room);
        assert.strictEqual(pkt.peer, v.peer);
        const f = P.decodePayload(pkt.payload);
        assert.ok(f, v.name + ': refused');
        for (const k of ['keyframe', 'layer', 'source', 'codec', 'frameSeq', 'fragIndex', 'fragCount']) {
            assert.strictEqual(f[k], v.frag[k], v.name + ': ' + k);
        }
        assert.strictEqual(f.timestampUs, Number(v.frag.timestampUs), v.name + ': timestampUs');
        assert.strictEqual(hex(f.data), hex(v.frag.data), v.name + ': data');
    }
});

test('a max chunk fills the payload exactly', () => {
    const payload = P.encodePayload({ codec: P.CODEC_VP8, frameSeq: 0, fragIndex: 0, fragCount: 1,
        data: new Uint8Array(P.MAX_CHUNK).fill(1) });
    assert.strictEqual(payload.byteLength, 8192);
    assert.ok(P.decodePayload(payload));
});

test('decode refuses what the relay refuses', () => {
    const good = { codec: P.CODEC_VP8, frameSeq: 0, fragIndex: 0, fragCount: 1, data: unhex('01') };
    assert.ok(P.decodePayload(P.encodePayload(good)));
    const mutate = (f) => { const b = P.encodePayload(good); f(b); return b; };
    const cases = {
        'short': P.encodePayload(good).subarray(0, P.HEADER_BYTES - 1),
        'reserved flag': mutate((b) => { b[0] |= 0x10; }),
        'layer 3': mutate((b) => { b[0] |= 0x0C; }),
        'source 2': mutate((b) => { b[0] |= 0x02; }),
        'codec 0': mutate((b) => { b[1] = 0; }),
        'codec 9': mutate((b) => { b[1] = 9; }),
        'fragCount 0': mutate((b) => { b[16] = 0; b[17] = 0; }),
        'fragCount 257': mutate((b) => { b[16] = 1; b[17] = 1; }),
        'index==count': mutate((b) => { b[15] = 1; }),
        'empty chunk': P.encodePayload(Object.assign({}, good, { data: new Uint8Array(0) })),
        'oversize chunk': P.encodePayload(Object.assign({}, good, { data: new Uint8Array(P.MAX_CHUNK + 1) })),
    };
    for (const [name, b] of Object.entries(cases)) {
        assert.strictEqual(P.decodePayload(b), null, name + ': accepted');
    }
});

function fragmentsOf(frames) {
    return frames.map((f) => P.decodePayload(V2.Protocol.tryDecode(f).payload));
}

function frame(seq, keyframe, size, layer) {
    const bytes = new Uint8Array(size);
    for (let i = 0; i < size; i++) bytes[i] = (seq * 31 + i) & 0xff;
    return { bytes, frags: fragmentsOf(P.packetize('room', 'peer', {
        keyframe, layer: layer || 0, source: P.SOURCE_CAMERA, codec: P.CODEC_VP8, frameSeq: seq, timestampUs: seq * 33333,
    }, bytes)) };
}

test('packetize splits at MAX_CHUNK and the reassembler restores the frame', () => {
    const key = frame(1, true, P.MAX_CHUNK * 2 + 5);
    assert.strictEqual(key.frags.length, 3);
    assert.deepStrictEqual(key.frags.map((f) => f.data.byteLength), [P.MAX_CHUNK, P.MAX_CHUNK, 5]);
    const r = new Reassembler();
    assert.strictEqual(r.push(key.frags[0]), null);
    assert.strictEqual(r.push(key.frags[1]), null);
    const out = r.push(key.frags[2]);
    assert.ok(out && out.keyframe);
    assert.strictEqual(hex(out.data), hex(key.bytes));
    assert.strictEqual(r.stalled, false);

    const delta = frame(2, false, 100);
    assert.strictEqual(delta.frags.length, 1);
    assert.strictEqual(hex(r.push(delta.frags[0]).data), hex(delta.bytes));
    assert.strictEqual(r.framesLost, 0);
});

test('more than 256 fragments is refused', () => {
    assert.strictEqual(P.packetize('r', 'p', { frameSeq: 1 }, new Uint8Array(P.MAX_CHUNK * 256 + 1)), null);
    assert.strictEqual(P.packetize('r', 'p', { frameSeq: 1 }, new Uint8Array(P.MAX_CHUNK * 256)).length, 256);
});

test('a lost fragment holds every delta until the next keyframe', () => {
    const r = new Reassembler();
    const k1 = frame(1, true, 10);
    r.push(k1.frags[0]);
    const broken = frame(2, false, P.MAX_CHUNK + 1);
    r.push(broken.frags[0]); // second fragment never arrives
    const d3 = frame(3, false, 10);
    assert.strictEqual(r.push(d3.frags[0]), null, 'delta after a torn frame decoded');
    assert.ok(r.stalled && r.needKeyframe);
    const d4 = frame(4, false, 10);
    assert.strictEqual(r.push(d4.frags[0]), null);
    const k5 = frame(5, true, 10);
    assert.ok(r.push(k5.frags[0]), 'keyframe did not recover');
    assert.strictEqual(r.stalled, false);
    assert.ok(r.push(frame(6, false, 10).frags[0]));
    assert.strictEqual(r.framesLost, 3);
});

test('a seq gap on deltas means a lost frame', () => {
    const r = new Reassembler();
    r.push(frame(1, true, 10).frags[0]);
    assert.ok(r.push(frame(2, false, 10).frags[0]));
    assert.strictEqual(r.push(frame(4, false, 10).frags[0]), null);
    assert.ok(r.stalled);
});

test('seq wraps at 2^32 without a gap', () => {
    const r = new Reassembler();
    r.push(frame(0xFFFFFFFF, true, 10).frags[0]);
    assert.ok(r.push(frame(0, false, 10).frags[0]));
});

test('a layer switch starts on a keyframe without counting as a stall', () => {
    const r = new Reassembler();
    r.push(frame(1, true, 10, 1).frags[0]);
    const old = frame(2, false, P.MAX_CHUNK + 1, 1);
    r.push(old.frags[0]); // the relay switched mid-frame
    const high = frame(9, true, 10, 2);
    const out = r.push(high.frags[0]);
    assert.ok(out && out.layer === 2);
    assert.strictEqual(r.stalled, false);
    assert.ok(r.push(frame(10, false, 10, 2).frags[0]));
    // A delta from the old layer is a different stream: it needs its own keyframe.
    assert.strictEqual(r.push(frame(3, false, 10, 1).frags[0]), null);
});

test('the first delta of a subscription waits silently for a keyframe', () => {
    const r = new Reassembler();
    assert.strictEqual(r.stalled, false);
    assert.ok(r.needKeyframe);
    r.push(frame(5, true, P.MAX_CHUNK + 1).frags[0]);
    assert.strictEqual(r.stalled, false, 'a keyframe in flight is not a loss');
});

test('planLayers never upscales and keeps the aspect', () => {
    assert.deepStrictEqual(planLayers(DEFAULT_LAYERS.camera, 1280, 720).map((l) => [l.layer, l.width, l.height]),
        [[0, 320, 180], [1, 640, 360], [2, 1280, 720]]);
    assert.deepStrictEqual(planLayers(DEFAULT_LAYERS.camera, 640, 480).map((l) => [l.width, l.height]),
        [[240, 180], [480, 360], [640, 480]]);
    assert.deepStrictEqual(planLayers(DEFAULT_LAYERS.camera, 320, 180).map((l) => l.height), [180]);
    assert.deepStrictEqual(planLayers(DEFAULT_LAYERS.camera, 160, 90).map((l) => [l.width, l.height]), [[160, 90]]);
    assert.deepStrictEqual(planLayers(DEFAULT_LAYERS.screen, 2560, 1440).map((l) => [l.width, l.height]),
        [[960, 540], [1920, 1080]]);
    for (const l of planLayers(DEFAULT_LAYERS.screen, 1366, 768)) {
        assert.strictEqual(l.width % 2, 0);
        assert.strictEqual(l.height % 2, 0);
    }
});

let failed = 0;
for (const [name, fn] of tests) {
    try {
        fn();
        console.log('ok   ' + name);
    } catch (err) {
        failed++;
        console.log('FAIL ' + name + '\n     ' + (err && err.message));
    }
}
console.log(failed ? failed + ' of ' + tests.length + ' failed' : 'all ' + tests.length + ' passed');
process.exit(failed ? 1 : 0);

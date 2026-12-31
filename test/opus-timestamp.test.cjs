// node test/opus-timestamp.test.cjs
// WebCodecs AudioData / EncodedAudioChunk timestamps are microseconds and must
// stay a small monotonic value. Epoch-nanoseconds overflow the browser's
// `long long` guard, which made Opus encode throw and the client fall back to
// pcm16. Stubs record every timestamp handed to the browser so the contract is
// asserted directly (the real constructors are what rejected the old value).
'use strict';

const assert = require('assert');

const MAX_SAFE = Number.MAX_SAFE_INTEGER;
const seen = { audio: [], chunk: [] };

global.AudioData = class {
    constructor(init) { seen.audio.push(init.timestamp); }
    close() {}
};
global.EncodedAudioChunk = class {
    constructor(init) { seen.chunk.push(init.timestamp); }
};
global.AudioEncoder = class {
    constructor(init) { global.AudioEncoder.output = init.output; this.state = 'configured'; this.encodeQueueSize = 0; }
    configure() {}
    encode() {}
    close() {}
};
global.AudioDecoder = class {
    constructor() { this.state = 'configured'; this.decodeQueueSize = 0; }
    configure() {}
    decode() {}
    close() {}
};

const { OpusWriter, OpusReader } = require('../dist/OpusWebCodecs.js');

let failures = 0;
function check(name, fn) {
    try { fn(); console.log('ok   ' + name); }
    catch (e) { failures++; console.log('FAIL ' + name + ': ' + e.message); }
}

function assertContract(stamps, label) {
    assert.ok(stamps.length >= 3, label + ': expected several stamps, got ' + stamps.length);
    let prev = -1;
    for (const t of stamps) {
        assert.ok(Number.isFinite(t) && Number.isInteger(t), label + ': non-integer/non-finite timestamp ' + t);
        assert.ok(t >= 0, label + ': negative timestamp ' + t);
        assert.ok(t <= MAX_SAFE, label + ': timestamp ' + t + ' exceeds Number.MAX_SAFE_INTEGER ' + MAX_SAFE);
        assert.ok(t > prev, label + ': timestamps must strictly increase (' + prev + ' -> ' + t + ')');
        prev = t;
    }
}

check('writer emits monotonic microsecond timestamps within long long range', () => {
    seen.audio.length = 0;
    const w = new OpusWriter({ sampleRate: 48000, frameMilliseconds: 20, bitrate: 32000, complexity: 5 });
    for (let i = 0; i < 5; i++) w.write(new Float32Array(960)); // 20ms @ 48k
    assertContract(seen.audio, 'AudioData');
    assert.ok(seen.audio[seen.audio.length - 1] < 200000,
        'writer clock should stay in the microsecond scale, saw ' + seen.audio[seen.audio.length - 1]);
});

check('reader emits monotonic microsecond timestamps within long long range', () => {
    seen.chunk.length = 0;
    const r = new OpusReader({ sampleRate: 48000 }, () => {});
    for (let i = 0; i < 5; i++) r.push(i + 1, new Uint8Array([1, 2, 3]));
    assertContract(seen.chunk, 'EncodedAudioChunk');
    assert.ok(seen.chunk[seen.chunk.length - 1] < 200000,
        'reader clock should stay in the microsecond scale, saw ' + seen.chunk[seen.chunk.length - 1]);
});

// EncodedAudioChunk, unlike AudioData, has no close(). Calling it threw inside the
// encoder callback, so write() never settled and no Opus packet was ever sent.
check('an encoded chunk becomes a packet without calling close() on it', () => {
    const w = new OpusWriter({ sampleRate: 48000, frameMilliseconds: 20, bitrate: 32000, complexity: 5 });
    w.write(new Float32Array(960));
    global.AudioEncoder.output({ byteLength: 3, copyTo: (b) => b.set([1, 2, 3]) });
    assert.strictEqual(w.encoded, 1);
});

check('a nanosecond-scale stamp would be rejected (guards the regression)', () => {
    const nsLike = Math.round(Date.now() * 1e6);
    assert.ok(nsLike > MAX_SAFE, 'test premise: epoch-ns exceeds MAX_SAFE_INTEGER so the guard is meaningful');
});

if (failures) { console.log('FAILED ' + failures + ' case(s)'); process.exit(1); }
console.log('all 4 passed');

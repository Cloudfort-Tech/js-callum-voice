'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { VoiceChatSDK, VoiceClientState } = require('../dist/index.js');
const { encode, TYPE_BYE } = require('../dist/CallumProtocol.js');

function sdk() {
    const c = new VoiceChatSDK({ server: 'localhost', apiKey: 'test', peerId: 'me', autoReconnect: false });
    const events = [], worklet = [];
    c.inner._state = VoiceClientState.InRoom;
    c.inner.currentRoom = 'r';
    c.inner.playbackNode = { port: { postMessage: (m) => worklet.push(m) }, disconnect() {} };
    c.on('peer-joined', (p) => events.push(['joined', p]));
    c.on('peer-left', (p) => events.push(['left', p]));
    const say = (type, peer, room = 'r') => c.inner.handleControlText(JSON.stringify({ type, room, peer }));
    return { c, events, worklet, say };
}

test('a silent peer is listed on arrival and removed on departure', () => {
    const { c, events, worklet, say } = sdk();
    assert.equal(say('peer_joined', 'b'), true);
    say('peer_joined', 'b');
    assert.deepEqual(c.getPeers(), ['b']);
    assert.equal(say('peer_left', 'b'), true);
    assert.deepEqual(c.getPeers(), []);
    assert.deepEqual(events, [['joined', 'b'], ['left', 'b']]);
    assert.deepEqual(worklet, [{ type: 'remove', peerId: 'b' }]);
});

test('a goodbye frame and peer_left report one departure', () => {
    const { c, events, say } = sdk();
    say('peer_joined', 'b');
    c.inner.handleBinaryMessage(encode(TYPE_BYE, 'r', 'b', new Uint8Array(0)));
    say('peer_left', 'b');
    assert.deepEqual(events, [['joined', 'b'], ['left', 'b']]);
});

test('ourselves, other rooms and malformed peers are ignored', () => {
    const { c, events, say } = sdk();
    say('peer_joined', 'me');
    say('peer_joined', 'x', 'other');
    say('peer_joined', '');
    say('peer_joined', 7);
    c.inner.currentRoom = null;
    say('peer_joined', 'y');
    assert.deepEqual(c.getPeers(), []);
    assert.deepEqual(events, []);
});

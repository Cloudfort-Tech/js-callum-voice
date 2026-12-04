# Callum Voice Web

Real-time voice chat SDK for web browsers. Connects to the Callum voice service over WebSocket, captures microphone audio via **AudioWorklet**, and plays back remote peer audio with spatial mixing and proper device routing.

Speaks **protocol v2** — the same wire format as the Go relay and the .NET, Java and Unity SDKs — with an honest fallback to the legacy v1 framing when the server predates v2.

## Install

```bash
npm install @cloudfort/callum-voice
```

Package coordinates: `@cloudfort/callum-voice` (CJS `dist/index.js`, ESM `dist/index.mjs`, types `dist/index.d.ts`). Zero runtime dependencies — browser Web APIs only.

## Documented entry point: `VoiceChatSDK`

The online docs show an event-name façade, so a copied example runs verbatim:

```js
import { VoiceChatSDK } from '@cloudfort/callum-voice';

const client = new VoiceChatSDK({
  server: 'callem.cloudfort.ir',
  apiKey: 'vc_live_YOUR_API_KEY',
  peerId: 'user-123',
  sampleRate: 48000,
  autoReconnect: true,
  echoCancellation: true,
  noiseSuppression: true,
  autoGainControl: true,
});

client.on('connected', () => client.joinRoom('meeting-123'));
client.on('room-joined', (room) => console.log('Joined', room));
client.on('peer-joined', (peerId) => console.log('Peer joined:', peerId));
client.on('peer-speaking', (peerId, speaking) => {});
client.on('peer-left', (peerId) => {});
client.on('auth-failed', () => {});
client.on('error', (err) => {});

await client.connect();

client.enableMic();
client.disableMic();
await client.toggleMic();

client.getPeers();            // string[]
client.isPeerSpeaking('u2');  // boolean
client.getCurrentRoom();      // string | null
```

`VoiceChatSDK` wraps `VoiceClient` (`client.inner`) — use the wrapper for the
documented surface, the client for the full v2 set (`getStats()`, spatial,
codec). Event names match the script-tag build served by the relay
(`/voice-chat-sdk.js`, the `web/voice-chat-sdk.js` file in the relay repo, which
also exposes `window.VoiceChatSDK`), so code written for either works against
both — including `state-changed`, whose values are the `VoiceClientState` numbers
exposed there as `VoiceChatSDK.States`. `test/docs-api.test.mjs` asserts this
surface against the docs snippet, and the relay's
`scripts/test-served-web.mjs` asserts the same 19-name vocabulary against the
served copy.

## Features

- **Protocol v2** framing, byte-identical to the native SDKs and the Go relay
- **Opus HD codec via WebCodecs** where the browser supports it; honest degradation to PCM inside v2 framing where it does not
- **Noise gate** (adaptive noise floor + hangover) running on the audio render thread inside the capture AudioWorklet
- **3D spatial audio**: per-peer distance attenuation + equal-power azimuth pan, mixed with slewed stereo gains in the playback AudioWorklet
- **Measured RTT**: periodic v2 ping/pong probes feed `getLatencyMicros()` and `onLatencyMeasured`
- **Automatic reconnection** with room/mic state restoration
- **Peer speaking detection** via RMS analysis
- **TypeScript** with full type definitions

## Quick Start

```typescript
import { VoiceClient, createVoiceConfig } from '@cloudfort/callum-voice';

const client = new VoiceClient(createVoiceConfig({
  server: 'callem.cloudfort.ir',
  apiKey: 'vc_live_YOUR_API_KEY',
  peerId: 'user_123',
}));

client.setListener({
  onConnected: () => {
    console.log('Connected!');
    client.joinRoom('general');
  },
  onPeerJoined: (peerId) => console.log(`${peerId} joined`),
  onPeerSpeaking: (peerId) => console.log(`${peerId} is speaking`),
  onPeerStopped: (peerId) => console.log(`${peerId} stopped speaking`),
  onPeerLeft: (peerId) => console.log(`${peerId} left`),
  // v2 events (same names as the native SDKs)
  onCodecChanged: (codec) => console.log(`room codec: ${codec}`),
  onLatencyMeasured: (us) => console.log(`measured RTT ${us} µs`),
  onPeerMoved: (peerId, x, y, z) => {},
  onTransportDegraded: (reason) => console.warn(`v2 degraded: ${reason}`),
  onError: (err) => console.error('Error:', err),
});

await client.connect();
await client.joinRoom('general');
await client.enableMic();
client.setPeerPosition(10, 0, 3, 1); // publish where you sit, for 3D panning
```

## Protocol v2

### Framing

Every v2 message is one WebSocket **binary** frame:

```
[1B magic=0xCF][1B version=0x02][1B type][1B roomLen][room][1B peerLen][peer][payload]
```

| Type | Value | Payload |
|------|-------|---------|
| handshake | `01` | JSON: `{"token","room","peer","proto":2,"codec","frame_ms","spatial","bitrate_bps","client_ts_ns"}` |
| audio | `02` | `[4B big-endian seq][Opus packet \| int16 little-endian mono PCM]` |
| spatial | `03` | JSON: `{"x","y","z","gain"}` |
| ping / pong | `04` / `05` | 16 bytes big-endian (`int64 clientTsNs`, `int64 serverTsNs`); 8-byte stamps also accepted. RTT = now − clientTsNs on the pong |
| bye | `06` | empty |
| ack | `07` | handshake-ack JSON |
| error | `08` | UTF-8 reason |

Room and peer ids are **UTF-8 bytes** (Persian room ids work unchanged — the relay keys rooms on raw bytes), clamped to the one-byte length header on a code-point boundary: continuation bytes are backed off, and a length header is never smaller than the bytes written. Audio sequence numbers are 4-byte big-endian, wrapping at 2³².

These are the same bytes the Go relay's test suite pins (shared vectors for audio, spatial and ping frames; see `test/protocol.test.mjs` — run it with plain Node ≥ 22).

### Handshake and codec negotiation

1. The WebSocket URL carries `&proto=2&codec=…&frame_ms=…&spatial=…`; the relay pins the room codec from the first joiner.
2. After the socket opens the client sends its v2 `hello`; the `hello_ack` (or the `udp_token` message) carries the room's **authoritative** `codec` — the ack wins over local config.
3. Once a token is issued the client also sends the binary v2 handshake frame (`type 01`) in native-SDK framing.
4. If this browser cannot honour the acked codec, the client emits `onTransportDegraded` and falls back to `pcm16` **inside v2 framing** — never silently. A relay that never answers v2 ends the negotiation and the client resumes legacy v1 framing (`[1B RoomLen][Room][1B PeerLen][Peer][PCM]`), so old servers keep working (`useProtocolV2: false` forces the v1 path).

### What a browser can and cannot do (honest list)

- **No UDP from a browser.** The v2 data plane rides the control WebSocket in byte-identical framing, so a browser peer and a UDP native peer interoperate through the relay — but the browser's own carrier is WebSocket. Real browser UDP would need WebTransport/HTTP-3, which this SDK does **not** implement. `enableUdp` exists only for cross-SDK config parity.
- **Opus via WebCodecs** (`AudioEncoder`/`AudioDecoder`). Where the platform lacks Opus support the channel keeps v2 framing with PCM and fires `onTransportDegraded`.
- **No FEC/PLC claims.** WebCodecs exposes neither Opus packet-loss concealment nor in-band FEC retrieval, so the SDK *counts* lost frames from sequence gaps (`packetsLost`) but has no concealment counter and `usingInbandFec()` honestly returns `false`. Config fields `enableOpusFec`, `expectedPacketLossPercent`, `enableOpusDtx` are accepted for API parity and have no observable effect in browsers.
- **Noise suppression** is the browser's own WebAudio processing (plus the SDK noise gate); its *applied* state is read back from the microphone track settings into `getStats()`, not assumed.
- **The relay enforces an origin allowlist.** A browser always sends `Origin`, and the relay refuses the upgrade for a host that is not in its `ALLOWED_ORIGINS` — while native SDKs never send `Origin`, so the same key works from a native app and silently fails in a page. The refusal is invisible to JavaScript (a failed handshake exposes no response), so verify it out of band: `curl -i -H 'Origin: https://your.site' 'https://<relay>/ws?room=x&peer=y&api_key=…'`. `403 {"error":"origin not allowed","origin":…}` names the missing entry; older relay builds answer `403 Forbidden` with a body of just `Forbidden`.

### Measured vs. estimated

Everything `getStats()` / `getLatencyMicros()` reports is **measured by this client**: RTT is a ping/pong round trip on one clock (no time sync needed), `packetsLost` is sequence-gap arithmetic, `microphoneLevel` is the gate's RMS. A zero means "not measured yet". The `sub-10 ms` figure in product copy refers to the relay path, not a browser promise — the SDK never claims it; it reports what it actually measured.

Codec payload numbers (measured 2026-12-04 on the served implementation with the platform libopus build): a 20 ms speech frame at 24 kbps with in-band FEC measures 49–86 bytes (~34 kbps) versus 768 kbps for 48 kHz mono PCM; DTX collapses silence toward ~1 byte per frame; Opus packets never exceed 1275 bytes. Valid Opus frame sizes: 2/3/5/10/20/40/60 ms.

## API

### `createVoiceConfig(overrides)`

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `server` | `string` | `''` | Server address (e.g. `callem.cloudfort.ir`) |
| `apiKey` | `string` | `''` | API key from account registration |
| `peerId` | `string` | `''` | Unique peer identifier |
| `useTls` | `boolean` | `undefined` | Force WSS/WS. Auto-detected when undefined |
| `sampleRate` | `number` | `48000` | Audio sample rate in Hz |
| `autoReconnect` | `boolean` | `true` | Auto reconnect on disconnect |
| `maxReconnectAttempts` | `number` | `5` | Max reconnection attempts |
| `reconnectDelayMs` | `number` | `2000` | Delay between reconnect attempts |
| `echoCancellation` | `boolean` | `true` | Browser echo cancellation |
| `noiseSuppression` | `boolean` | `true` | Browser noise suppression |
| `autoGainControl` | `boolean` | `true` | Browser auto gain control |

Protocol v2 options (same names as the native SDKs' `VoiceConfig`):

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `useProtocolV2` | `boolean` | `true` | Speak v2; fall back to legacy v1 framing if the relay predates v2 |
| `enableUdp` | `boolean` | `false` | Parity-only: browsers cannot open UDP; v2 rides the WebSocket |
| `useOpus` | `boolean` | `true` | Transmit Opus when the room pins it; false keeps PCM inside v2 |
| `opusFrameMilliseconds` | `number` | `20` | Frame size (2/3/5/10/20/40/60) |
| `opusBitrate` | `number` | `24000` | Target bitrate in bits/s |
| `opusComplexity` | `number` | `10` | Encoder complexity 0–10 |
| `enableOpusFec` | `boolean` | `true` | Parity-only in browsers (WebCodecs exposes no FEC knob) |
| `expectedPacketLossPercent` | `number` | `10` | Parity-only in browsers |
| `enableOpusDtx` | `boolean` | `false` | Parity-only in browsers; the noise gate suppresses silence instead |
| `enableNoiseGate` | `boolean` | `true` | Gate the microphone before the encoder (runs in the capture worklet) |
| `noiseGateThreshold` | `number` | `0.012` | RMS floor for the gate; 0 keeps only the adaptive floor |
| `noiseGateHangoverMs` | `number` | `220` | How long the gate stays open after speech stops |
| `enableSpatialAudio` | `boolean` | `true` | Exchange positions and pan remote peers |
| `spatialMinDistance` | `number` | `1` | Full level within this distance |
| `spatialMaxDistance` | `number` | `60` | Fully attenuated beyond this distance |
| `v2HandshakeTimeoutMs` | `number` | `4000` | How long to wait for the relay to answer v2 |
| `latencyProbeIntervalMs` | `number` | `2000` | Interval of RTT probes feeding `getLatencyMicros()` |

### `VoiceClient`

#### Properties / getters

| Property | Type | Description |
|----------|------|-------------|
| `state` | `VoiceClientState` | Current connection state |
| `isConnected` / `isInRoom` / `isMicEnabled` | `boolean` | Session flags |
| `currentRoomId` | `string \| null` | Current room ID |
| `peerIds` | `string[]` | Peers in the room |
| `audio` | `AudioContext \| null` | AudioContext (after `joinRoom`) |
| `usingProtocolV2` | `boolean` | Whether v2 framing carries this session |
| `codec` | `'opus' \| 'pcm16'` | What this client actually transmits |
| `microphoneLevel` | `number` | Mic RMS (0–1) from the noise gate |
| `packetsLost` | `number` | Frames missing from peer sequence numbers |

#### Methods

| Method | Returns | Description |
|--------|---------|-------------|
| `connect()` / `disconnect()` | `Promise<void>` / `void` | Connection control |
| `joinRoom(roomId)` / `leaveRoom()` | `Promise<void>` | Room control (sends v2 `bye` on leave) |
| `enableMic()` / `disableMic()` / `toggleMic()` | | Microphone control |
| `getLatencyMicros()` | `number` | Measured ping/pong RTT in µs (0 until first sample) |
| `usingInbandFec()` | `boolean` | Honestly `false` in browsers — WebCodecs can't verify FEC |
| `getStats()` | `VoiceStats` | Snapshot of everything measured this session |
| `setPeerPosition(x, y, z, gain)` | `void` | Publish *your* position (v2 spatial frame); remote peers pan your voice around them. Alias of `publishPosition` |
| `setListenerYaw(radians)` | `void` | Which way the local listener faces (affects peer panning) |
| `pushCaptureFrame(samples)` | `void` | Feed a frame outside the worklet chain (gated, v2-framed) |
| `isPeerSpeaking(peerId)` / `getPeerSpeakingInfo(peerId)` | | Speaking detection |
| `setListener(listener)` / `dispose()` | | Listener / cleanup |

#### Events (VoiceEventListener)

Legacy events are unchanged (`onConnected`, `onPeerJoined`, …). v2 adds, under the native SDKs' names:

| Event | Parameters | Description |
|-------|------------|-------------|
| `onTransportDegraded` | `reason: string` | v2 took an honest fallback path (never silent) |
| `onCodecChanged` | `codec: string` | Room codec applied (`'opus'` / `'pcm16'`) |
| `onLatencyMeasured` | `latencyMicros: number` | A ping/pong round trip was measured |
| `onPeerMoved` | `peerId, x, y, z` | A remote peer published a new position |

### `VoiceStats` (shape of `getStats()`)

`state, room, peers, micEnabled, transport ('websocket'), codec, protocolV2, latencyMicros, microphoneLevel, gateOpen, degradedReason, audioFramesReceived, packetsLost, framesEncoded, framesDropped, bytesTransmitted, inbandFec, echoCancellationApplied, noiseSuppressionApplied, autoGainControlApplied`

There is intentionally no concealment counter — see the honest list above.

## Speaker Routing

Use the `audio` property to route output to a specific device:

```typescript
await client.joinRoom('general');
const devices = await navigator.mediaDevices.enumerateDevices();
const speaker = devices.find(d => d.kind === 'audiooutput');
if (speaker) {
  await client.audio.setSinkId(speaker.deviceId);
}
```

## Legacy protocol v1

Kept for old relays: `[1B RoomLen][RoomID][1B PeerLen][PeerID][PCM Audio]` over the same WebSocket, 16-bit signed mono PCM. Selected automatically when the relay does not answer the v2 negotiation within `v2HandshakeTimeoutMs`, or forced with `useProtocolV2: false`.

## Tests & Build

```bash
npm install
node test/protocol.test.mjs   # wire-format tests on src/, plain Node (no build step)
node test/docs-api.test.mjs   # the documented VoiceChatSDK surface against the docs snippet
npm run build                 # tsc → dist/ (CJS + ESM + .d.ts)
```

The script-tag build the relay serves is a separate file (`web/voice-chat-sdk.js` in
the Go relay repo) and is checked by `node scripts/test-served-web.mjs` there — it
runs the served copy in Node, asserts the same canonical vectors, and asserts that
the event vocabulary and `state-changed` values above are identical on both sides.

## License

MIT

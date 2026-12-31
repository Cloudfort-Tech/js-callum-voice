// Copyright Cloudfort. All Rights Reserved.

import { VoiceClientState } from './VoiceClientState';
import {
  resolveUdpEndpoint,
  normalizeTransportMode,
  TRANSPORT_MODES,
  TransportMode,
  VoiceConfig,
} from './VoiceConfig';
import { VoiceEventListener } from './VoiceEventListener';
import { VoiceStats } from './VoiceStats';
import {
  CallumCodec,
  CODEC_OPUS,
  CODEC_PCM16,
  TYPE_ACK,
  TYPE_AUDIO,
  TYPE_BYE,
  TYPE_ERROR,
  TYPE_PING,
  TYPE_PONG,
  TYPE_SPATIAL,
  encode as encodeFrame,
  encodeAudio,
  encodeHandshake,
  encodeRTT,
  encodeSpatial,
  nowNs,
  readAudioSeq,
  readRtt,
  tryDecode,
  utf8Decode,
  V2Packet,
} from './CallumProtocol';
import { NoiseGate } from './NoiseGate';
import {
  VideoSession, isVideoSupported, VideoSource, VideoCaptureOptions,
  VideoSubscribeOptions, VideoPublication, VideoEventMap,
} from './VideoWebCodecs';
import { SpatialField } from './SpatialField';
import {
  OpusReader,
  OpusWriter,
  opusDecodeSupported,
  opusEncodeSupported,
} from './OpusWebCodecs';
import {
  CAPTURE_PROCESSOR_SOURCE,
  PLAYBACK_PROCESSOR_SOURCE,
  createWorkletBlobUrl,
} from './worklets';

// ── Constants ────────────────────────────────────────────────────────
const SPEAKING_CHECK_INTERVAL_MS = 80;
const SPEAKING_RMS_THRESHOLD = 0.012;
const MAX_OPUS_PACKET = 1276; // RFC 6716: 1275 bytes of frame plus the TOC byte
const MIN_PCM_PACKET = 200; // shortest pcm16 frame any SDK sends is well above this
const PEER_RING_CAPACITY = 96000; // ~2s at 48 kHz

// ── Peer State ───────────────────────────────────────────────────────

interface PeerState {
  peerId: string;
  isSpeaking: boolean;
  rmsLevel: number;
  lastSamples: Float32Array | null;
}

function createPeerState(peerId: string): PeerState {
  return {
    peerId,
    isSpeaking: false,
    rmsLevel: 0,
    lastSamples: null,
  };
}

// ── VoiceClient ──────────────────────────────────────────────────────

/**
 * Browser voice-chat client using Web Audio API and AudioWorklet.
 *
 * Connects to the Callum service over WebSocket, captures microphone audio
 * via AudioWorklet (with the v2 noise gate running on the render thread), and
 * plays back remote peer audio with spatial mixing and proper device routing.
 *
 * When `useProtocolV2` is set (default) the client negotiates protocol v2:
 * byte-identical v2 framing to the Go relay and the native SDKs, carried in
 * WebSocket binary messages because a browser cannot open a raw UDP socket.
 * Opus runs through WebCodecs where the browser supports it; otherwise the
 * channel honestly degrades to PCM inside v2 framing (`onTransportDegraded`).
 * When the relay predates v2 the legacy v1 framing keeps working.
 *
 * @example
 * ```ts
 * import { VoiceClient, createVoiceConfig } from '@cloudfort/callum-voice-web';
 *
 * const client = new VoiceClient(createVoiceConfig({
 *   server: 'callem.cloudfort.ir',
 *   apiKey: 'vc_live_...',
 *   peerId: 'user_123',
 * }));
 *
 * client.setListener({
 *   onConnected: () => console.log('Connected!'),
 *   onPeerSpeaking: (id) => console.log(`${id} is speaking`),
 *   onLatencyMeasured: (us) => console.log(`measured RTT ${us} µs`),
 * });
 *
 * await client.connect();
 * await client.joinRoom('game_room_1');
 * await client.enableMic();
 * client.setPeerPosition(10, 0, 3, 1); // publish where we sit, for 3D panning
 * ```
 */
export class VoiceClient {
  private readonly config: VoiceConfig;
  private listener: VoiceEventListener | null = null;

  // WebSocket
  private ws: WebSocket | null = null;
  private _state: VoiceClientState = VoiceClientState.Disconnected;
  private currentRoom: string | null = null;
  private micEnabled = false;
  private reconnectAttempts = 0;
  /** True from an unexpected drop until a new socket opens or attempts run out. */
  private reconnecting = false;
  private prevRoom: string | null = null;
  private prevMicEnabled = false;

  // Audio
  private audioContext: AudioContext | null = null;
  private captureNode: AudioWorkletNode | null = null;
  private captureGain: GainNode | null = null;
  private playbackNode: AudioWorkletNode | null = null;
  private micStream: MediaStream | null = null;
  private serverSampleRate = 48000;

  // Worklet blob URLs (cached)
  private captureBlobUrl: string | null = null;
  private playbackBlobUrl: string | null = null;

  // Peers & speaking
  private peers: Map<string, PeerState> = new Map();
  private speakingTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  // ── Protocol v2 state ──────────────────────────────────────────────

  /** True while v2 framing carries this session (negotiated, not degraded to v1). */
  private v2Active = false;
  /** The room's authoritative codec from the relay ack. */
  private roomCodec: CallumCodec = CODEC_OPUS;
  /** What we actually transmit: room codec when WebCodecs honours it, else pcm16. */
  private txCodec: CallumCodec = CODEC_PCM16;
  private v2Token: string | null = null;
  private v2HandshakeSent = false;
  private v2Negotiating = false;
  private degradedReason: string | null = null;
  /** Set when the browser cannot build an Opus decoder for an opus-pinned room. */
  private inboundOpusBroken = false;
  /** Whether this browser does Opus both ways; null until probed by connect(). */
  private canOpus: boolean | null = null;
  private opusLossReported = false;

  // ── Transport-mode policy (the canonical transportMode switch) ───

  /** True once the relay issued a udp_token this session. */
  private udpTokenSeen = false;
  /** True when a udp_token arrived but 'websocket' mode refused its credential. */
  private udpSuppressed = false;
  /** 'host:port' the adopted token points at, overrides applied (inert on web). */
  private udpEndpointValue: string | null = null;
  /** The connect-time policy notes are reported once per client, not per reconnect. */
  private transportPolicyAnnounced = false;

  private opusWriter: OpusWriter | null = null;
  private opusReaders: Map<string, OpusReader> = new Map();
  private seq = 0;
  private sendChain: Promise<void> = Promise.resolve();

  /** Main-thread mirror of the worklet gate (level readout + direct feeds). */
  private gate: NoiseGate;
  private field: SpatialField;
  private workletGateOpen = true;
  private workletGateLevel = 0;
  private peerPositions: Map<string, { x: number; y: number; z: number }> = new Map();
  private ownGain = 1;

  /** Camera and screen share; null until a v2 connection is opened. */
  private video: VideoSession | null = null;

  // Measured numbers backing getStats(); a zero means "not measured yet".
  private rttMicros = 0;
  private lastPingTsNs = 0;
  private audioFramesReceived = 0;
  private latencyTimer: ReturnType<typeof setInterval> | null = null;
  private v2FallbackTimer: ReturnType<typeof setTimeout> | null = null;

  // Audio-track processing actually attached by the device (asked-for ≠ applied)
  private echoApplied = false;
  private noiseApplied = false;
  private agcApplied = false;

  constructor(config: VoiceConfig) {
    this.config = config;
    this.serverSampleRate = config.sampleRate;
    this.gate = new NoiseGate({
      enabled: config.enableNoiseGate,
      threshold: config.noiseGateThreshold,
      hangoverMs: config.noiseGateHangoverMs,
    });
    this.field = new SpatialField({
      minDistance: config.spatialMinDistance,
      maxDistance: config.spatialMaxDistance,
    });
  }

  // ── Public Properties ────────────────────────────────────────────

  /** Current connection state */
  get state(): VoiceClientState {
    return this._state;
  }

  /** Whether connected to server */
  get isConnected(): boolean {
    // Not a `>=` comparison: Reconnecting sorts after Connected, but a client that
    // is reconnecting has no connection.
    return this._state === VoiceClientState.Connected || this._state === VoiceClientState.InRoom;
  }

  /** Whether joined a room */
  get isInRoom(): boolean {
    return this._state === VoiceClientState.InRoom;
  }

  /** Whether microphone is active */
  get isMicEnabled(): boolean {
    return this.micEnabled;
  }

  /** Current room ID (null if not in room) */
  get currentRoomId(): string | null {
    return this.currentRoom;
  }

  /** List of peer IDs in the current room */
  get peerIds(): string[] {
    return Array.from(this.peers.keys());
  }

  /**
   * AudioContext used for playback and mic capture.
   * Available after joinRoom(). Useful for setSinkId() speaker routing.
   */
  get audio(): AudioContext | null {
    return this.audioContext;
  }

  /** Whether protocol v2 framing carries this session. */
  get usingProtocolV2(): boolean {
    return this.v2Active;
  }

  /**
   * The effective data-plane switch ('auto' | 'websocket' | 'udp'). On web
   * this never moves `getTransport()`/`transport` off 'websocket' — a browser
   * cannot open a raw UDP socket — but it changes what the client *does* with
   * a relay-issued `udp_token` and what it reports at connect time; see
   * `VoiceConfig.transportMode`.
   */
  get transportMode(): TransportMode {
    return this.effectiveTransportMode();
  }

  /**
   * The validated 'host:port' a UDP bind *would* use (advertised endpoint with
   * `udpHostOverride`/`udpPortOverride` applied). Informational on web.
   */
  get udpEndpoint(): string | null {
    return this.udpEndpointValue;
  }

  private effectiveTransportMode(): TransportMode {
    return normalizeTransportMode(this.config.transportMode);
  }

  /**
   * Report the transportMode policy once per client, on the existing
   * `transport-degraded` channel: an unknown mode spelling, the 'udp'
   * requirement no browser can honour, validated-but-inert endpoint overrides,
   * and the inert `enableUdp` parity flag. Every note changes observable
   * behaviour or explains why it cannot — no option is silently ignored.
   */
  private announceTransportPolicy(): void {
    if (this.transportPolicyAnnounced) return;
    this.transportPolicyAnnounced = true;

    const raw = this.config.transportMode as unknown;
    const mode = this.effectiveTransportMode();
    const rawText = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
    // undefined = not configured at all (the clean default), never a mistake
    // worth a note; anything else that did not survive normalization is
    // reported, not silently rewritten.
    if (raw !== undefined && rawText !== mode && !TRANSPORT_MODES.includes(rawText as TransportMode)) {
      this.handleDegraded(
        `unknown transportMode ${JSON.stringify(raw) ?? String(raw)}; using "auto"`,
      );
    }

    if (mode === 'udp') {
      // Loud and honest, per the cross-SDK contract: UDP is required here, a
      // browser has no raw UDP socket, so the requirement fails instead of
      // silently degrading. Audio deliberately stays on the WebSocket plane
      // (byte-identical v2 framing) rather than going silent.
      this.handleDegraded(
        'transportMode "udp" requires a raw UDP data plane, which no browser can open; ' +
          'audio stays on the WebSocket plane (WebTransport/HTTP-3 not implemented)',
      );
    }

    const rawHost = typeof this.config.udpHostOverride === 'string' ? this.config.udpHostOverride.trim() : '';
    const rawPort = this.config.udpPortOverride;
    if (rawHost !== '' || (rawPort !== undefined && rawPort !== 0)) {
      const probe = resolveUdpEndpoint('', 0, this.config);
      if (probe.invalidHostOverride || probe.invalidPortOverride) {
        const problems: string[] = [];
        if (probe.invalidHostOverride) {
          problems.push(`udpHostOverride ${JSON.stringify(this.config.udpHostOverride)} is not a plain host`);
        }
        if (probe.invalidPortOverride) {
          problems.push(`udpPortOverride ${JSON.stringify(rawPort)} is not an integer port 1-65535`);
        }
        this.handleDegraded(problems.join('; ') + ' (ignored; reported, never silently dropped)');
      } else {
        this.handleDegraded(
          `udpHostOverride/udpPortOverride are validated but INERT on web: a browser binds no UDP socket to pin ` +
            `(resolved endpoint ${probe.host || '<advertised>'}:${probe.port || '<advertised>'}; audio rides the control WebSocket)`,
        );
      }
    }

    if (this.config.enableUdp === true) {
      this.handleDegraded(
        'enableUdp is a cross-SDK parity flag and inert on web: a browser cannot bind UDP; ' +
          'v2 rides the control WebSocket (use transportMode as the canonical switch)',
      );
    }
  }

  /** Room-negotiated codec as actually running: 'opus' | 'pcm16'. */
  get codec(): CallumCodec {
    return this.txCodec;
  }

  /** Measured ping/pong round trip in microseconds; 0 until the first sample. */
  getLatencyMicros(): number {
    return this.rttMicros;
  }

  /** Frames missing from peer sequence numbers (counted; never concealed — see README). */
  get packetsLost(): number {
    let lost = 0;
    for (const reader of this.opusReaders.values()) lost += reader.lost;
    return lost;
  }

  /**
   * True only when in-band FEC is verifiably present. WebCodecs does not
   * expose the libopus FEC state, so in a browser this is honestly false
   * even when `enableOpusFec` was requested.
   */
  usingInbandFec(): boolean {
    return false;
  }

  /** Microphone RMS level (0-1) from the noise gate. */
  get microphoneLevel(): number {
    return this.workletGateLevel || this.gate.level;
  }

  /** A snapshot of everything this client measured; the native SDKs' VoiceStats shape. */
  getStats(): VoiceStats {
    let framesDropped = 0;
    let framesEncoded = 0;
    let bytesTransmitted = 0;
    if (this.opusWriter) {
      framesDropped = this.opusWriter.dropped;
      framesEncoded = this.opusWriter.encoded;
      bytesTransmitted = this.opusWriter.bytesProduced;
    }
    return {
      state: this._state,
      room: this.currentRoom,
      peers: this.peers.size,
      micEnabled: this.micEnabled,
      // A browser has no raw UDP socket; v2 rides the control WebSocket.
      transport: 'websocket',
      transportMode: this.effectiveTransportMode(),
      udpTokenSeen: this.udpTokenSeen,
      udpSuppressed: this.udpSuppressed,
      udpEndpoint: this.udpEndpointValue,
      codec: this.txCodec,
      protocolV2: this.v2Active,
      latencyMicros: this.rttMicros,
      microphoneLevel: this.microphoneLevel,
      gateOpen: this.workletGateOpen,
      degradedReason: this.degradedReason,
      audioFramesReceived: this.audioFramesReceived,
      packetsLost: this.packetsLost,
      framesEncoded,
      framesDropped,
      bytesTransmitted,
      inbandFec: this.usingInbandFec(),
      echoCancellationApplied: this.echoApplied,
      noiseSuppressionApplied: this.noiseApplied,
      autoGainControlApplied: this.agcApplied,
      video: this.video ? this.video.stats() : null,
    };
  }

  // ── Listener ─────────────────────────────────────────────────────

  /** Set the event listener */
  setListener(listener: VoiceEventListener | null): void {
    this.listener = listener;
  }

  // ── Connection ───────────────────────────────────────────────────

  /** Connect to the voice server */
  async connect(): Promise<void> {
    if (this.isConnected) return;

    this.setState(VoiceClientState.Connecting);
    this.announceTransportPolicy();

    this.opusLossReported = false;
    if (this.config.useProtocolV2 && this.config.useOpus && this.canOpus === null) {
      this.canOpus = await this.probeOpus(this.config.sampleRate);
      if (this._state !== VoiceClientState.Connecting) throw new Error('Connection cancelled');
    }

    const scheme = this.resolveScheme();
    let url =
      `${scheme}://${this.config.server}/ws` +
      `?room=__lobby__` +
      `&peer=${encodeURIComponent(this.config.peerId)}` +
      `&api_key=${encodeURIComponent(this.config.apiKey)}`;
    if (this.config.useProtocolV2) {
      // The relay pins the room codec from the URL so every peer interops.
      url += `&proto=2&codec=${this.desiredCodec()}&frame_ms=${this.config.opusFrameMilliseconds}&spatial=${this.config.enableSpatialAudio ? 1 : 0}`;
    }

    // Before the socket opens, so the session sees every publication the relay announces.
    this.ensureVideo();

    return new Promise<void>((resolve, reject) => {
      try {
        const ws = new WebSocket(url);
        this.ws = ws;
        ws.binaryType = 'arraybuffer';

        ws.onopen = () => {
          if (this.ws !== ws) return;
          this.handleWebSocketConnected();
          resolve();
        };

        ws.onmessage = (event: MessageEvent) => {
          if (this.ws !== ws) return;
          if (typeof event.data === 'string') {
            this.handleControlText(event.data);
          } else if (event.data instanceof ArrayBuffer) {
            this.handleBinaryMessage(new Uint8Array(event.data));
          }
        };

        ws.onclose = (event: CloseEvent) => {
          // A no-op once the socket opened; otherwise connect() must not stay pending.
          reject(new Error('WebSocket connection failed'));
          if (this.ws !== ws) return; // closed by us, or already replaced
          this.handleClose(event.code, event.reason);
          this.handleDisconnect();
        };

        ws.onerror = () => {
          if (this.ws !== ws) return;
          this.raiseError(new Error('WebSocket error'));
          reject(new Error('WebSocket connection failed'));
        };
      } catch (e) {
        this.raiseError(e instanceof Error ? e : new Error(String(e)));
        this.setState(VoiceClientState.Disconnected);
        reject(e instanceof Error ? e : new Error(String(e)));
      }
    });
  }

  /** Disconnect from the server */
  disconnect(): void {
    this.config.autoReconnect = false;
    this.reconnecting = false;
    this.prevRoom = null;
    this.prevMicEnabled = false;
    this.stopVideo(null);
    this.cleanup();
    this.setState(VoiceClientState.Disconnected);
    this.listener?.onDisconnected?.();
  }

  // ── Room Management ──────────────────────────────────────────────

  /** Join a voice room */
  async joinRoom(roomId: string): Promise<void> {
    if (!this.isConnected) {
      this.raiseError(new Error('Not connected'));
      return;
    }

    // A room switch keeps the camera and screen capture running.
    if (this.currentRoom !== null) {
      await this.exitRoom(true);
    }

    const socket = this.ws;

    // Create AudioContext
    try {
      this.audioContext = new AudioContext({ sampleRate: this.config.sampleRate });
    } catch {
      this.audioContext = new AudioContext();
    }
    this.serverSampleRate = this.audioContext.sampleRate;
    this.field.minDistance = this.config.spatialMinDistance;
    this.field.maxDistance = this.config.spatialMaxDistance;

    // Setup playback worklet
    await this.setupPlaybackChain();

    // The connection can drop while the worklet loads; carrying on would report a
    // room we never entered.
    if (this.ws !== socket || !this.isConnected) {
      throw new Error('Connection lost while joining the room');
    }

    // Tell server we joined
    this.sendText(
      JSON.stringify({
        type: 'join',
        room: roomId,
        peer: this.config.peerId,
        sampleRate: this.serverSampleRate,
        ...(this.config.useProtocolV2
          ? {
              proto: 2,
              codec: this.desiredCodec(),
              frame_ms: this.config.opusFrameMilliseconds,
              spatial: this.config.enableSpatialAudio,
            }
          : {}),
      }),
    );

    this.currentRoom = roomId;
    this.prevRoom = null;
    this.setState(VoiceClientState.InRoom);

    if (this.config.useProtocolV2) {
      // Declares v2 intent after the socket opens; the hello_ack answers with
      // the room's authoritative codec. armV2Fallback ends the negotiation if
      // the relay predates v2, dropping the session to legacy framing.
      this.v2Negotiating = true;
      this.v2HandshakeSent = false;
      this.sendText(this.helloJson());
      this.armV2Fallback();
      // After the join, so the relay files our publications under the new room.
      this.video?.roomChanged();
      this.startLatencyProbe();
      // WebCodecs support is async; probe once so the first talkspurt is not
      // delayed while the writer is configured.
      void this.applyCodec();
    }

    // Start speaking detection
    this.startSpeakingDetection();

    this.listener?.onRoomJoined?.(roomId);
  }

  /** Leave the current room. Stops the camera and screen share too. */
  async leaveRoom(): Promise<void> {
    await this.exitRoom(false);
  }

  private async exitRoom(keepCapture: boolean): Promise<void> {
    this.prevRoom = null;
    if (this.currentRoom === null) return;

    if (this.video) {
      if (!keepCapture) {
        this.video.unpublish('camera');
        this.video.unpublish('screen');
      }
      this.video.forgetRemote();
    }

    if (this.v2Active && this.ws?.readyState === WebSocket.OPEN) {
      // v2 goodbye, byte-identical to the native SDKs.
      try {
        this.sendBinary(encodeFrame(TYPE_BYE, this.currentRoom, this.config.peerId, new Uint8Array(0)));
      } catch {
        // ignore
      }
    }

    // Without this the relay keeps us in the room: we hold a seat in it and go on
    // receiving everything that is said there.
    this.sendText(JSON.stringify({ type: 'leave' }));

    this.stopMic();
    this.stopSpeakingDetection();
    this.stopLatencyProbe();
    this.clearV2Fallback();
    this.v2Negotiating = false;
    this.v2Active = false;
    this.v2HandshakeSent = false;

    // Notify peers leaving
    const peerIds = Array.from(this.peers.keys());
    this.peers.clear();
    this.closeReaders();
    this.inboundOpusBroken = false;
    this.peerPositions.clear();
    for (const peerId of peerIds) {
      this.listener?.onPeerLeft?.(peerId);
    }

    // Cleanup playback worklet
    if (this.playbackNode) {
      try {
        this.playbackNode.port.postMessage({ type: 'clear' });
        this.playbackNode.disconnect();
      } catch {
        // ignore
      }
      this.playbackNode = null;
    }

    // Close audio context
    if (this.audioContext) {
      try {
        await this.audioContext.close();
      } catch {
        // ignore
      }
      this.audioContext = null;
    }

    const room = this.currentRoom;
    this.currentRoom = null;
    this.setState(VoiceClientState.Connected);
    this.listener?.onRoomLeft?.(room);
  }

  // ── Microphone Control ───────────────────────────────────────────

  /** Enable microphone (must be in a room) */
  async enableMic(): Promise<void> {
    if (this.micEnabled) return;
    if (this._state !== VoiceClientState.InRoom) {
      this.raiseError(new Error('Must be in a room to enable mic'));
      return;
    }

    try {
      if (this.audioContext!.state === 'suspended') {
        await this.audioContext!.resume();
      }

      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: this.config.echoCancellation,
          noiseSuppression: this.config.noiseSuppression,
          autoGainControl: this.config.autoGainControl,
          sampleRate: this.config.sampleRate,
          channelCount: 1,
        },
      });

      // Report what the device really attached, not what we asked for.
      const settings = stream.getAudioTracks()[0]?.getSettings() ?? {};
      this.echoApplied = settings.echoCancellation === true;
      this.noiseApplied = settings.noiseSuppression === true;
      this.agcApplied = settings.autoGainControl === true;

      this.micStream = stream;
      const source = this.audioContext!.createMediaStreamSource(stream);

      // Load capture worklet (create blob URL once, reuse)
      if (!this.captureBlobUrl) {
        this.captureBlobUrl = createWorkletBlobUrl(CAPTURE_PROCESSOR_SOURCE);
      }
      await this.audioContext!.audioWorklet.addModule(this.captureBlobUrl);

      this.captureNode = new AudioWorkletNode(this.audioContext!, 'callum-capture-processor');
      this.captureNode.port.onmessage = (e: MessageEvent) => {
        this.handleCaptureMessage(e.data);
      };
      // v2 assembles frames and runs the noise gate on the render thread.
      this.captureNode.port.postMessage({
        type: 'config',
        frameSamples: this.v2Active ? this.samplesPerFrame() : 0,
        gate: {
          enabled: this.config.enableNoiseGate,
          threshold: this.config.noiseGateThreshold,
          hangoverMs: this.config.noiseGateHangoverMs,
        },
      });

      source.connect(this.captureNode);
      // Silent gain to keep audio graph alive
      this.captureGain = this.audioContext!.createGain();
      this.captureGain.gain.value = 0;
      this.captureNode.connect(this.captureGain);
      this.captureGain.connect(this.audioContext!.destination);

      this.micEnabled = true;
      this.listener?.onMicEnabled?.();
    } catch (err) {
      this.raiseError(err instanceof Error ? err : new Error(String(err)));
      throw err;
    }
  }

  /** Disable microphone */
  disableMic(): void {
    if (!this.micEnabled) return;
    this.stopMic();
    this.listener?.onMicDisabled?.();
  }

  /** Toggle microphone, returns new state */
  async toggleMic(): Promise<boolean> {
    if (this.micEnabled) {
      this.disableMic();
      return false;
    }
    await this.enableMic();
    return true;
  }

  /**
   * Feed a capture frame from outside the worklet chain (tests, custom
   * capture paths). The frame is gated and transmitted under v2 framing, or
   * sent as legacy PCM when v2 is not running.
   */
  pushCaptureFrame(samples: Float32Array): void {
    if (this.v2Active) {
      if (!this.gate.shouldTransmit(samples)) return;
      void this.emitV2Frame(samples);
    } else {
      if (this.ws?.readyState === WebSocket.OPEN) this.sendBinary(this.floatToPcm16(samples));
    }
  }

  // ── Video ────────────────────────────────────────────────────────

  /** Whether this browser can encode and decode video (WebCodecs). */
  isVideoSupported(): boolean {
    return isVideoSupported();
  }

  /**
   * Capture the camera and publish it to the room as simulcast VP8. Resolves once
   * the relay accepted it, with the local stream for a self-view. Call it from a
   * user gesture.
   */
  async enableCamera(options: VideoCaptureOptions = {}): Promise<MediaStream> {
    const video = this.requireVideo();
    const existing = video.localStream('camera');
    if (existing) return existing;
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: options.constraints ?? { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } },
    });
    return this.publishVideo(video, 'camera', stream, options);
  }

  /** Stop the camera; false when it was not published. */
  disableCamera(): boolean {
    return this.video ? this.video.unpublish('camera') : false;
  }

  /**
   * Share a screen, window or tab, without its audio. Rejects when the room's
   * screen-share limit is in use. Call it from a user gesture.
   */
  async startScreenShare(options: VideoCaptureOptions = {}): Promise<MediaStream> {
    const video = this.requireVideo();
    const existing = video.localStream('screen');
    if (existing) return existing;
    const stream = await navigator.mediaDevices.getDisplayMedia({
      audio: false,
      video: options.constraints ?? { frameRate: { ideal: 15 } },
    });
    stream.getVideoTracks()[0].contentHint = 'detail';
    return this.publishVideo(video, 'screen', stream, options);
  }

  /** Stop the screen share; false when none was running. */
  stopScreenShare(): boolean {
    return this.video ? this.video.unpublish('screen') : false;
  }

  /**
   * Receive a peer's camera or screen. May be called before the peer publishes.
   * Subscriptions end with the room or the connection: subscribe from
   * `onVideoPublished`, which fires again after a reconnect.
   */
  subscribeVideo(peerId: string, source: VideoSource = 'camera', options?: VideoSubscribeOptions): void {
    this.requireVideo().subscribe(peerId, source, options);
  }

  unsubscribeVideo(peerId: string, source: VideoSource = 'camera'): void {
    this.video?.unsubscribe(peerId, source);
  }

  /** Paint a subscribed video into a canvas, or into a new canvas appended to a container. */
  attachVideo(peerId: string, source: VideoSource, element: HTMLElement): HTMLCanvasElement {
    return this.requireVideo().attach(peerId, source, element);
  }

  detachVideo(peerId: string, source: VideoSource = 'camera'): void {
    this.video?.detach(peerId, source);
  }

  getLocalVideoStream(source: VideoSource = 'camera'): MediaStream | null {
    return this.video ? this.video.localStream(source) : null;
  }

  /** What the other peers in the room publish right now. */
  getVideoPublications(): VideoPublication[] {
    return this.video ? this.video.publications() : [];
  }

  private ensureVideo(): VideoSession | null {
    if (this.video || !this.config.useProtocolV2) return this.video;
    const callbacks: { [K in keyof VideoEventMap]: (...args: VideoEventMap[K]) => void } = {
      'videoPublished': (p) => this.listener?.onVideoPublished?.(p),
      'videoUnpublished': (p) => this.listener?.onVideoUnpublished?.(p),
      'videoLayerChanged': (p) => this.listener?.onVideoLayerChanged?.(p),
      'local-video-published': (s) => this.listener?.onLocalVideoPublished?.(s),
      'local-video-unpublished': (s) => this.listener?.onLocalVideoUnpublished?.(s),
      'camera-ended': () => this.listener?.onCameraEnded?.(),
      'screenShareEnded': () => this.listener?.onScreenShareEnded?.(),
      'video-error': (e) => this.listener?.onVideoError?.(e),
    };
    this.video = new VideoSession({
      peerId: this.config.peerId, room: () => this.currentRoom,
      sendText: (t) => this.sendText(t), sendBinary: (b) => this.sendBinary(b),
      bufferedAmount: () => this.ws?.bufferedAmount || 0,
      emit: (event, ...args) => callbacks[event](...args), options: this.config.video,
    });
    return this.video;
  }

  private requireVideo(): VideoSession {
    if (!this.isInRoom) throw new Error('Must be in a room to use video');
    const video = this.ensureVideo();
    if (!video) throw new Error('Video needs protocol v2');
    if (!isVideoSupported()) throw new Error('This browser has no WebCodecs VideoEncoder/VideoDecoder');
    return video;
  }

  private async publishVideo(
    video: VideoSession,
    source: VideoSource,
    stream: MediaStream,
    options: VideoCaptureOptions,
  ): Promise<MediaStream> {
    try {
      if (video !== this.video || !this.isInRoom) throw new Error('Video session ended during capture');
      const published = await video.publish(source, stream, options);
      // A concurrent call published first; this capture is surplus.
      if (published !== stream) stream.getTracks().forEach((t) => t.stop());
      return published;
    } catch (err) {
      stream.getTracks().forEach((t) => t.stop());
      throw err;
    }
  }

  /** Release capture and remote video; a reason is reported when something was live. */
  private stopVideo(reason: string | null): void {
    const video = this.video;
    if (!video) return;
    this.video = null;
    const live = video.publishers.size > 0;
    video.close();
    if (reason && live) {
      this.listener?.onVideoError?.({ request: 'transport', peer: '', source: '', error: reason });
    }
  }

  // ── Spatial ──────────────────────────────────────────────────────

  /**
   * Set *this* peer's world position, publish it to the room in v2 spatial
   * frames, so remote peers can place our voice in their field. The web name
   * of the native `publishPosition(x, y, z, gain)`.
   */
  setPeerPosition(x: number, y: number, z: number, gain: number = 1): void {
    this.field.set(x, y, z);
    this.ownGain = gain;
    if (!this.v2Active || !this.currentRoom) return;
    this.sendBinary(encodeSpatial(this.currentRoom, this.config.peerId, x, y, z, gain));
  }

  /** Alias matching the native SDKs' `publishPosition`. */
  publishPosition(x: number, y: number, z: number, gain: number = 1): void {
    this.setPeerPosition(x, y, z, gain);
  }

  /** Which way the listener faces, in radians; pans the spatial field with them. */
  setListenerYaw(radians: number): void {
    this.field.setYaw(radians);
    for (const peerId of this.peerPositions.keys()) this.applyPeerGains(peerId);
  }

  // ── Speaking Detection ───────────────────────────────────────────

  /** Check if a specific peer is speaking */
  isPeerSpeaking(peerId: string): boolean {
    return this.peers.get(peerId)?.isSpeaking ?? false;
  }

  /** Get peer speaking state with RMS level */
  getPeerSpeakingInfo(peerId: string): { speaking: boolean; rms: number } {
    const peer = this.peers.get(peerId);
    if (!peer) return { speaking: false, rms: 0 };
    return { speaking: peer.isSpeaking, rms: peer.rmsLevel };
  }

  // ── Cleanup ──────────────────────────────────────────────────────

  /** Dispose and release all resources */
  dispose(): void {
    this.config.autoReconnect = false;
    this.stopVideo(null);
    this.cleanup();

    // Revoke blob URLs
    if (this.captureBlobUrl) {
      URL.revokeObjectURL(this.captureBlobUrl);
      this.captureBlobUrl = null;
    }
    if (this.playbackBlobUrl) {
      URL.revokeObjectURL(this.playbackBlobUrl);
      this.playbackBlobUrl = null;
    }
  }

  // ── Private: WebSocket Event Handlers ────────────────────────────

  private handleWebSocketConnected(): void {
    this.reconnecting = false;
    this.reconnectAttempts = 0;
    this.setState(VoiceClientState.Connected);
    this.listener?.onConnected?.();

    // Re-join room if we were in one before disconnect
    if (this.prevRoom !== null) {
      // prevRoom stays set until joinRoom() got there, so a second drop in the
      // middle of the re-join still knows where to return to.
      const room = this.prevRoom;

      this.joinRoom(room)
        .then(async () => {
          if (this.prevMicEnabled && this.currentRoom === room) {
            this.prevMicEnabled = false;
            await this.enableMic();
          }
        })
        .catch((e) => {
          this.raiseError(e instanceof Error ? e : new Error(String(e)));
        });
    }
  }

  // ── Private: v2 control channel ──────────────────────────────────

  private desiredCodec(): CallumCodec {
    return this.config.useOpus && this.canOpus !== false ? CODEC_OPUS : CODEC_PCM16;
  }

  /**
   * Find out before dialing: the relay pins the room to what the first peer offers,
   * and everyone in it must be able to decode that.
   */
  private async probeOpus(sampleRate: number): Promise<boolean> {
    const [encode, decode] = await Promise.all([
      opusEncodeSupported(sampleRate, 1, this.config.opusBitrate),
      opusDecodeSupported(sampleRate, 1),
    ]);
    return encode && decode;
  }

  /**
   * Opus does not work here after all. Offer pcm16, so the relay moves the room to
   * it; with an older relay the room stays on Opus and we send pcm16 regardless.
   */
  private loseOpus(): void {
    if (this.canOpus !== false) {
      this.canOpus = false;
      if (this.currentRoom !== null) this.sendText(this.helloJson());
    }
    if (this.opusLossReported) return;
    this.opusLossReported = true;
    this.handleDegraded('opus unavailable in this browser, using pcm16');
  }

  private helloJson(): string {
    return JSON.stringify({
      type: 'hello',
      proto: 2,
      codec: this.desiredCodec(),
      frame_ms: this.config.opusFrameMilliseconds,
      spatial: this.config.enableSpatialAudio,
      bitrate_bps: this.config.opusBitrate,
      client_ts_ns: nowNs(),
    });
  }

  /** Handles text control messages; v2 ones return true so v1 code ignores them. */
  private handleControlText(json: string): boolean {
    // hello_ack and join_ack carry the video list too, and fall through.
    if (this.video?.onControlText(json)) return true;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(json);
    } catch {
      return false;
    }
    if (!msg || typeof msg !== 'object') return false;

    switch (msg.type) {
      case 'udp_token': {
        // A browser cannot bind a UDP socket, but this message still carries
        // the room's pinned codec and the relay's UDP session token. The
        // transportMode switch decides what happens to that token:
        //  - 'websocket' refuses it outright (no UDP credential is adopted;
        //    v2 framing on the WebSocket stays byte-identical),
        //  - 'auto'/'udp' adopt it for the v2 handshake and record the
        //    validated endpoint (overrides applied) for diagnostics — audio
        //    still rides the control WebSocket either way on web.
        // The room codec is consumed in every mode; it is plane-independent.
        if (typeof msg.token === 'string') {
          this.udpTokenSeen = true;
          if (this.effectiveTransportMode() === 'websocket') {
            this.udpSuppressed = true;
          } else {
            this.v2Token = msg.token;
            const endpoint = resolveUdpEndpoint(
              typeof msg.host === 'string' ? msg.host : '',
              typeof msg.port === 'number' ? msg.port : 0,
              this.config,
            );
            this.udpEndpointValue = endpoint.host + ':' + endpoint.port;
          }
        }
        this.applyRoomCodec(typeof msg.room_codec === 'string' ? msg.room_codec : undefined);
        return true;
      }
      case 'hello_ack':
      case 'join_ack': {
        this.clearV2Fallback();
        this.applyRoomCodec(typeof msg.codec === 'string' ? msg.codec : undefined);
        if (Array.isArray(msg.peers)) {
          for (const peerId of msg.peers) {
            if (typeof peerId === 'string' && peerId !== this.config.peerId) {
              this.ensurePeer(peerId);
            }
          }
        }
        return true;
      }
      // Sent for everyone else in the room, so a peer that never speaks or shows
      // video is listed too, and one whose connection dropped does not linger.
      case 'peer_joined':
      case 'peer_left': {
        const peerId = msg.peer;
        if (typeof peerId !== 'string' || peerId === '' || peerId === this.config.peerId) return true;
        // One about the room we just left can still be on its way.
        if (this.currentRoom === null || msg.room !== this.currentRoom) return true;
        if (msg.type === 'peer_joined') this.ensurePeer(peerId);
        else this.dropPeer(peerId);
        return true;
      }
      case 'pong': {
        // RTT = now − our own stamp; the relay echoes ts_ns back unchanged.
        const sentNs =
          typeof msg.ts_ns === 'number' && msg.ts_ns > 0 ? msg.ts_ns : this.lastPingTsNs;
        if (sentNs) {
          this.applyRtt(Math.max(0, Math.round((nowNs() - sentNs) / 1000)));
        }
        return true;
      }
      case 'error': {
        if (msg.request === 'join') {
          this.handleJoinRefused(
            typeof msg.room === 'string' ? msg.room : null,
            typeof msg.error === 'string' ? msg.error : 'refused',
          );
          return true;
        }
        this.handleDegraded(typeof msg.error === 'string' ? msg.error : 'server rejected v2');
        return true;
      }
      default:
        return false;
    }
  }

  /** The relay did not let us in (room full, room limit): undo the local join. */
  private handleJoinRefused(room: string | null, reason: string): void {
    if (this.currentRoom === null || (room !== null && room !== this.currentRoom)) return;
    const wanted = this.currentRoom;
    this.prevMicEnabled = false;
    void this.leaveRoom().then(() => {
      this.raiseError(new Error(`Could not join room "${wanted}": ${reason}`));
    });
  }

  /**
   * The ack's codec is authoritative for the room: every peer must transmit a
   * payload the others can decode. If this browser cannot honour Opus we keep
   * v2 framing and fall back to pcm16 with a `degraded` event — never silent.
   */
  private applyRoomCodec(codec?: string): void {
    if (!this.config.useProtocolV2) return;
    const next: CallumCodec = codec === CODEC_OPUS ? CODEC_OPUS : CODEC_PCM16;
    this.roomCodec = next;
    const wasActive = this.v2Active;
    this.v2Active = true;
    this.v2Negotiating = false;
    if (!wasActive) this.syncCaptureConfig();
    void this.applyCodec();
    this.maybeSendHandshake();
  }

  /**
   * When v2 activates mid-session (e.g. the mic was enabled before the ack
   * arrived) the capture worklet must switch from raw chunks to the negotiated
   * frame size with the noise gate engaged.
   */
  private syncCaptureConfig(): void {
    if (!this.captureNode) return;
    this.captureNode.port.postMessage({
      type: 'config',
      frameSamples: this.v2Active ? this.samplesPerFrame() : 0,
      gate: {
        enabled: this.config.enableNoiseGate,
        threshold: this.config.noiseGateThreshold,
        hangoverMs: this.config.noiseGateHangoverMs,
      },
    });
  }

  private async applyCodec(): Promise<void> {
    const wantOpus = this.config.useOpus && this.roomCodec === CODEC_OPUS;
    if (!wantOpus) {
      // The room is on pcm16 because of us: say so, once.
      if (this.config.useOpus && this.canOpus === false && !this.opusLossReported) {
        await Promise.resolve(); // reported after the ack is handled, never inside it
        this.loseOpus();
        return;
      }
      if (this.opusWriter) {
        this.opusWriter.close();
        this.opusWriter = null;
      }
      this.txCodec = CODEC_PCM16;
      this.listener?.onCodecChanged?.(CODEC_PCM16);
      return;
    }
    if (this.opusWriter) return;
    if (this.canOpus === false) {
      await Promise.resolve();
      this.loseOpus();
      return;
    }

    // Probed again: the audio context may run at another rate than connect() assumed.
    const supported = await this.probeOpus(this.serverSampleRate);
    // Acks arrive in pairs, and the relay can move the room to pcm16 meanwhile.
    if (this.opusWriter || this.currentRoom === null || this.roomCodec !== CODEC_OPUS) return;
    if (!supported) {
      // Honest degradation: keep v2 framing, lose the compression.
      this.loseOpus();
      return;
    }
    try {
      this.opusWriter = new OpusWriter({
        sampleRate: this.serverSampleRate,
        frameMilliseconds: this.config.opusFrameMilliseconds,
        bitrate: this.config.opusBitrate,
        complexity: this.config.opusComplexity,
      });
    } catch {
      this.loseOpus();
      return;
    }
    this.txCodec = CODEC_OPUS;
    this.listener?.onCodecChanged?.(CODEC_OPUS);
  }

  /**
   * The binary v2 handshake the native SDKs send on their data plane, with
   * the token issued on the control channel. The relay relays v2 frames
   * verbatim between peers, so this is the browser's declaration in
   * byte-identical framing.
   */
  private maybeSendHandshake(): void {
    if (this.v2HandshakeSent || !this.v2Active || !this.currentRoom) return;
    this.v2HandshakeSent = true;
    this.sendBinary(
      encodeHandshake({
        token: this.v2Token ?? '',
        room: this.currentRoom,
        peer: this.config.peerId,
        proto: 2,
        codec: this.txCodec,
        frame_ms: this.config.opusFrameMilliseconds,
        spatial: this.config.enableSpatialAudio,
        bitrate_bps: this.config.opusBitrate,
        client_ts_ns: nowNs(),
      }),
    );
  }

  /** Losing v2 must never drop the call. */
  private handleDegraded(reason: string): void {
    this.degradedReason = reason || 'v2 unavailable';
    if (/^opus unavailable/.test(this.degradedReason)) {
      // Keep v2 framing, lose the compression: PCM-in-v2, never silent.
      if (this.opusWriter) {
        this.opusWriter.close();
        this.opusWriter = null;
      }
      this.txCodec = CODEC_PCM16;
      this.listener?.onCodecChanged?.(CODEC_PCM16);
    } else if (/relay did not answer/.test(this.degradedReason)) {
      // The server predates v2: end the negotiation, run legacy framing.
      this.v2Active = false;
      this.v2Negotiating = false;
      this.txCodec = CODEC_PCM16;
      this.stopVideo(this.degradedReason); // video only exists inside v2 framing
    }
    this.listener?.onTransportDegraded?.(this.degradedReason);
  }

  /** A relay that predates v2 answers nothing; say so once, out of band. */
  private armV2Fallback(): void {
    this.clearV2Fallback();
    this.v2FallbackTimer = setTimeout(() => {
      this.v2FallbackTimer = null;
      if (this.v2Active || !this.v2Negotiating) return;
      this.handleDegraded('relay did not answer protocol v2, using legacy framing');
    }, this.config.v2HandshakeTimeoutMs);
  }

  private clearV2Fallback(): void {
    if (this.v2FallbackTimer !== null) {
      clearTimeout(this.v2FallbackTimer);
      this.v2FallbackTimer = null;
    }
  }

  // ── Private: RTT ─────────────────────────────────────────────────

  /**
   * Ping on a fixed interval while in a room: the round trip it measures is
   * what getLatencyMicros() reports. On the WebSocket carrier the probe is a
   * v2 control message (the relay answers binary ping frames only on its UDP
   * data plane, which a browser cannot open); inbound binary pongs are
   * honoured too, so the measurement code is shared.
   */
  private startLatencyProbe(): void {
    this.stopLatencyProbe();
    this.latencyTimer = setInterval(() => {
      if (!this.v2Active || this._state !== VoiceClientState.InRoom) return;
      this.measureLatency();
    }, this.config.latencyProbeIntervalMs);
  }

  private stopLatencyProbe(): void {
    if (this.latencyTimer !== null) {
      clearInterval(this.latencyTimer);
      this.latencyTimer = null;
    }
  }

  private measureLatency(): void {
    this.lastPingTsNs = nowNs();
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(
        JSON.stringify({ type: 'ping', ts_ns: this.lastPingTsNs, client_ts_ns: this.lastPingTsNs }),
      );
    }
  }

  private applyRtt(micros: number): void {
    this.rttMicros = micros;
    this.listener?.onLatencyMeasured?.(micros);
    this.reportStats();
  }

  /** Tell the relay what we measured so the dashboard shows client-side numbers. */
  private reportStats(): void {
    let received = 0;
    for (const reader of this.opusReaders.values()) received += reader.received;
    this.sendText(
      JSON.stringify({
        type: 'stats',
        rtt_us: this.rttMicros,
        transport: 'websocket',
        codec: this.txCodec,
        packets_received: received,
        packets_lost: this.packetsLost,
        frames_dropped: this.opusWriter ? this.opusWriter.dropped : 0,
        gate_open: this.workletGateOpen,
      }),
    );
  }

  // ── Private: Binary Packet Parsing ───────────────────────────────
  // v2: [0xCF][0x02][type][1B RoomLen][Room][1B PeerLen][Peer][payload]
  // v1: [1B RoomLen][RoomID][1B PeerLen][PeerID][PCM Audio Data]

  private handleBinaryMessage(data: Uint8Array): void {
    if (this.video?.tryHandleBinary(data)) return;
    const pkt = tryDecode(data);
    if (pkt) {
      this.handleV2Packet(pkt);
      return;
    }
    // Legacy v1 frames only when v2 is not carrying the session.
    if (!this.v2Active) this.handleLegacyBinary(data);
  }

  private handleV2Packet(pkt: V2Packet): void {
    if (pkt.peer === this.config.peerId) return; // ignore own echo
    switch (pkt.type) {
      case TYPE_AUDIO: {
        const audio = readAudioSeq(pkt.payload);
        if (!audio) return;
        this.handleV2AudioFrame(pkt.peer, audio.seq, audio.frame);
        return;
      }
      case TYPE_SPATIAL:
        this.handleV2Spatial(pkt.peer, pkt.payload);
        return;
      case TYPE_PONG: {
        // Byte-identical to the native UDP pong: [int64 clientTsNs][int64 serverTsNs]
        const rtt = readRtt(pkt.payload);
        if (rtt) {
          this.applyRtt(Math.max(0, Math.round((nowNs() - Number(rtt.clientTsNs)) / 1000)));
        }
        return;
      }
      case TYPE_PING: {
        // Answer a relay/server ping in the same framing the native SDKs use:
        // echo the client stamp, stamp the server field with our clock.
        const rtt = readRtt(pkt.payload);
        if (rtt && this.currentRoom) {
          this.sendBinary(
            encodeFrame(
              TYPE_PONG,
              this.currentRoom,
              this.config.peerId,
              encodeRTT(rtt.clientTsNs, BigInt(nowNs())),
            ),
          );
        }
        return;
      }
      case TYPE_ACK:
        try {
          const ack = JSON.parse(utf8Decode(pkt.payload)) as { codec?: string };
          if (ack && ack.codec) this.applyRoomCodec(ack.codec);
        } catch {
          // malformed ack: ignore, the text path still governs
        }
        return;
      case TYPE_ERROR:
        this.handleDegraded(utf8Decode(pkt.payload) || 'relay error');
        return;
      case TYPE_BYE:
        // A peer left: drop its decoder and position, announce the exit.
        this.dropPeer(pkt.peer);
        return;
      default:
        // handshake from a peer: consumed, nothing to do client-side
        return;
    }
  }

  private handleV2AudioFrame(peerId: string, seq: number, frame: Uint8Array): void {
    if (frame.byteLength === 0) return;
    this.ensurePeer(peerId);

    // The room ack is authoritative: opus-pinned rooms decode every peer
    // stream through a per-peer sequence-tracking reader. Gaps are counted as
    // lost — WebCodecs exposes no PLC/FEC — and a decoder that cannot be
    // built degrades the session once, loudly, to PCM-in-v2 handling.
    // A peer without Opus on an older relay sends pcm16 into the room anyway; its
    // frames are longer than any Opus packet can be.
    const opusSized = frame.byteLength <= MAX_OPUS_PACKET;
    if (this.roomCodec === CODEC_OPUS && opusSized && !this.inboundOpusBroken) {
      let reader = this.opusReaders.get(peerId);
      if (!reader) {
        try {
          reader = new OpusReader({ sampleRate: this.serverSampleRate }, (pcm) =>
            this.handlePeerAudio(peerId, pcm),
          );
          this.opusReaders.set(peerId, reader);
        } catch {
          this.inboundOpusBroken = true;
          this.loseOpus();
        }
      }
      if (reader) {
        reader.push(seq, frame);
        return;
      }
    }

    // An Opus packet sent just before the room moved to pcm16 would play as a click.
    if (frame.byteLength < MIN_PCM_PACKET) return;
    // PCM: int16 little-endian mono, exactly what the Go relay forwards.
    this.handlePeerAudio(peerId, this.pcm16ToFloat(frame));
  }

  private handleV2Spatial(peerId: string, payload: Uint8Array): void {
    if (payload.byteLength === 0 || payload.byteLength > 4096) return;
    let pos: { x?: number; y?: number; z?: number };
    try {
      pos = JSON.parse(utf8Decode(payload));
    } catch {
      return;
    }
    if (!pos) return;
    this.handlePeerPosition(peerId, Number(pos.x) || 0, Number(pos.y) || 0, Number(pos.z) || 0);
  }

  /** Legacy v1: [1B RoomLen][RoomID][1B PeerLen][PeerID][PCM Audio Data] */
  private handleLegacyBinary(data: Uint8Array): void {
    if (data.length < 4) return;

    const roomLen = data[0];
    if (data.length < 2 + roomLen) return;

    const peerLen = data[1 + roomLen];
    if (data.length < 2 + roomLen + peerLen) return;

    const peerIdBytes = data.slice(2 + roomLen, 2 + roomLen + peerLen);
    const peerId = new TextDecoder().decode(peerIdBytes);

    if (peerId === this.config.peerId) return; // ignore own echo

    const audioOffset = 2 + roomLen + peerLen;
    const audioLen = data.length - audioOffset;
    if (audioLen === 0) return;

    // Convert PCM bytes → Float32
    const samples = this.pcm16ToFloat(data.slice(audioOffset));
    this.handlePeerAudio(peerId, samples);
  }

  private handlePeerAudio(peerId: string, samples: Float32Array): void {
    let peer = this.peers.get(peerId);
    if (!peer) {
      peer = createPeerState(peerId);
      this.peers.set(peerId, peer);
      this.listener?.onPeerJoined?.(peerId);
    }
    this.audioFramesReceived++;

    // Resample if needed
    let resampled = samples;
    if (this.serverSampleRate !== this.audioContext?.sampleRate) {
      resampled = this.resample(
        samples,
        this.serverSampleRate,
        this.audioContext!.sampleRate,
      );
    }

    // Store for speaking detection
    peer.lastSamples = resampled;

    // Forward to playback worklet
    if (this.playbackNode) {
      this.playbackNode.port.postMessage({ type: 'audio', peerId, samples: resampled });
    }
  }

  private ensurePeer(peerId: string): PeerState {
    let peer = this.peers.get(peerId);
    if (!peer) {
      peer = createPeerState(peerId);
      this.peers.set(peerId, peer);
      this.listener?.onPeerJoined?.(peerId);
    }
    return peer;
  }

  /** A remote peer moved: recompute where it sits in the stereo image. */
  private handlePeerPosition(peerId: string, x: number, y: number, z: number): void {
    this.peerPositions.set(peerId, { x, y, z });
    this.applyPeerGains(peerId);
    this.listener?.onPeerMoved?.(peerId, x, y, z);
  }

  /** Push per-peer L/R gains to the worklet (which slews between them). */
  private applyPeerGains(peerId: string): void {
    if (!this.config.enableSpatialAudio || !this.playbackNode) return;
    const pos = this.peerPositions.get(peerId);
    if (!pos) return;
    const gains = this.field.gainsFor(pos.x, pos.y, pos.z, this.ownGain);
    this.playbackNode.port.postMessage({ type: 'gain', peerId, left: gains.left, right: gains.right });
  }

  // ── Private: Capture Path ────────────────────────────────────────

  private samplesPerFrame(): number {
    return Math.max(
      1,
      Math.round((this.serverSampleRate * this.config.opusFrameMilliseconds) / 1000),
    );
  }

  private handleCaptureMessage(data: {
    type?: string;
    samples?: Float32Array;
    rms?: number;
    open?: boolean;
  }): void {
    if (!this.micEnabled || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    const samples = data.samples;
    if (!samples || samples.length === 0) return;

    if (data.type === 'frame') {
      // Gate runs on the render thread; we mirror its numbers for stats/UI.
      this.workletGateLevel = data.rms ?? 0;
      this.workletGateOpen = data.open !== false;
      if (!this.v2Active) {
        // Legacy room: v1 has no framing to carry a gate decision.
        this.sendBinary(this.floatToPcm16(samples));
        return;
      }
      if (data.open === false) return; // silence costs nothing
      void this.emitV2Frame(samples);
    } else if (samples.length > 0) {
      // Raw worklet chunks (pre-negotiation or v1): keep the v1 path exact.
      if (!this.v2Active) this.sendBinary(this.floatToPcm16(samples));
    }
  }

  /** Encode (or PCM-ify) one gated frame and hand it to the send chain. */
  private emitV2Frame(frame: Float32Array): Promise<void> {
    // One write at a time: the socket must not interleave frames of the same
    // capture, and the encoder resolves asynchronously.
    this.sendChain = this.sendChain
      .then(async () => {
        if (!this.v2Active || !this.currentRoom) return;
        const seq = ++this.seq;
        let packet: Uint8Array;
        const writer = this.opusWriter;
        if (writer) {
          let encoded: Uint8Array | null;
          try {
            encoded = await writer.write(frame);
          } catch {
            if (this.opusWriter === writer) this.loseOpus();
            return;
          }
          if (!encoded || !this.currentRoom) return; // dropped by the realtime guard
          packet = encoded;
        } else if (this.config.useOpus && this.canOpus !== false && this.roomCodec === CODEC_OPUS) {
          return; // the encoder is still opening; the others expect Opus
        } else {
          packet = new Uint8Array(frame.length * 2);
          const view = new DataView(packet.buffer);
          for (let i = 0; i < frame.length; i++) {
            const s = Math.max(-1, Math.min(1, frame[i]));
            view.setInt16(i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
          }
          this.gate.level = NoiseGate.rms(frame);
          if (!this.workletGateLevel) this.workletGateLevel = this.gate.level;
        }
        this.sendBinary(encodeAudio(this.currentRoom, this.config.peerId, seq, packet));
      })
      .catch((err: Error) => this.handleDegraded(`send failed: ${err.message}`));
    return this.sendChain;
  }

  // ── Private: Audio Chain Setup ───────────────────────────────────

  private async setupPlaybackChain(): Promise<void> {
    if (this.playbackNode) return;

    // Create playback blob URL once
    if (!this.playbackBlobUrl) {
      this.playbackBlobUrl = createWorkletBlobUrl(PLAYBACK_PROCESSOR_SOURCE);
    }

    try {
      await this.audioContext!.audioWorklet.addModule(this.playbackBlobUrl);
      this.playbackNode = new AudioWorkletNode(this.audioContext!, 'callum-playback-processor', {
        // Stereo output so per-peer spatial gains survive to the device.
        outputChannelCount: [2],
      });
      this.playbackNode.connect(this.audioContext!.destination);
    } catch (e) {
      this.raiseError(
        new Error(`Failed to setup playback worklet: ${e instanceof Error ? e.message : String(e)}`),
      );
    }
  }

  // ── Private: Audio Conversion ────────────────────────────────────

  /** Convert Float32 [-1..1] to 16-bit PCM ArrayBuffer */
  private floatToPcm16(floats: Float32Array): ArrayBuffer {
    const buffer = new ArrayBuffer(floats.length * 2);
    const view = new DataView(buffer);
    for (let i = 0; i < floats.length; i++) {
      const s = Math.max(-1, Math.min(1, floats[i]));
      view.setInt16(i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    }
    return buffer;
  }

  /** Convert 16-bit PCM Uint8Array to Float32 [-1..1] */
  private pcm16ToFloat(bytes: Uint8Array): Float32Array {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const count = bytes.byteLength / 2;
    const output = new Float32Array(count);
    for (let i = 0; i < count; i++) {
      output[i] = view.getInt16(i * 2, true) / 32768.0;
    }
    return output;
  }

  /** Linear interpolation resampler */
  private resample(source: Float32Array, fromRate: number, toRate: number): Float32Array {
    if (fromRate === toRate) return source;
    const ratio = fromRate / toRate;
    const outputLength = Math.round(source.length / ratio);
    const output = new Float32Array(outputLength);
    for (let i = 0; i < outputLength; i++) {
      const srcIndex = i * ratio;
      const low = Math.floor(srcIndex);
      const high = Math.min(low + 1, source.length - 1);
      const frac = srcIndex - low;
      output[i] = source[low] * (1 - frac) + source[high] * frac;
    }
    return output;
  }

  // ── Private: Speaking Detection ──────────────────────────────────

  private startSpeakingDetection(): void {
    if (this.speakingTimer) return;

    this.speakingTimer = setInterval(() => {
      for (const [peerId, peer] of this.peers) {
        const samples = peer.lastSamples;
        let rms = 0;
        if (samples && samples.length > 0) {
          let sum = 0;
          for (let i = 0; i < samples.length; i++) {
            sum += samples[i] * samples[i];
          }
          rms = Math.sqrt(sum / samples.length);
        }

        const wasSpeaking = peer.isSpeaking;
        const isSpeaking = rms > SPEAKING_RMS_THRESHOLD;

        if (isSpeaking !== wasSpeaking) {
          peer.isSpeaking = isSpeaking;
          if (isSpeaking) {
            this.listener?.onPeerSpeaking?.(peerId);
          } else {
            this.listener?.onPeerStopped?.(peerId);
          }
        }

        peer.rmsLevel = rms;
      }
    }, SPEAKING_CHECK_INTERVAL_MS);
  }

  private stopSpeakingDetection(): void {
    if (this.speakingTimer !== null) {
      clearInterval(this.speakingTimer);
      this.speakingTimer = null;
    }
  }

  // ── Private: Close / Disconnect / Reconnect ──────────────────────

  private handleClose(code: number, reason: string): void {
    // Close codes 1008 / 4001 indicate auth failure
    if (code === 1008 || code === 4001) {
      this.listener?.onAuthFailed?.(reason || 'Authentication failed');
      this.config.autoReconnect = false;
    }
  }

  private handleDisconnect(): void {
    const wasConnected = this.isConnected;
    if (wasConnected) {
      // Save state for reconnect restoration. A failed attempt has nothing newer to
      // save and must not overwrite what the original drop recorded.
      this.prevRoom = this.currentRoom ?? this.prevRoom;
      this.prevMicEnabled = this.micEnabled || this.prevMicEnabled;
    }

    this.cleanup();
    this.setState(VoiceClientState.Disconnected);
    if (wasConnected) this.listener?.onDisconnected?.();
    if (!wasConnected && !this.reconnecting) return; // the first connect() failed; it rejects

    if (
      !this.config.autoReconnect ||
      this.reconnectAttempts >= this.config.maxReconnectAttempts
    ) {
      if (this.reconnecting) {
        this.raiseError(new Error(`Reconnect failed after ${this.reconnectAttempts} attempts`));
      }
      this.reconnecting = false;
      this.reconnectAttempts = 0;
      this.prevRoom = null;
      this.prevMicEnabled = false;
      this.stopVideo('connection lost');
      return;
    }

    this.reconnecting = true;
    this.reconnectAttempts++;
    this.setState(VoiceClientState.Reconnecting);
    this.listener?.onReconnecting?.(this.reconnectAttempts);

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect().catch(() => {
        // error already reported via listener; onclose schedules the next attempt
      });
    }, this.config.reconnectDelayMs);
  }

  // ── Private: Send Helpers ────────────────────────────────────────

  private sendText(text: string): void {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(text);
    }
  }

  private sendBinary(data: Uint8Array | ArrayBuffer): void {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(data);
    }
  }

  // ── Private: Cleanup ─────────────────────────────────────────────

  private cleanup(): void {
    this.stopMic();
    this.stopSpeakingDetection();
    this.stopLatencyProbe();
    this.clearV2Fallback();

    if (this.opusWriter) {
      this.opusWriter.close();
      this.opusWriter = null;
    }
    this.closeReaders();
    // Capture keeps running across a reconnect; joinRoom announces it again.
    this.video?.forgetRemote();
    this.peerPositions.clear();
    this.v2Active = false;
    this.v2Negotiating = false;
    this.v2HandshakeSent = false;
    this.v2Token = null;
    this.udpTokenSeen = false;
    this.udpSuppressed = false;
    this.udpEndpointValue = null;
    this.inboundOpusBroken = false;
    this.rttMicros = 0;
    this.seq = 0;
    this.txCodec = CODEC_PCM16;

    // Clear playback worklet
    if (this.playbackNode) {
      try {
        this.playbackNode.port.postMessage({ type: 'clear' });
        this.playbackNode.disconnect();
      } catch {
        // ignore
      }
      this.playbackNode = null;
    }

    // Clear peers
    const peerIds = Array.from(this.peers.keys());
    this.peers.clear();
    for (const peerId of peerIds) {
      this.listener?.onPeerLeft?.(peerId);
    }

    // Close audio context
    if (this.audioContext) {
      try {
        this.audioContext.close();
      } catch {
        // ignore
      }
      this.audioContext = null;
    }

    // Close WebSocket
    if (this.ws) {
      try {
        this.ws.close(1000, 'bye');
      } catch {
        // ignore
      }
      this.ws = null;
    }

    // Clear reconnect timer
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    this.currentRoom = null;
  }

  private closeReaders(): void {
    for (const reader of this.opusReaders.values()) reader.close();
    this.opusReaders.clear();
  }

  /** A peer left. Safe to call twice: a goodbye frame and `peer_left` both land here. */
  private dropPeer(peerId: string): void {
    this.forgetPeer(peerId);
    if (!this.peers.delete(peerId)) return;
    this.playbackNode?.port.postMessage({ type: 'remove', peerId });
    this.listener?.onPeerLeft?.(peerId);
  }

  private forgetPeer(peerId: string): void {
    const reader = this.opusReaders.get(peerId);
    if (reader) {
      reader.close();
      this.opusReaders.delete(peerId);
    }
    this.peerPositions.delete(peerId);
  }

  private stopMic(): void {
    if (!this.micEnabled) return;

    if (this.micStream) {
      this.micStream.getTracks().forEach((track) => track.stop());
    }
    if (this.captureNode) {
      try {
        this.captureNode.port.onmessage = null;
        this.captureNode.disconnect();
      } catch {
        // ignore
      }
    }
    if (this.captureGain) {
      try {
        this.captureGain.disconnect();
      } catch {
        // ignore
      }
    }

    this.micStream = null;
    this.captureNode = null;
    this.captureGain = null;
    this.micEnabled = false;
  }

  // ── Private: Helpers ─────────────────────────────────────────────

  private resolveScheme(): string {
    if (this.config.useTls === true) return 'wss';
    if (this.config.useTls === false) return 'ws';
    // Auto-detect from current page
    if (typeof location !== 'undefined' && location.protocol === 'https:') return 'wss';
    return 'ws';
  }

  private setState(newState: VoiceClientState): void {
    if (this._state === newState) return;
    this._state = newState;
    this.listener?.onStateChanged?.(newState);
  }

  private raiseError(error: Error): void {
    this.listener?.onError?.(error);
  }
}

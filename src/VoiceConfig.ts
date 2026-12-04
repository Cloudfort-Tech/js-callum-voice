// Copyright Cloudfort. All Rights Reserved.

/**
 * Configuration for connecting to the voice chat service.
 */
export interface VoiceConfig {
  /** Server address (e.g. "callem.cloudfort.ir"). Do NOT include scheme or port. */
  server: string;

  /** API key obtained from account registration (vc_live_...) */
  apiKey: string;

  /** Unique identifier for this peer / user */
  peerId: string;

  /** Use WSS (TLS) instead of WS. Auto-detected when undefined. */
  useTls?: boolean;

  /** Audio sample rate in Hz (default 48000) */
  sampleRate: number;

  /** Automatically reconnect on unexpected disconnect (default true) */
  autoReconnect: boolean;

  /** Maximum reconnection attempts before giving up (default 5) */
  maxReconnectAttempts: number;

  /** Delay between reconnection attempts in milliseconds (default 2000) */
  reconnectDelayMs: number;

  /** Enable browser echo cancellation (default true) */
  echoCancellation: boolean;

  /** Enable browser noise suppression (default true) */
  noiseSuppression: boolean;

  /** Enable browser automatic gain control (default true) */
  autoGainControl: boolean;

  // ── Protocol v2 (mirrors the native SDKs' VoiceConfig names) ──────

  /**
   * Speak protocol v2 (framed binary, Opus negotiation, spatial, RTT probes).
   * When the relay predates v2 the client falls back to the legacy v1
   * WebSocket framing and emits onTransportDegraded. Default true.
   */
  useProtocolV2: boolean;

  /**
   * A browser cannot open a raw UDP socket, so v2 rides the control WebSocket
   * in byte-identical framing. This flag is accepted for cross-SDK API parity
   * and is always false in practice: enabling it degrades to the WebSocket
   * carrier with onTransportDegraded. WebTransport/HTTP-3 (real browser UDP)
   * is not implemented.
   */
  enableUdp?: boolean;

  /** Transmit Opus when the room pins it; false keeps PCM inside v2 framing. Default true */
  useOpus: boolean;

  /** Encoder frame size in ms — 2.5/5/10/20/40/60 (default 20) */
  opusFrameMilliseconds: number;

  /** Opus target bitrate in bits/s (default 24000) */
  opusBitrate: number;

  /** Encoder complexity 0-10 (default 10) */
  opusComplexity: number;

  /**
   * Ask for in-band FEC (default true). WebCodecs does not expose the libopus
   * FEC knob, so a browser cannot set or verify it; the value is carried for
   * API parity and `usingInbandFec()` reports what is actually observable
   * (false in browsers — never a fabricated true).
   */
  enableOpusFec?: boolean;

  /**
   * Expected packet loss percent, 0-100, sizing FEC redundancy on native
   * SDKs (default 10). No WebCodecs equivalent exists; carried for parity.
   */
  expectedPacketLossPercent?: number;

  /**
   * Discontinuous transmission: skip silence at the codec level (default
   * false). WebCodecs exposes no DTX knob; the browser noise gate provides
   * the silence suppression instead.
   */
  enableOpusDtx?: boolean;

  /** Gate the microphone before the encoder (default true) */
  enableNoiseGate: boolean;

  /** RMS (0-1) at which the gate opens; 0 keeps the adaptive noise floor (default 0.012) */
  noiseGateThreshold: number;

  /** How long the gate stays open after speech stops, in ms (default 220) */
  noiseGateHangoverMs: number;

  /** Exchange positions and pan remote peers (default true) */
  enableSpatialAudio: boolean;

  /** Full level within this distance (default 1) */
  spatialMinDistance: number;

  /** Fully attenuated beyond this distance (default 60) */
  spatialMaxDistance: number;

  /** How long to wait for the relay to answer v2 before legacy framing, in ms (default 4000) */
  v2HandshakeTimeoutMs: number;

  /** Interval of the RTT probe that feeds getLatencyMicros(), in ms (default 2000) */
  latencyProbeIntervalMs: number;
}

/**
 * Create a VoiceConfig with sensible defaults.
 */
export function createVoiceConfig(overrides: Partial<VoiceConfig>): VoiceConfig {
  return {
    server: '',
    apiKey: '',
    peerId: '',
    sampleRate: 48000,
    autoReconnect: true,
    maxReconnectAttempts: 5,
    reconnectDelayMs: 2000,
    echoCancellation: true,
    noiseSuppression: true,
    autoGainControl: true,
    useProtocolV2: true,
    enableUdp: false,
    useOpus: true,
    opusFrameMilliseconds: 20,
    opusBitrate: 24000,
    opusComplexity: 10,
    enableOpusFec: true,
    expectedPacketLossPercent: 10,
    enableOpusDtx: false,
    enableNoiseGate: true,
    noiseGateThreshold: 0.012,
    noiseGateHangoverMs: 220,
    enableSpatialAudio: true,
    spatialMinDistance: 1,
    spatialMaxDistance: 60,
    v2HandshakeTimeoutMs: 4000,
    latencyProbeIntervalMs: 2000,
    ...overrides,
  };
}

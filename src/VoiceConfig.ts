// Copyright Cloudfort. All Rights Reserved.

import type { VideoConfig } from './VideoSession';

/**
 * The canonical data-plane switch, shared across every Callum SDK. This is the
 * "one variable" that decides whether audio rides UDP or the WebSocket/TCP
 * control channel; `CallumClient.overWebSocket()` / `CallumClient.overUdp()`
 * factories (see the native SDKs) and a UI checkbox both end up setting it.
 *
 * - `'auto'` (default): follow the relay. On native SDKs the client binds the
 *   UDP data plane as soon as the relay issues a `udp_token`; on web a browser
 *   cannot open a raw UDP socket, so the token is only adopted as the v2
 *   handshake credential and audio keeps riding the control WebSocket in
 *   byte-identical v2 framing.
 * - `'websocket'`: never use the UDP data plane even when the relay issues a
 *   `udp_token`. v2 framing stays byte-identical on the WebSocket.
 * - `'udp'`: UDP is required. On native SDKs a failure to establish UDP is
 *   reported loudly (error + transport-degraded), never silently degraded, and
 *   audio is not carried over the WebSocket while no UDP channel is up. On
 *   web no browser can open UDP at all, so this mode fails loudly and
 *   honestly: the client emits `transport-degraded` naming the browser
 *   limitation and keeps audio on the WebSocket plane rather than going silent.
 */
export type TransportMode = 'auto' | 'websocket' | 'udp';

/** Every accepted spelling of {@link TransportMode}, in canonical order. */
export const TRANSPORT_MODES: readonly TransportMode[] = ['auto', 'websocket', 'udp'];

/**
 * Normalize any caller-supplied value (checkbox string, config JSON, enum from
 * another SDK) to a {@link TransportMode}. Anything unrecognised becomes
 * `'auto'`; callers that must *report* the mistake compare the raw value's
 * lowercase form against the result.
 */
export function normalizeTransportMode(value: unknown): TransportMode {
  const v = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return v === 'websocket' || v === 'udp' ? v : 'auto';
}

/** Result of resolving the relay-advertised UDP endpoint against the config overrides. */
export interface UdpEndpoint {
  /** The host to use: `udpHostOverride` when valid, else the advertised host. */
  host: string;
  /** The port to use: `udpPortOverride` when valid, else the advertised port. */
  port: number;
  /** True when `udpHostOverride` replaced the advertised host. */
  hostOverridden: boolean;
  /** True when `udpPortOverride` replaced the advertised port. */
  portOverridden: boolean;
  /** True when `udpHostOverride` was set but malformed (advertised host used instead). */
  invalidHostOverride: boolean;
  /** True when `udpPortOverride` was set but out of range (advertised port used instead). */
  invalidPortOverride: boolean;
}

/**
 * A plain host for `udpHostOverride`: hostname or IPv4/IPv6 literal, no scheme,
 * no path, and no inline `:port` (that is what `udpPortOverride` is for).
 */
function isPlainHost(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= 253 &&
    /^[A-Za-z0-9.:-]+$/.test(value) &&
    // A trailing ":port" does not belong in a host: udpPortOverride carries it.
    !/:\d+$/.test(value)
  );
}

/**
 * Resolve the UDP endpoint an SDK would pin: an override wins over the
 * relay-advertised value, and an invalid override is reported (never silently
 * dropped — the caller can see `invalidHostOverride`/`invalidPortOverride`).
 * On web the resolved endpoint is informational only (a browser binds no UDP
 * socket), but it is validated and surfaced identically so configs written
 * against the native SDKs diagnose the same way here.
 */
export function resolveUdpEndpoint(
  advertisedHost: string,
  advertisedPort: number,
  config: Pick<VoiceConfig, 'udpHostOverride' | 'udpPortOverride'>,
): UdpEndpoint {
  const rawHost = typeof config.udpHostOverride === 'string' ? config.udpHostOverride.trim() : '';
  const hostOverridden = rawHost !== '' && isPlainHost(rawHost);
  const invalidHostOverride = rawHost !== '' && !hostOverridden;

  const rawPort = config.udpPortOverride;
  const portOverridden =
    typeof rawPort === 'number' &&
    Number.isInteger(rawPort) &&
    rawPort >= 1 &&
    rawPort <= 65535;
  const invalidPortOverride =
    rawPort !== undefined &&
    rawPort !== 0 &&
    (typeof rawPort !== 'number' || !Number.isInteger(rawPort) || rawPort < 1 || rawPort > 65535);

  return {
    host: hostOverridden ? rawHost : advertisedHost,
    port: portOverridden ? (rawPort as number) : advertisedPort,
    hostOverridden,
    portOverridden,
    invalidHostOverride,
    invalidPortOverride,
  };
}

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
   * is not implemented. Prefer `transportMode` for new code; when it is left
   * at `'auto'` this flag is what the web client reports, because on web the
   * two spellings agree by construction.
   */
  enableUdp?: boolean;

  /**
   * The one-variable switch for the audio data plane (canonical across all
   * Callum SDKs): `'auto'` (default) | `'websocket'` | `'udp'`.
   *
   * Web behaviour, honestly reported: a browser has no raw UDP socket, so
   * `'auto'` keeps the shipped WebSocket plane (a relay-issued `udp_token` is
   * adopted only as the v2 handshake credential), `'websocket'` additionally
   * suppresses that adoption (no UDP credential is ever taken), and `'udp'`
   * cannot be honoured: connect emits `transport-degraded` naming the browser
   * limitation and audio stays on the WebSocket plane instead of going silent.
   */
  transportMode: TransportMode;

  /**
   * Pin the UDP endpoint to this host instead of the relay-advertised one.
   * Empty string (default) = use the advertised host.
   *
   * Why this exists: the hosted control plane is served through a domain and
   * an HTTP reverse proxy (`callem.cloudfort.ir`), and a reverse proxy cannot
   * carry UDP — the relay's UDP data plane only answers on the raw IP (e.g.
   * `194.62.43.188:1111`). Set this (with `udpPortOverride`) to bind there.
   *
   * On web the value is validated and surfaced in `getStats()`/notes but is
   * INERT: there is no browser UDP socket to pin. Malformed values fall back
   * to the advertised host and are reported, never silently dropped.
   */
  udpHostOverride: string;

  /**
   * Pin the UDP endpoint to this port (1-65535). 0 (default) = use the
   * advertised port. Inert on web for the same reason as `udpHostOverride`.
   */
  udpPortOverride: number;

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

  /** Camera and screen share defaults: layers, frame rate, keyframe interval. */
  video?: VideoConfig;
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
    transportMode: 'auto',
    udpHostOverride: '',
    udpPortOverride: 0,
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

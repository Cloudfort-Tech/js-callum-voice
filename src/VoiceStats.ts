// Copyright Cloudfort. All Rights Reserved.

import type { VideoStats } from './VideoSession';
import { VoiceClientState } from './VoiceClientState';
import { TransportMode } from './VoiceConfig';

/**
 * Point-in-time measurements for the running session — the web shape of the
 * native SDKs' `VoiceStats`.
 *
 * Every field here is counted by this client: latency is a measured ping/pong
 * round trip, the packet counters come from the v2 sequence numbers, and the
 * audio-effect flags report what the browser actually attached. A zero means
 * nothing has been measured yet, not that the feature is assumed to work.
 *
 * There is deliberately no `framesConcealed` field: WebCodecs exposes neither
 * Opus PLC nor in-band FEC retrieval, so a browser cannot honestly report
 * concealment. It counts `packetsLost` (sequence gaps) and stops there.
 */
export interface VoiceStats {
  /** Current connection state. */
  state: VoiceClientState;

  /** Room id, or null while in the lobby. */
  room: string | null;

  /** Peers this client has heard audio from. */
  peers: number;

  micEnabled: boolean;

  /** Always "websocket" in a browser: v2 rides the control socket byte-identically. */
  transport: string;

  /**
   * The configured data-plane switch: 'auto' | 'websocket' | 'udp'. On web
   * 'udp' never moves `transport` off 'websocket' — it fails loudly via
   * transport-degraded instead (a browser has no raw UDP socket).
   */
  transportMode: TransportMode;

  /** True once the relay issued a udp_token this session. */
  udpTokenSeen: boolean;

  /** True when a udp_token arrived but 'websocket' mode refused its credential. */
  udpSuppressed: boolean;

  /**
   * Validated 'host:port' (advertised endpoint with
   * `udpHostOverride`/`udpPortOverride` applied) the adopted udp_token points
   * at; null until a token is adopted. Inert on web — kept so the same config
   * diagnoses identically across SDKs.
   */
  udpEndpoint: string | null;

  /** "opus" or "pcm16" as negotiated for the room. */
  codec: string;

  /** Whether protocol v2 framing carries this session. */
  protocolV2: boolean;

  /** Measured round-trip time in microseconds; 0 until the first sample. */
  latencyMicros: number;

  /** Microphone RMS level (0-1) from the noise gate. */
  microphoneLevel: number;

  /** True while the noise gate is passing frames. */
  gateOpen: boolean;

  /** Why v2 did not come up as configured, or null. */
  degradedReason: string | null;

  /** Audio frames decoded or played this session. */
  audioFramesReceived: number;

  /** Frames missing from peer sequence numbers (counted, not concealed). */
  packetsLost: number;

  /** Opus frames encoded from the microphone. */
  framesEncoded: number;

  /** Encoder frames dropped by the real-time guard. */
  framesDropped: number;

  /** Payload bytes written by the encoder. */
  bytesTransmitted: number;

  /**
   * True only when the platform proves the packets carry in-band FEC
   * redundancy. WebCodecs does not expose that state, so in browsers this is
   * honestly false even when `enableOpusFec` was requested.
   */
  inbandFec: boolean;

  /** True only when the browser really attached the processing (asked for it ≠ applied). */
  echoCancellationApplied: boolean;
  noiseSuppressionApplied: boolean;
  autoGainControlApplied: boolean;

  /** Per-publication video counters; null when no v2 connection was opened. */
  video: VideoStats | null;
}

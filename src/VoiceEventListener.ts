// Copyright Cloudfort. All Rights Reserved.

import { VoiceClientState } from './VoiceClientState';
import type { VideoSource, VideoPublication, VideoLayerChange, VideoError } from './VideoWebCodecs';

/**
 * Callback interface for receiving voice client events.
 *
 * Implement only the methods you need — all methods have no-op defaults.
 *
 * @example
 * ```ts
 * const listener: VoiceEventListener = {
 *   onConnected: () => console.log('Connected!'),
 *   onPeerSpeaking: (id) => console.log(`${id} is speaking`),
 * };
 * ```
 */
export interface VoiceEventListener {
  /** Connection established */
  onConnected?(): void;

  /** Connection lost */
  onDisconnected?(): void;

  /** Reconnection attempt in progress */
  onReconnecting?(attempt: number): void;

  /** Authentication failed (close code 1008 / 4001) */
  onAuthFailed?(reason: string): void;

  /** Joined a room */
  onRoomJoined?(roomId: string): void;

  /** Left a room */
  onRoomLeft?(roomId: string): void;

  /** A peer is in the room, whether or not its microphone or camera is on */
  onPeerJoined?(peerId: string): void;

  /** Peer left the room */
  onPeerLeft?(peerId: string): void;

  /** Peer started speaking */
  onPeerSpeaking?(peerId: string): void;

  /** Peer stopped speaking */
  onPeerStopped?(peerId: string): void;

  /** Microphone enabled */
  onMicEnabled?(): void;

  /** Microphone disabled */
  onMicDisabled?(): void;

  /** Error occurred */
  onError?(error: Error): void;

  /** Connection state changed */
  onStateChanged?(newState: VoiceClientState): void;

  // ── Protocol v2 events (same names as the native SDKs) ────────────

  /**
   * v2 did not come up as configured and the client took an honest fallback
   * path — e.g. "opus unavailable in this browser, using pcm16" (v2 framing
   * kept) or "relay did not answer protocol v2, using legacy framing".
   * Never dropped silently.
   */
  onTransportDegraded?(reason: string): void;

  /** The room's authoritative codec changed ('opus' | 'pcm16'). */
  onCodecChanged?(codec: string): void;

  /** A ping/pong round trip was measured, in microseconds. */
  onLatencyMeasured?(latencyMicros: number): void;

  /** A remote peer published a new position in the spatial field. */
  onPeerMoved?(peerId: string, x: number, y: number, z: number): void;

  onVideoPublished?(publication: VideoPublication): void;
  onVideoUnpublished?(info: { peer: string; source: VideoSource }): void;
  onVideoLayerChanged?(info: VideoLayerChange): void;
  onLocalVideoPublished?(source: VideoSource): void;
  onLocalVideoUnpublished?(source: VideoSource): void;
  onCameraEnded?(): void;
  onScreenShareEnded?(): void;
  onVideoError?(error: VideoError): void;
}

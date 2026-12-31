// Copyright Cloudfort. All Rights Reserved.

import type { VideoCaptureOptions, VideoSubscribeOptions, VideoSource, VideoPublication, VideoEventMap } from './VideoWebCodecs';
import { VoiceClient } from './VoiceClient';
import { createVoiceConfig, TransportMode, VoiceConfig } from './VoiceConfig';
import { VoiceClientState } from './VoiceClientState';
import { VoiceEventListener } from './VoiceEventListener';
import { VoiceStats } from './VoiceStats';

/** Event names used by the documented web API (same names as the served script). */
export type VoiceChatEvent =
  | 'connected'
  | 'disconnected'
  | 'reconnecting'
  | 'auth-failed'
  | 'room-joined'
  | 'room-left'
  | 'peer-joined'
  | 'peer-left'
  | 'peer-speaking'
  | 'peer-stopped'
  | 'peer-moved'
  | 'mic-enabled'
  | 'mic-disabled'
  | 'error'
  | 'state-changed'
  | 'transport-degraded'
  | 'codec'
  | 'latency'
  | 'audio-state'
  | keyof VideoEventMap;

type Handler = (...args: any[]) => void;

/**
 * The documented entry point of the web SDK — the class the online docs show:
 *
 * ```js
 * import { VoiceChatSDK } from '@cloudfort/callum-voice';
 *
 * const client = new VoiceChatSDK({
 *   server: 'callem.cloudfort.ir',
 *   apiKey: 'vc_live_YOUR_API_KEY',
 *   peerId: 'user-123',
 * });
 *
 * client.on('connected', () => client.joinRoom('meeting-123'));
 * client.on('peer-speaking', (peerId, speaking) => {});
 * await client.connect();
 * client.enableMic();
 * ```
 *
 * It is an event-name façade over {@link VoiceClient}, which keeps the native
 * SDKs' listener-object style. Both spellings drive the same session, so apps
 * written against either surface behave identically. `Use the underlying
 * {@link VoiceClient} directly for the settings this surface does not project.
 */
export class VoiceChatSDK {
  private readonly client: VoiceClient;
  private readonly options: VoiceConfig;
  private readonly handlers = new Map<string, Set<Handler>>();
  private audioCtx: AudioContext | null = null;
  private onAudioState: (() => void) | null = null;

  constructor(options: Partial<VoiceConfig> & { server: string; apiKey: string; peerId?: string }) {
    if (!options || !options.server) throw new Error('Callum config requires a server host.');
    if (!options.apiKey) throw new Error('Callum config requires an apiKey (vc_live_...).');

    this.options = createVoiceConfig({ peerId: 'web-' + Math.random().toString(36).slice(2, 10), ...options });
    this.client = new VoiceClient(this.options);
    this.client.setListener(this.bridge());
  }

  /** The resolved configuration in use, defaults filled in. */
  get config(): VoiceConfig {
    return this.options;
  }

  /** The wrapped client, for the full option and method surface. */
  get inner(): VoiceClient {
    return this.client;
  }

  // ── Events ──────────────────────────────────────────────────────

  on(event: VoiceChatEvent, cb: Handler): this {
    let set = this.handlers.get(event);
    if (!set) this.handlers.set(event, (set = new Set()));
    set.add(cb);
    return this;
  }

  once(event: VoiceChatEvent, cb: Handler): this {
    const wrap: Handler = (...args) => {
      this.off(event, wrap);
      cb(...args);
    };
    return this.on(event, wrap);
  }

  off(event: VoiceChatEvent, cb: Handler): this {
    this.handlers.get(event)?.delete(cb);
    return this;
  }

  emit(event: VoiceChatEvent, ...args: any[]): this {
    this.handlers.get(event)?.forEach((cb) => cb(...args));
    return this;
  }

  /** Route an internal listener callback through the documented event names. */
  private bridge(): VoiceEventListener {
    return {
      onConnected: () => this.emit('connected'),
      onDisconnected: () => this.emit('disconnected'),
      onReconnecting: (attempt) => this.emit('reconnecting', attempt),
      onAuthFailed: (reason) => this.emit('auth-failed', reason),
      onRoomJoined: (room) => this.emit('room-joined', room),
      onRoomLeft: (room) => this.emit('room-left', room),
      onPeerJoined: (peerId) => this.emit('peer-joined', peerId),
      onPeerLeft: (peerId) => this.emit('peer-left', peerId),
      onPeerSpeaking: (peerId) => this.emit('peer-speaking', peerId, true),
      onPeerStopped: (peerId) => this.emit('peer-stopped', peerId, false),
      onPeerMoved: (peerId, x, y, z) => this.emit('peer-moved', peerId, x, y, z),
      onMicEnabled: () => this.emit('mic-enabled'),
      onMicDisabled: () => this.emit('mic-disabled'),
      onError: (err) => this.emit('error', err),
      onStateChanged: (s) => this.emit('state-changed', s),
      onTransportDegraded: (reason) => this.emit('transport-degraded', reason),
      onCodecChanged: (codec) => this.emit('codec', codec),
      onLatencyMeasured: (micros) => this.emit('latency', micros),
      onVideoPublished: (p) => this.emit('videoPublished', p),
      onVideoUnpublished: (p) => this.emit('videoUnpublished', p),
      onVideoLayerChanged: (p) => this.emit('videoLayerChanged', p),
      onLocalVideoPublished: (s) => this.emit('local-video-published', s),
      onLocalVideoUnpublished: (s) => this.emit('local-video-unpublished', s),
      onCameraEnded: () => this.emit('camera-ended'),
      onScreenShareEnded: () => this.emit('screenShareEnded'),
      onVideoError: (e) => this.emit('video-error', e),
    };
  }

  // ── Session ─────────────────────────────────────────────────────

  async connect(): Promise<void> {
    await this.client.connect();
    this.trackAudioState();
  }

  disconnect(): void {
    this.client.disconnect();
  }

  async joinRoom(roomId: string): Promise<void> {
    await this.client.joinRoom(roomId);
    this.trackAudioState();
  }

  async leaveRoom(): Promise<void> {
    await this.client.leaveRoom();
  }

  // ── Microphone ──────────────────────────────────────────────────

  async enableMic(): Promise<void> {
    await this.client.enableMic();
  }

  disableMic(): void {
    this.client.disableMic();
  }

  async toggleMic(): Promise<boolean> {
    return this.client.toggleMic();
  }

  // ── Video ───────────────────────────────────────────────────────

  /** See {@link VoiceClient.enableCamera}. */
  async enableCamera(options?: VideoCaptureOptions): Promise<MediaStream> {
    return this.client.enableCamera(options);
  }

  disableCamera(): boolean {
    return this.client.disableCamera();
  }

  /** See {@link VoiceClient.startScreenShare}. */
  async startScreenShare(options?: VideoCaptureOptions): Promise<MediaStream> {
    return this.client.startScreenShare(options);
  }

  stopScreenShare(): boolean {
    return this.client.stopScreenShare();
  }

  /** See {@link VoiceClient.subscribeVideo}. */
  subscribeVideo(peerId: string, source?: VideoSource, options?: VideoSubscribeOptions): void {
    this.client.subscribeVideo(peerId, source, options);
  }

  unsubscribeVideo(peerId: string, source?: VideoSource): void {
    this.client.unsubscribeVideo(peerId, source);
  }

  /** Paint a subscribed video into a canvas, or into a new canvas appended to a container. */
  attachVideo(peerId: string, source: VideoSource, element: HTMLElement): HTMLCanvasElement {
    return this.client.attachVideo(peerId, source, element);
  }

  detachVideo(peerId: string, source?: VideoSource): void {
    this.client.detachVideo(peerId, source);
  }

  getLocalVideoStream(source?: VideoSource): MediaStream | null {
    return this.client.getLocalVideoStream(source);
  }

  getVideoPublications(): VideoPublication[] {
    return this.client.getVideoPublications();
  }

  isVideoSupported(): boolean {
    return this.client.isVideoSupported();
  }

  // ── Live state (the documented accessors) ───────────────────────

  getPeers(): string[] {
    return this.client.peerIds;
  }

  isPeerSpeaking(peerId: string): boolean {
    return this.client.isPeerSpeaking(peerId);
  }

  getCurrentRoom(): string | null {
    return this.client.currentRoomId;
  }

  get isConnected(): boolean {
    return this.client.isConnected;
  }

  get isMicEnabled(): boolean {
    return this.client.isMicEnabled;
  }

  get state(): VoiceClientState {
    return this.client.state;
  }

  // ── Protocol v2 (measured, never estimated) ─────────────────────

  /** Measured round trip to the relay in milliseconds; 0 before the first probe. */
  getLatencyMs(): number {
    return this.client.getLatencyMicros() / 1000;
  }

  /** 'opus' | 'pcm16' — what the room actually negotiated. */
  getAudioCodec(): string {
    return this.client.codec;
  }

  /** 'websocket' — a browser has no raw UDP; see the README for WebTransport. */
  getTransport(): string {
    return 'websocket';
  }

  /**
   * The configured data-plane switch ('auto' | 'websocket' | 'udp') — the one
   * variable shared with the native SDKs. On web it decides how the client
   * treats a relay-issued `udp_token` and what it reports on connect; 'udp'
   * fails loudly via the `transport-degraded` event (browsers cannot open raw
   * UDP) while audio stays on the WebSocket plane, so `getTransport()` keeps
   * returning 'websocket'.
   */
  getTransportMode(): TransportMode {
    return this.client.transportMode;
  }

  getStats(): VoiceStats {
    return this.client.getStats();
  }

  /** Place the local listener in the spatial field; remote voice is panned against it. */
  setPosition(x: number, y: number, z: number, gain = 1): void {
    this.client.publishPosition(x, y, z, gain);
  }

  dispose(): void {
    if (this.audioCtx && this.onAudioState) {
      this.audioCtx.removeEventListener('statechange', this.onAudioState);
    }
    this.audioCtx = null;
    this.onAudioState = null;
    this.handlers.clear();
    this.client.dispose();
  }

  /**
   * `audio-state` reflects the real AudioContext: a browser leaves it
   * suspended until a user gesture, and that is exactly what the event says.
   */
  private trackAudioState(): void {
    const ctx = this.client.audio;
    if (!ctx || ctx === this.audioCtx) return;

    if (this.audioCtx && this.onAudioState) {
      this.audioCtx.removeEventListener('statechange', this.onAudioState);
    }
    this.audioCtx = ctx;
    this.onAudioState = () => this.emit('audio-state', ctx.state);
    ctx.addEventListener('statechange', this.onAudioState);
    this.emit('audio-state', ctx.state);
  }
}

export default VoiceChatSDK;

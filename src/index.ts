// Copyright Cloudfort. All Rights Reserved.

export { VoiceClientState } from './VoiceClientState';
export { VoiceConfig, createVoiceConfig } from './VoiceConfig';
// The canonical transport-mode switch, spelled identically across the
// React Native, Unity/.NET, Unreal/Java, Swift/Flutter and web SDKs.
export {
  TransportMode,
  TRANSPORT_MODES,
  normalizeTransportMode,
  resolveUdpEndpoint,
  UdpEndpoint,
} from './VoiceConfig';
export { VoiceEventListener } from './VoiceEventListener';
export { VoiceStats } from './VoiceStats';
export { VoiceClient } from './VoiceClient';

// The documented entry point: the class name and event names the online docs
// use, as an event façade over VoiceClient.
export { VoiceChatSDK } from './VoiceChatSDK';
export type { VoiceChatEvent } from './VoiceChatSDK';

// Protocol v2 building blocks — exported so apps can inspect or test the wire
// format directly, exactly as the native SDKs expose theirs.
export {
  PROTO_MAGIC,
  PROTO_VERSION,
  TYPE_HANDSHAKE,
  TYPE_AUDIO,
  TYPE_SPATIAL,
  TYPE_PING,
  TYPE_PONG,
  TYPE_BYE,
  TYPE_ACK,
  TYPE_ERROR,
  CODEC_OPUS,
  CODEC_PCM16,
  CallumCodec,
  SEQ_BYTES,
  MAX_ID_BYTES,
  clampId,
  isV2,
  encode,
  encodeAudio,
  encodeSpatial,
  encodeHandshake,
  encodeRTT,
  encodePing,
  readAudioSeq,
  readRtt,
  rttMicros,
  tryDecode,
  toHex,
  nowNs,
  utf8Encode,
  utf8Decode,
  V2Packet,
  HandshakePayload,
} from './CallumProtocol';

export {
  TYPE_VIDEO, VideoProtocol, Reassembler, VideoPublisher, VideoReceiver, VideoSession,
  isVideoSupported, vp8Supported, planLayers, DEFAULT_LAYERS,
} from './VideoWebCodecs';
export type {
  VideoSource, VideoLayerSpec, VideoLayer, VideoPublishOptions, VideoCaptureOptions,
  VideoOptions, VideoSubscribeOptions, VideoPublication, VideoError, VideoLayerChange, VideoEventMap, VideoStats,
} from './VideoWebCodecs';

export { NoiseGate, NoiseGateOptions } from './NoiseGate';
export { SpatialField, SpatialFieldOptions, SpatialGains } from './SpatialField';
export {
  OpusWriter,
  OpusReader,
  OpusWriterConfig,
  opusEncodeSupported,
  opusDecodeSupported,
} from './OpusWebCodecs';

export {
  CAPTURE_PROCESSOR_SOURCE,
  PLAYBACK_PROCESSOR_SOURCE,
  createWorkletBlobUrl,
} from './worklets';

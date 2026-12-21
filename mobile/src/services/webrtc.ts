import {AppState, Platform} from 'react-native';
import type {
  MediaStream,
  MediaStreamTrack,
  RTCIceCandidate,
  RTCPeerConnection,
  RTCSessionDescription,
} from 'react-native-webrtc';
/* Lazy native WebRTC: NOT loaded at startup/toggle tap. Only when a
 * stream actually starts, inside try/catch at call sites. */
let _rtc: any=null;
function rtc(): any { if(!_rtc){ _rtc=require('react-native-webrtc'); } return _rtc; }
import {
  CAMERA_BOTH_UNSUPPORTED_MESSAGE,
  FALLBACK_ICE_SERVERS,
  VIDEO_QUALITY_PRESETS,
} from '../config';
import {makeEnvelope, validateEnvelope} from '../security/envelope';
import type {
  AccountRole,
  AudioQuality,
  CameraFacing,
  ConnectionState,
  ControlCommand,
  ControlPayload,
  Credentials,
  IcePayload,
  MicStatus,
  PairedReceiver,
  PairingRequest,
  RemoteAccessRequest,
  RemotePermissions,
  Role,
  SdpPayload,
  SyncState,
  VideoQuality,
} from '../types';
import {ALL_PERMISSIONS, intersectPermissions} from '../types';
import type {ApiClient} from './api';
import {
  clearBufferedSegments,
  deleteBufferedSegment,
  listBufferedSegments,
  playBufferedAudio,
  startAudioBuffering,
  stopAudioBuffering,
  stopBufferedPlayback,
} from './audioBuffer';
import {
  isConcurrentCameraSupported,
  stopConcurrentCameras,
} from './cameraCapability';
import {
  ensureMicForegroundService,
  getCallState,
  getForegroundServiceState,
  onCallStateChanged,
  onCameraAvailable,
  onForegroundServiceState,
  onMicStopRequested,
  setSelfAudioActive,
  startCallMonitoring,
  stopCallMonitoring,
  stopMicForegroundService,
  updateMicForegroundService,
  type ForegroundServiceState,
} from './micService';
import {
  requestCameraPermission,
  requestMicrophonePermission,
  requestNotificationPermission,
} from './permissions';
import type {AppSettings} from './settings';
import {reconnectDelayMs, type SignalingClient} from './signaling';

/* Native audio-routing calls are guarded AND only made when a live
 * session actually used them: calling InCallManager.stop() on a fresh
 * Connect tap (nothing ever started) is a suspect in the Sender
 * exit-on-Connect crash, so teardown must be a no-op when idle. */
/* InCallManager REMOVED entirely (crash suspect). Speaker routing
 * uses default Android audio; no native audio-route calls. */
function safeInCallStart(_s:boolean):void{}
function safeInCallStop():void{}
function safeInCallSpeaker(_s:boolean):void{}

export interface ReceiverInfo {
  deviceId: string;
  name: string;
  online: boolean;
  connected: boolean;
  accountRole?: AccountRole;
  permissions?: RemotePermissions;
  pairedAt?: string;
  lastSeenAt?: string;
}

export interface SecureMicSnapshot {
  status: MicStatus;
  connectionState: ConnectionState;
  role: Role | null;
  sessionId: string | null;
  pairingId: string | null;
  /** Sender: paired receivers. */
  receivers: ReceiverInfo[];
  peerCount: number;
  pendingPairing: PairingRequest | null;
  /** Sender: remote-access request awaiting Allow/Deny + toggles. */
  pendingSessionRequest: RemoteAccessRequest | null;
  /** Sender: permissions granted for the current/last approval. */
  remotePermissions: RemotePermissions;
  /** Receiver: permissions the sender/admin granted this receiver. */
  grantedPermissions: RemotePermissions;
  /** Receiver: session-request lifecycle for the selected sender. */
  sessionRequestState: 'none' | 'awaiting_approval' | 'approved' | 'denied';
  /** Sender: Android foreground-service notification state. */
  foregroundServiceState: ForegroundServiceState;
  /** Sender media flags (desired before start, actual while live). */
  audioEnabled: boolean;
  videoEnabled: boolean;
  cameraFacing: CameraFacing | null;
  remoteCameraAllowed: boolean;
  quality: VideoQuality;
  /** Receiver playback flags, independent of each other. */
  receiverAudioOn: boolean;
  receiverVideoOn: boolean;
  senderName: string | null;
  localStreamUrl: string | null;
  remoteStreamUrl: string | null;
  muted: boolean;
  listening: boolean;
  speakerOn: boolean;
  error: string | null;
  notice: string | null;
  /** Clear Play status for Live View / sender. */
  streamState: 'idle' | 'connecting' | 'live' | 'error';
  trackDiag: string;
  statsDiag: string;
  syncState: SyncState;
  lastSyncAt: number | null;
  reconnectAttempt: number;
  reconnectDelayMs: number | null;
  bufferingActive: boolean;
  bufferedSegmentsCount: number;
  bufferNotice: string | null;
  pausedForCall: boolean;
}

const INITIAL: SecureMicSnapshot = {
  status: 'idle',
  connectionState: 'DISCONNECTED',
  role: null,
  sessionId: null,
  pairingId: null,
  receivers: [],
  peerCount: 0,
  pendingPairing: null,
  pendingSessionRequest: null,
  remotePermissions: {...ALL_PERMISSIONS},
  grantedPermissions: {...ALL_PERMISSIONS},
  sessionRequestState: 'none',
  foregroundServiceState: 'off',
  audioEnabled: true,
  videoEnabled: false,
  cameraFacing: 'rear',
  remoteCameraAllowed: false,
  quality: '480p15',
  receiverAudioOn: false,
  receiverVideoOn: false,
  senderName: null,
  localStreamUrl: null,
  remoteStreamUrl: null,
  muted: false,
  listening: false,
  speakerOn: true,
  error: null,
  notice: null,
  streamState: 'idle',
  trackDiag: 'tracks: none yet',
  statsDiag: 'stats: waiting…',
  syncState: 'offline',
  lastSyncAt: null,
  reconnectAttempt: 0,
  reconnectDelayMs: null,
  bufferingActive: false,
  bufferedSegmentsCount: 0,
  bufferNotice: null,
  pausedForCall: false,
};

/* Structural views of react-native-webrtc surface beyond the offline
 * shim (real library types cover these; casts keep one code path). */
interface TrackExt {
  kind: string;
  id?: string;
  enabled: boolean;
  muted?: boolean;
  readyState?: string;
  onmute?: (()=>void)|null;
  onunmute?: (()=>void)|null;
  onended?: (()=>void)|null;
  stop(): void;
  applyConstraints?(constraints: Record<string, unknown>): Promise<void>;
}
interface StreamExt {
  getTracks(): MediaStreamTrack[];
  getAudioTracks(): MediaStreamTrack[];
  getVideoTracks(): MediaStreamTrack[];
  addTrack(track: MediaStreamTrack): void;
  removeTrack(track: MediaStreamTrack): void;
  toURL(): string;
}
interface DataChannelExt {
  readyState: string;
  onmessage: ((event: {data: string}) => void) | null;
  onopen: (() => void) | null;
  onclose: (() => void) | null;
  send(data: string): void;
  close(): void;
}
interface SenderExt {
  track: MediaStreamTrack | null;
  replaceTrack(track: MediaStreamTrack | null): Promise<void>;
}
interface TransceiverExt {
  mid?: string | null;
  sender: SenderExt;
  receiver: {track?: MediaStreamTrack | null};
}
interface PeerExt {
  connectionState: string;
  signalingState?: string;
  iceConnectionState?: string;
  onicecandidate: ((event: {candidate: RTCIceCandidate | null}) => void) | null;
  ontrack: ((event: {streams: MediaStream[]; track: MediaStreamTrack}) => void) | null;
  onconnectionstatechange: (() => void) | null;
  ondatachannel: ((event: {channel: DataChannelExt}) => void) | null;
  addTrack(track: MediaStreamTrack, stream: MediaStream): SenderExt;
  getSenders(): SenderExt[];
  getTransceivers?(): TransceiverExt[];
  createDataChannel(label: string): DataChannelExt;
  createOffer(options?: Record<string, unknown>): Promise<{type: string; sdp?: string}>;
  createAnswer(): Promise<{type: string; sdp?: string}>;
  setLocalDescription(description: RTCSessionDescription): Promise<void>;
  setRemoteDescription(description: RTCSessionDescription): Promise<void>;
  addIceCandidate(candidate: RTCIceCandidate): Promise<void>;
  close(): void;
  getStats(): Promise<any>;
}

const asStream = (s: MediaStream): StreamExt => s as unknown as StreamExt;
const asPeer = (p: RTCPeerConnection): PeerExt => p as unknown as PeerExt;
const asTrack = (t: MediaStreamTrack): TrackExt => t as unknown as TrackExt;

async function getUserMedia(constraints: Record<string, unknown>): Promise<MediaStream> {
  const md = rtc().mediaDevices as unknown as {
    getUserMedia(c: Record<string, unknown>): Promise<MediaStream>;
  };
  try {
    const stream = await md.getUserMedia(constraints);
    asStream(stream).getTracks().forEach(t=>{asTrack(t).enabled=true;});
    return stream;
  } catch (e) {
    // Some phones reject ideal size/fps/facing combos -> retry plain.
    const c = constraints as {audio?:unknown; video?:unknown};
    const simple: Record<string,unknown> = {audio: c.audio ? {echoCancellation: true, googEchoCancellation: true} : false,
      video: c.video ? {facingMode: (c.video as {facingMode?:string}).facingMode ?? 'environment'} : false};
    const stream = await md.getUserMedia(simple);
    asStream(stream).getTracks().forEach(t=>{asTrack(t).enabled=true;});
    return stream;
  }
}
function diagOf(stream: MediaStream|null): string {
  if(!stream) return 'tracks: none';
  const f=(t:MediaStreamTrack)=>{const x=asTrack(t);return `${x.kind}:${x.readyState??'?'}${x.muted?'/muted':''}${x.enabled?'':'/off'}`;};
  const all=asStream(stream).getTracks();
  return 'tracks: '+(all.length?all.map(f).join(' · '):'none');
}

function audioConstraints(): Record<string, unknown> {
  /* Quickshare27 (user requirement): receiver must hear surrounding
   * speech only, NOT the sender phone's own media playback, and the
   * sender phone's media must stay normal (no call-mode duck/lag).
   * react-native-webrtc passes constraint keys raw to libwebrtc as
   * mandatory MediaConstraints, where the recognised keys are the
   * goog* ones — the plain W3C names alone were likely ignored.
   * Echo cancellation ON removes the phone speaker's own playback
   * from the mic (surrounding-only for the receiver). Noise
   * suppression OFF so surrounding speech is not gated/cut, and
   * auto-gain OFF to stop volume pumping/lag on the sender phone.
   * Full MODE_NORMAL (no MODE_IN_COMMUNICATION ducking) needs a
   * native AudioDeviceModule rebuild; this is the JS-only best. */
  return {
    echoCancellation: true,
    noiseSuppression: false,
    autoGainControl: false,
    googEchoCancellation: true,
    googNoiseSuppression: false,
    googAutoGainControl: false,
    googHighpassFilter: true,
  };
}

function videoConstraints(
  facing: 'front' | 'rear',
  quality: VideoQuality,
): Record<string, unknown> {
  const preset = VIDEO_QUALITY_PRESETS[quality];
  return {
    facingMode: facing === 'front' ? 'user' : 'environment',
    width: {ideal: preset.width},
    height: {ideal: preset.height},
    frameRate: {ideal: preset.frameRate, max: preset.frameRate},
  };
}

/**
 * Prefer Opus: move its payload first in m=audio and set the fmtp
 * bitrate from the audio-quality setting (32/64 kbps, in-band FEC on).
 */
export function preferOpus(sdp: string, audioQuality: AudioQuality = 'opus-32'): string {
  const lines = sdp.split('\r\n');
  const mLineIndex = lines.findIndex(line => line.startsWith('m=audio '));
  if (mLineIndex < 0) {
    return sdp;
  }
  let opusPayload: string | null = null;
  let rtpmapIndex = -1;
  lines.forEach((line, index) => {
    const match = /^a=rtpmap:(\d+) opus\/48000/i.exec(line);
    if (match?.[1] && !opusPayload) {
      opusPayload = match[1];
      rtpmapIndex = index;
    }
  });
  const mLine = lines[mLineIndex];
  if (!opusPayload || !mLine) {
    return sdp;
  }
  const parts = mLine.split(' ');
  const head = parts.slice(0, 3);
  const payloads = parts.slice(3).filter(p => p !== opusPayload);
  lines[mLineIndex] = [...head, opusPayload, ...payloads].join(' ');
  const bitrate = audioQuality === 'opus-64' ? 48000 : 24000; // low-data default
  const fmtp = `a=fmtp:${opusPayload} minptime=10;useinbandfec=1;maxaveragebitrate=${bitrate}`;
  const fmtpIndex = lines.findIndex(line =>
    line.startsWith(`a=fmtp:${opusPayload} `),
  );
  if (fmtpIndex >= 0) {
    lines[fmtpIndex] = fmtp;
  } else if (rtpmapIndex >= 0) {
    lines.splice(rtpmapIndex + 1, 0, fmtp);
  }
  return lines.join('\r\n');
}

/* Low-data default: cap video ~500kbps (480p) via SDP b=AS. */
export let DATA_SAVER = true;
export function setDataSaver(on: boolean) { DATA_SAVER = on; }
export function capVideoBitrate(sdp: string): string {
  const kbps = DATA_SAVER ? 500 : 1200;
  const lines = sdp.split('\r\n');
  const i = lines.findIndex(l => l.startsWith('m=video '));
  if (i < 0) return sdp;
  const filtered = lines.filter((l, idx) => !(idx > i && l.startsWith('b=AS:') && lines.slice(i, idx).every(x => !x.startsWith('m='))));
  const j = filtered.findIndex(l => l.startsWith('m=video '));
  filtered.splice(j + 1, 0, `b=AS:${kbps}`);
  return filtered.join('\r\n');
}
const CONTROL_COMMANDS: ControlCommand[] = [
  'CAMERA_FRONT',
  'CAMERA_BACK',
  'CAMERA_BOTH',
  'VIDEO_ON',
  'VIDEO_OFF',
  'AUDIO_ON',
  'AUDIO_OFF',
];

/**
 * Owns peer connections, local mic/camera tracks, remote tracks, the
 * control data channel, and reconnection.
 *
 * Privacy invariants:
 *  - getUserMedia is called ONLY from the sender's explicit Start tap,
 *    or for a remote command after that explicit start while the
 *    sender's allow-remote-camera toggle is ON, from a paired receiver,
 *    in an active session. Never on launch, pairing, or reconnect.
 *  - A receiver answers an offer ONLY after its explicit Audio/Video
 *    ON tap; until then the offer is queued and nothing plays.
 *  - Audio and video tracks enable/disable independently.
 *  - Reconnection (exponential backoff) restores signaling/ICE for an
 *    already-started session only; local tracks are disabled while
 *    reconnecting and everything fails closed after the attempt cap
 *    or when auto-reconnect is off.
 */
class SecureMicService {
  private snapshot: SecureMicSnapshot = {...INITIAL};
  private listeners = new Set<(snapshot: SecureMicSnapshot) => void>();

  private signaling: SignalingClient | null = null;
  private api: ApiClient | null = null;
  private credentials: Credentials | null = null;
  private settings: AppSettings | null = null;
  private localStream: MediaStream | null = null;
  private remoteStream: MediaStream | null = null;
  private peers = new Map<string, RTCPeerConnection>();
  private channels = new Map<string, DataChannelExt>();
  private receivers = new Map<string, ReceiverInfo>();
  private pendingOffer: SdpPayload | null = null;
  private senderDeviceId: string | null = null;
  private remoteDescriptionSet = new Set<string>();
  private queuedIce = new Map<string, IcePayload['candidate'][]>();
  private sessionActive = false;
  private videoStartedByRemote = false;
  /* Quickshare29: hard camera invariant. Camera may run ONLY when
   * videoDesired is true, set exclusively by Play Video / VIDEO_ON /
   * CAMERA_FRONT / CAMERA_BACK / a session approval that grants video.
   * Play Audio (AUDIO_ON, audio-only approval, VIDEO_OFF) clears it
   * and stops+releases the camera, so a pop-up selfie camera can
   * never rise for audio-only, and no recovery timer can resurrect it. */
  private videoDesired = false;
  private controlQueue: Promise<unknown> = Promise.resolve();
  private pendingReoffer = new Set<string>();
  private generation = 0;
  private reconnectTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private reconnectAttempts = new Map<string, number>();
  private tracksBeforeReconnect: {audio: boolean; video: boolean} | null = null;
  private playIntent: 'video' | 'audio' | null = null;
  private persistentAuth = false;
  /* Serialized offer/answer handling per peer: duplicate offers used
   * to race — both setRemoteDescription, first answered (stable),
   * second createAnswer in stable -> InvalidStateError on screen. */
  private signalingQueues = new Map<string, Promise<void>>();
  private lastAnsweredOfferSdp = new Map<string, string>();
  private lastRemoteAnswerSdp = new Map<string, string>();
  private mutedRecoveryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private statsTimer: ReturnType<typeof setInterval> | null = null;
  private cameraSwitchQueue: Promise<unknown> = Promise.resolve();
  private cameraSwitchInProgress = false;
  private bufferGraceTimer: ReturnType<typeof setTimeout> | null = null;
  private bufferingInFlight = false;
  private flushingBuffer = false;
  private pausedForCall = false;
  private unsubCallMonitor: (() => void) | null = null;
  private unsubCameraAvail: (() => void) | null = null;
  private incomingBufferChunks = new Map<
    string,
    {chunks: string[]; total: number; durationMs: number}
  >();


  private startStats(): void {
    if (this.statsTimer) return;
    const tick = async () => {
      if (this.peers.size === 0) {
        if (this.statsTimer) { clearInterval(this.statsTimer); this.statsTimer = null; }
        return;
      }
      try {
        const parts: string[] = [];
        for (const pc of this.peers.values()) {
          const report: any = await asPeer(pc).getStats();
          let vBytes = 0, aBytes = 0, frames = 0, pair = '', cand = '';
          const byId = new Map<string, any>();
          report.forEach((r: any) => byId.set(r.id, r));
          report.forEach((r: any) => {
            if (r.type === 'inbound-rtp' && r.kind === 'video') {
              vBytes += r.bytesReceived ?? 0; frames += r.framesDecoded ?? 0;
            } else if (r.type === 'inbound-rtp' && r.kind === 'audio') {
              aBytes += r.bytesReceived ?? 0;
            } else if (r.type === 'outbound-rtp' && r.kind === 'video') {
              vBytes += r.bytesSent ?? 0; frames += r.framesEncoded ?? 0;
            } else if (r.type === 'outbound-rtp' && r.kind === 'audio') {
              aBytes += r.bytesSent ?? 0;
            } else if (r.type === 'candidate-pair' && (r.nominated || r.state === 'succeeded')) {
              pair = r.state ?? '';
              const local = byId.get(r.localCandidateId);
              const remote = byId.get(r.remoteCandidateId);
              cand = `${local?.candidateType ?? '?'}/${remote?.candidateType ?? '?'}`;
            }
          });
          const kb = (n: number) => `${Math.round(n / 1024)}KB`;
          parts.push(`ice:${asPeer(pc).iceConnectionState ?? '?'} ${pair} ${cand} video:${kb(vBytes)} frames:${frames} audio:${kb(aBytes)}`);
        }
        this.update({statsDiag: 'stats: ' + parts.join(' | ')});
      } catch { /* stats are diagnostic only */ }
    };
    void tick();
    this.statsTimer = setInterval(() => { void tick(); }, 5000);
  }

  private enqueueSignaling(deviceId: string, job: () => Promise<void>): Promise<void> {
    const prev = this.signalingQueues.get(deviceId) ?? Promise.resolve();
    const next = prev.then(job, job);
    this.signalingQueues.set(deviceId, next.catch(() => undefined));
    return next;
  }

  /** Receiver tapped Play: answer the offer as soon as it arrives,
   * even if the approved-state effect has not run yet. */
  setPlayIntent(mode: 'video' | 'audio' | null): void {
    this.playIntent = mode;
    if (mode) {
      this.update({streamState: 'connecting', error: null,
        notice: 'Connecting… waiting for sender stream.'});
      void this.answerPendingOffer();
    }
  }
  /** Sender one-time Allow: Play auto-starts, never prompts again. */
  setPersistentAuth(on: boolean): void { this.persistentAuth = on; }
  setDataSaver(on: boolean): void { setDataSaver(on); }

  constructor() {
    onMicStopRequested(() => {
      void this.stopSessionExplicit('Stopped from notification.');
    });
    // Keep the UI's FGS indicator identical to the notification state.
    onForegroundServiceState(state => {
      if (this.snapshot.foregroundServiceState !== state) {
        this.update({foregroundServiceState: state});
      }
    });
  }

  subscribe(listener: (snapshot: SecureMicSnapshot) => void): () => void {
    this.listeners.add(listener);
    listener(this.snapshot);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getSnapshot(): SecureMicSnapshot {
    return this.snapshot;
  }

  private update(patch: Partial<SecureMicSnapshot>): void {
    this.snapshot = {...this.snapshot, ...patch};
    for (const listener of this.listeners) {
      listener(this.snapshot);
    }
  }

  private syncReceivers(): void {
    const receivers = [...this.receivers.values()];
    this.update({
      receivers,
      peerCount: receivers.filter(r => r.connected).length,
    });
  }

  private flags(): {
    remoteCameraAllowed: boolean;
    audioEnabled: boolean;
    videoEnabled: boolean;
    permissions: RemotePermissions;
  } {
    return {
      remoteCameraAllowed: this.snapshot.remoteCameraAllowed,
      audioEnabled: this.snapshot.audioEnabled,
      videoEnabled: this.snapshot.videoEnabled,
      permissions: this.snapshot.remotePermissions,
    };
  }

  /** Seed/refresh the persistent paired-receivers list (sender). */
  setPairedReceivers(receivers: PairedReceiver[]): void {
    for (const r of receivers) {
      const existing = this.receivers.get(r.receiverId);
      this.receivers.set(r.receiverId, {
        deviceId: r.receiverId,
        name: r.name,
        online: r.online ?? existing?.online ?? false,
        connected: existing?.connected ?? false,
        accountRole: r.accountRole,
        permissions: r.permissions,
        pairedAt: r.pairedAt,
        lastSeenAt: r.lastSeenAt,
      });
    }
    // Drop receivers the server no longer lists (revoked elsewhere),
    // but never one with a live peer connection mid-teardown.
    const keep = new Set(receivers.map(r => r.receiverId));
    for (const id of [...this.receivers.keys()]) {
      if (!keep.has(id) && !this.peers.has(id)) {
        this.receivers.delete(id);
      }
    }
    this.syncReceivers();
  }

  /** Receiver: permissions effective for the selected sender.
   * merge=true (session-approved payloads): a request for video-only
   * must never downgrade the one-time Allow grant (audio showed
   * "not allowed" after a video toggle requested audio:false). */
  setGrantedPermissions(permissions: RemotePermissions, merge = false): void {
    if (merge) {
      const g = this.snapshot.grantedPermissions;
      permissions = {
        audio: g.audio || permissions.audio,
        video: g.video || permissions.video,
        cameraSwitch: g.cameraSwitch || permissions.cameraSwitch,
      };
    }
    this.update({grantedPermissions: permissions});
    if (!permissions.audio && this.snapshot.receiverAudioOn) {
      void this.setReceiverAudioOn(false);
    }
    if (!permissions.video && this.snapshot.receiverVideoOn) {
      void this.setReceiverVideoOn(false);
    }
  }

  setSessionRequestState(
    state: SecureMicSnapshot['sessionRequestState'],
  ): void {
    this.update({sessionRequestState: state});
  }

  /* ---------------------------------------------------------- attach */

  updateSenderAuth(api: ApiClient, credentials: Credentials): void {
    this.api = api;
    this.credentials = credentials;
  }

  attachSender(params: {
    signaling: SignalingClient;
    api: ApiClient;
    credentials: Credentials;
    settings: AppSettings;
  }): void {
    this.resetTransport();
    this.signaling = params.signaling;
    this.api = params.api;
    this.credentials = params.credentials;
    this.settings = params.settings;
    this.update({
      ...INITIAL,
      // Preserve dashboard toggles set before connecting.
      audioEnabled: this.snapshot.audioEnabled,
      videoEnabled: this.snapshot.videoEnabled,
      cameraFacing: 'rear',
      status: 'paired',
      connectionState: 'ONLINE',
      role: 'sender',
      remoteCameraAllowed: params.settings.remoteCameraAllowed,
      remotePermissions: params.settings.remotePermissions,
      foregroundServiceState: getForegroundServiceState(),
      quality: params.settings.videoQuality,
    });
    params.signaling.setHandlers({
      onConnect: () => this.handleSignalingReconnect(),
      onReconnecting: (attempt, delayMs) => this.enterReconnecting(attempt, delayMs),
      onDisconnect: reason => this.handleSignalingDisconnect(reason),
      onSyncAck: p =>
        this.update({
          syncState: this.effectiveSyncState('synced'),
          lastSyncAt: p.lastSyncAt ?? p.serverTime ?? Date.now(),
          reconnectAttempt: 0,
          reconnectDelayMs: null,
        }),
      onDeviceOnline: p => this.setReceiverPresence(p.deviceId, p.name, true),
      onDeviceOffline: p => this.setReceiverPresence(p.deviceId, p.name, false),
      onPairingRequest: p => {
        this.update({
          pendingPairing: {
            pairingId: p.pairingId,
            receiverId:
              p.receiver?.deviceId ??
              p.receiverId ??
              p.receiverDeviceId ??
              p.deviceId,
            receiverName: p.receiverName ?? p.receiver?.name ?? p.name ?? 'Receiver',
            accountRole: p.accountRole,
            requestedPermissions:
              p.requestedPermissions ?? p.permissions ?? {...ALL_PERMISSIONS},
          },
          notice: 'A receiver wants to pair. Allow or Deny it.',
        });
      },
      onSessionRequest: p => {
        this.update({
          pendingSessionRequest: {
            requestId: p.request?.id ?? p.request?.requestId ?? p.requestId ?? '',
            sessionId: p.request?.sessionId ?? p.sessionId,
            receiverId:
              p.request?.receiverDeviceId ?? p.receiverId ?? p.receiverDeviceId,
            receiverName: p.receiverName ?? p.name ?? 'Receiver',
            accountRole: p.accountRole,
            requestedPermissions:
              p.request?.permissions ??
              p.requestedPermissions ??
              p.permissions ?? {...ALL_PERMISSIONS},
          },
          notice: 'A receiver is requesting remote access. Allow or Deny.',
        });
      },
      onDeviceRevoked: p => {
        if (p.deviceId === this.credentials?.deviceId) {
          void this.disconnect('This sender was revoked by the Super Admin.');
        }
      },
      onPairingApproved: p => {
        const id = p.receiver?.deviceId ?? p.receiverDeviceId ?? p.receiverId;
        if (id) {
          this.receivers.set(id, {
            deviceId: id,
            name: p.receiverName ?? p.receiver?.name ?? 'Receiver',
            online: true,
            connected: this.receivers.get(id)?.connected ?? false,
            permissions: p.permissions ?? this.snapshot.remotePermissions,
          });
          this.syncReceivers();
        }
        this.update({pendingPairing: null, notice: 'Receiver paired.'});
      },
      onSessionCreated: p =>
        this.update({sessionId: p.sessionId ?? this.snapshot.sessionId}),
      onSessionEnded: () => void this.handleSessionEnded('Session ended.'),
      onReceiverConnected: p => {
        const existing = this.receivers.get(p.deviceId);
        this.receivers.set(p.deviceId, {
          ...existing,
          deviceId: p.deviceId,
          name: p.name ?? existing?.name ?? 'Receiver',
          online: true,
          connected: true,
        });
        this.syncReceivers();
        if (this.sessionActive && this.localStream) {
          void this.offerToPeer(p.deviceId);
        }
      },
      onReceiverDisconnected: p => {
        this.closePeer(p.deviceId);
        const existing = this.receivers.get(p.deviceId);
        if (existing) {
          this.receivers.set(p.deviceId, {...existing, connected: false, online: false});
          this.syncReceivers();
        }
      },
      onAnswer: payload => void this.handleAnswer(payload),
      onIceCandidate: payload => void this.handleIce(payload),
      onCameraControl: payload => void this.handleControl(payload, true),
      onAudioControl: payload => void this.handleControl(payload, true),
      onReconnectRequest: payload => {
        if (
          this.sessionActive &&
          this.receivers.has(payload.from) &&
          this.localStream
        ) {
          void this.offerToPeer(payload.from, true);
        }
      },
    });
    if (Platform.OS === 'android') {
      void startCallMonitoring().then(state => {
        if (state.inCall) {
          void this.pauseForPhoneCall(state.reason);
        }
      });
      this.unsubCallMonitor = onCallStateChanged(state => {
        if (state.inCall) {
          void this.pauseForPhoneCall(state.reason);
        } else {
          void this.resumeFromPhoneCall();
        }
      });
      this.unsubCameraAvail = onCameraAvailable(() => {
        if (
          !this.pausedForCall &&
          !this.cameraSwitchInProgress &&
          this.sessionActive &&
          this.snapshot.role === 'sender' &&
          this.snapshot.videoEnabled &&
          !this.hasHealthyLocalVideoTrack()
        ) {
          void this.recoverMediaIfNeeded();
        }
      });
    }
  }

  attachReceiver(params: {
    signaling: SignalingClient;
    api: ApiClient;
    credentials: Credentials;
    settings: AppSettings;
    pairingId: string;
    senderDeviceId?: string;
    senderName?: string;
    permissions?: RemotePermissions;
  }): void {
    this.resetTransport();
    this.signaling = params.signaling;
    this.api = params.api;
    this.credentials = params.credentials;
    this.settings = params.settings;
    this.senderDeviceId = params.senderDeviceId ?? null;
    this.update({
      ...INITIAL,
      status: 'paired',
      connectionState: 'ONLINE',
      role: 'receiver',
      pairingId: params.pairingId,
      senderName: params.senderName ?? null,
      grantedPermissions: params.permissions ?? {...ALL_PERMISSIONS},
      quality: params.settings.videoQuality,
      notice: 'Waiting for the sender to approve the request.',
    });
    params.signaling.setHandlers({
      onConnect: () => this.handleSignalingReconnect(),
      onReconnecting: (attempt, delayMs) => this.enterReconnecting(attempt, delayMs),
      onDisconnect: reason => this.handleSignalingDisconnect(reason),
      onSyncAck: p =>
        this.update({
          syncState: 'synced',
          lastSyncAt: p.lastSyncAt ?? p.serverTime ?? Date.now(),
          reconnectAttempt: 0,
          reconnectDelayMs: null,
        }),
      onPairingApproved: p => {
        const senderId = p.sender?.deviceId ?? p.senderDeviceId;
        if (senderId) {
          this.senderDeviceId = senderId;
        }
        this.update({
          senderName: p.sender?.name ?? p.senderName ?? this.snapshot.senderName,
          notice: 'Paired. Tap Audio ON or Video ON when you want to connect.',
        });
      },
      onPairingDenied: () =>
        this.update({notice: 'The sender denied the pairing request.'}),
      onSessionApproved: p => {
        const senderId = p.request?.senderDeviceId ?? p.senderDeviceId;
        if (senderId) {
          this.senderDeviceId = senderId;
        }
        const perms = p.request?.permissions ?? p.permissions;
        if (perms) {
          this.setGrantedPermissions(perms, true);
        }
        this.update({
          sessionId: p.session?.id ?? p.request?.sessionId ?? p.sessionId ?? this.snapshot.sessionId,
          sessionRequestState: 'approved',
          notice: 'Sender allowed access. Turn Audio and/or Video on.',
        });
      },
      onSessionDenied: p =>
        this.update({
          sessionRequestState: 'denied',
          notice: p.reason ?? 'The sender denied the access request.',
        }),
      onPermissionsUpdated: p => {
        if (p.permissions) {
          this.setGrantedPermissions(p.permissions);
          this.update({notice: 'Your permissions were updated.'});
        }
      },
      onDeviceRevoked: p => {
        if (p.deviceId === this.senderDeviceId) {
          void this.disconnect('This sender was revoked.');
        }
      },
      onSessionCreated: p => {
        const senderId = p.session?.senderId ?? p.senderDeviceId;
        if (senderId) {
          this.senderDeviceId = senderId;
        }
        if (p.permissions) {
          this.setGrantedPermissions(p.permissions, true);
        }
        this.update({
          sessionId: p.session?.id ?? p.sessionId ?? this.snapshot.sessionId,
          sessionRequestState: 'approved',
          notice: 'Sender session is ready.',
        });
      },
      onSessionEnded: () => void this.handleSessionEnded('Sender ended the session.'),
      onDeviceOffline: p => {
        if (p.deviceId === this.senderDeviceId) {
          this.update({notice: 'Sender went offline.'});
        }
      },
      onOffer: payload => {
        this.senderDeviceId = payload.from;
        if (this.playIntent || this.snapshot.receiverAudioOn || this.snapshot.receiverVideoOn) {
          if (this.playIntent) {
            this.update({
              receiverAudioOn: true,
              receiverVideoOn: this.playIntent === 'video',
              listening: true, status: 'listening',
            });
          }
          void this.answerOffer(payload).catch(err =>
            this.update({streamState: 'error',
              error: err instanceof Error ? err.message : 'Could not answer sender offer.'}));
        } else {
          this.pendingOffer = payload; // queued: nothing plays yet
          this.update({notice: 'Sender is live. Tap Audio ON or Video ON.'});
        }
      },
      onIceCandidate: payload => void this.handleIce(payload),
      onControlResult: payload => {
        if (payload.message) {
          this.update({error: payload.message});
        }
        if (payload.cameraFacing !== undefined) {
          this.update({cameraFacing: payload.cameraFacing});
        }
      },
      onReconnectRequest: () => {
        if (this.snapshot.receiverAudioOn || this.snapshot.receiverVideoOn) {
          this.signaling?.sendReconnectRequest(
            this.credentials?.deviceId ?? '',
            this.snapshot.sessionId ?? undefined,
          );
        }
      },
    });
  }

  /** Receiver: fill in join result after handlers were attached. */
  updatePairingInfo(params: {
    pairingId: string;
    senderDeviceId?: string;
    senderName?: string;
  }): void {
    if (params.senderDeviceId) {
      this.senderDeviceId = params.senderDeviceId;
    }
    this.update({
      pairingId: params.pairingId,
      senderName: params.senderName ?? this.snapshot.senderName,
    });
  }

  private setReceiverPresence(id: string, name: string | undefined, online: boolean): void {
    const existing = this.receivers.get(id);
    if (!existing) {
      return; // only track paired receivers
    }
    this.receivers.set(id, {
      ...existing,
      name: name ?? existing.name,
      online,
      connected: online ? existing.connected : false,
    });
    this.syncReceivers();
  }

  /* ---------------------------------------------------------- sender */

  /**
   * Sender Allow for a pairing request, with the three separate
   * permission toggles from the approval screen. Pairing alone
   * starts nothing: mic/camera stay off until Start or a later
   * per-request Allow.
   */
  async approvePairing(
    permissions: RemotePermissions = this.snapshot.remotePermissions,
  ): Promise<void> {
    const pending = this.snapshot.pendingPairing;
    if (!pending || !this.api) {
      return;
    }
    await this.api.approvePairing(pending.pairingId, permissions);
    if (pending.receiverId) {
      this.receivers.set(pending.receiverId, {
        deviceId: pending.receiverId,
        name: pending.receiverName,
        online: true,
        connected: this.receivers.get(pending.receiverId)?.connected ?? false,
        accountRole: pending.accountRole,
        permissions,
      });
      this.syncReceivers();
    }
    this.update({
      pendingPairing: null,
      remotePermissions: permissions,
      remoteCameraAllowed: permissions.video || permissions.cameraSwitch,
      notice: 'Receiver paired. Mic and camera are still off.',
    });
  }

  /** Sender Deny for a pairing request (server + local). */
  async denyPairing(): Promise<void> {
    const pending = this.snapshot.pendingPairing;
    this.update({pendingPairing: null, notice: 'Pairing request denied.'});
    if (pending && this.api) {
      await this.api.denyPairing(pending.pairingId).catch(() => undefined);
    }
  }

  rejectPairing(): void {
    void this.denyPairing();
  }

  /**
   * Sender Allow for ONE remote-access (session) request. The
   * toggles on the approval screen are the grant for this request.
   * This explicit Allow is the consent that starts streaming (with
   * the FGS Stop notification); Deny starts nothing.
   */
  async approveSessionRequest(
    permissions: RemotePermissions,
  ): Promise<void> {
    const pending = this.snapshot.pendingSessionRequest;
    if (!pending || !this.api) {
      return;
    }
    if (!permissions.audio && !permissions.video) {
      throw new Error('Allow audio or video, or tap Deny.');
    }
    await this.api.approveSessionRequest(pending.requestId, permissions);
    if (pending.receiverId) {
      const existing = this.receivers.get(pending.receiverId);
      this.receivers.set(pending.receiverId, {
        deviceId: pending.receiverId,
        name: pending.receiverName,
        online: true,
        connected: existing?.connected ?? false,
        accountRole: pending.accountRole,
        permissions,
      });
      this.syncReceivers();
    }
    this.videoDesired = permissions.video;
    if (permissions.video) this.update({cameraFacing: 'rear'});
    if (!permissions.video) this.clearVideoRecoveryTimers();
    this.update({
      pendingSessionRequest: null,
      remotePermissions: permissions,
      remoteCameraAllowed: permissions.video || permissions.cameraSwitch,
      audioEnabled: permissions.audio,
      videoEnabled: permissions.video,
      notice: 'Access allowed for this request.',
    });
    if (this.sessionActive) {
      await this.setSenderAudioEnabled(permissions.audio);
      await this.setSenderVideoEnabled(permissions.video);
      if (pending.receiverId) {
        await this.offerToPeer(pending.receiverId);
      }
    } else {
      await this.startSessionExplicit();
      if (pending.receiverId) {
        await this.offerToPeer(pending.receiverId);
      }
    }
  }

  /** Sender Deny for one remote-access request. Nothing starts. */
  async denySessionRequest(): Promise<void> {
    const pending = this.snapshot.pendingSessionRequest;
    this.update({
      pendingSessionRequest: null,
      notice: 'Access request denied. Nothing was started.',
    });
    if (pending && this.api) {
      await this.api.denySessionRequest(pending.requestId).catch(() => undefined);
    }
  }

  /** Inject a pending request found by polling (missed socket event). */
  setPendingPairing(request: PairingRequest | null): void {
    this.update({pendingPairing: request});
  }
  setPendingSessionRequest(request: RemoteAccessRequest | null): void {
    this.update({pendingSessionRequest: request});
  }

  /** Separate remote audio/video/camera-switch permission toggles. */
  setRemotePermissions(permissions: RemotePermissions): void {
    this.update({
      remotePermissions: permissions,
      remoteCameraAllowed: permissions.video || permissions.cameraSwitch,
    });
    if (!permissions.video) {
      this.videoDesired = false;
      this.clearVideoRecoveryTimers();
      if (this.videoStartedByRemote || this.localStream) {
        void this.stopVideoTrack();
      }
      this.videoStartedByRemote = false;
    }
    if (!permissions.audio && this.sessionActive && this.localStream) {
      asStream(this.localStream)
        .getAudioTracks()
        .forEach(t => (asTrack(t).enabled = false));
    }
    if (
      permissions.audio &&
      this.sessionActive &&
      this.localStream &&
      this.snapshot.audioEnabled &&
      !this.pausedForCall
    ) {
      // Re-allowing audio must undo the enabled=false above, or the
      // track stays silent until something re-ensures it.
      asStream(this.localStream)
        .getAudioTracks()
        .forEach(t => {
          if (asTrack(t).readyState !== 'ended') {
            asTrack(t).enabled = true;
          }
        });
    }
  }

  setRemoteCameraAllowed(allowed: boolean): void {
    this.setRemotePermissions({
      ...this.snapshot.remotePermissions,
      video: allowed,
      cameraSwitch: allowed,
    });
  }

  /** Pre-start desired flags; while live they apply immediately. */
  async setSenderAudioEnabled(enabled: boolean): Promise<void> {
    this.update({audioEnabled: enabled, muted: !enabled || this.pausedForCall});
    if (!this.sessionActive) {
      return;
    }
    if (enabled) {
      const track = await this.ensureAudioTrack();
      if (track) {
        asTrack(track).enabled = true;
      }
    } else {
      await this.releaseLocalAudioTracks();
    }
  }

  async setSenderVideoEnabled(enabled: boolean): Promise<void> {
    this.videoDesired = enabled;
    if (!enabled) this.clearVideoRecoveryTimers();
    this.update({videoEnabled: enabled});
    if (!this.sessionActive) {
      return;
    }
    if (enabled) {
      this.videoStartedByRemote = false;
      const track = await this.ensureVideoTrack(
        'rear',
        this.snapshot.quality,
      );
      if (track) {
        asTrack(track).enabled = true;
      }
    } else {
      await this.stopVideoTrack();
    }
  }

  async setSenderCameraFacing(facing: 'front' | 'rear'): Promise<void> {
    if (!this.sessionActive) {
      this.update({cameraFacing: facing});
      return;
    }
    await this.switchCamera(facing, this.snapshot.quality);
  }

  /**
   * EXPLICIT START. Only from the sender's Start tap + confirmation.
   * Starts the foreground service (persistent Stop notification) before
   * capturing; refuses to capture on Android if that fails.
   */
  async startSessionExplicit(): Promise<void> {
    if (this.snapshot.role !== 'sender' || !this.signaling || !this.api) {
      throw new Error('Connect as sender before starting.');
    }
    if (!this.snapshot.audioEnabled && !this.snapshot.videoEnabled) {
      throw new Error('Turn Audio or Video on before starting.');
    }
    if (this.sessionActive) {
      return;
    }
    const generation = this.generation;
    const wantVideo = this.videoDesired && this.snapshot.videoEnabled;
    this.update({status: 'starting', connectionState: 'CONNECTING', error: null});
    try {
      if (this.snapshot.audioEnabled) {
        if (!(await requestMicrophonePermission())) {
          this.update({connectionState: 'PERMISSION_REQUIRED'});
          throw new Error('Microphone permission was denied.');
        }
      }
      if (wantVideo) {
        if (!(await requestCameraPermission())) {
          this.update({connectionState: 'PERMISSION_REQUIRED'});
          throw new Error('Camera permission was denied.');
        }
      }
      const notificationsGranted = this.settings?.notifications
        ? await requestNotificationPermission()
        : false;
      if (Platform.OS === 'android') {
        const serviceStarted = await ensureMicForegroundService();
        if (!serviceStarted) {
          throw new Error(
            'Could not start the foreground service, so nothing was ' +
              'started. SecureMic never streams without the persistent ' +
              'Stop notification.',
          );
        }
        if (this.snapshot.audioEnabled) {
          await updateMicForegroundService(
            'Quiwe',
            true,
            false,
            Math.max(1, this.receivers.size),
          );
        }
      }
      const facing = 'rear';
      const callState = Platform.OS === 'android'
        ? await getCallState()
        : {inCall: false, mode: 'normal', reason: 'idle'};
      const captureAudio = this.snapshot.audioEnabled && !callState.inCall;
      if (captureAudio) {
        await setSelfAudioActive(true);
      } else {
        await setSelfAudioActive(false);
      }
      let effectiveWantVideo = wantVideo;
      let stream: MediaStream;
      if (captureAudio && effectiveWantVideo) {
        try {
          const combined = await getUserMedia({
            audio: audioConstraints(),
            video: videoConstraints(facing, this.snapshot.quality),
          });
          if (asStream(combined).getVideoTracks().length === 0) {
            asStream(combined).getTracks().forEach(t => asTrack(t).stop());
            throw new Error('No video track');
          }
          stream = combined;
        } catch {
          effectiveWantVideo = false;
          this.videoDesired = false;
          this.clearVideoRecoveryTimers();
          this.update({videoEnabled: false, cameraFacing: null});
          stream = await getUserMedia({
            audio: audioConstraints(),
            video: false,
          });
        }
      } else {
        stream =
          captureAudio || effectiveWantVideo
            ? await getUserMedia({
                audio: captureAudio ? audioConstraints() : false,
                video: effectiveWantVideo
                  ? videoConstraints(facing, this.snapshot.quality)
                  : false,
              })
            : (new (rtc().MediaStream)() as MediaStream);
      }
      if (generation !== this.generation) {
        void setSelfAudioActive(false);
        asStream(stream).getTracks().forEach(t => asTrack(t).stop());
        return;
      }
      asStream(stream).getTracks().forEach(t=>{asTrack(t).enabled=true;});
      if (effectiveWantVideo && asStream(stream).getVideoTracks().length===0)
        throw new Error('Camera gave no video track. Check camera permission on sender.');
      if (captureAudio && asStream(stream).getAudioTracks().length===0)
        throw new Error('Microphone gave no audio track. Check mic permission on sender.');
      this.localStream = stream;
      this.watchLocalVideoMute(stream);
      this.watchLocalAudioTrack(stream);
      this.update({trackDiag: 'sender '+diagOf(stream)});
      await this.api.startSession(this.flags());
      this.sessionActive = true;
      this.pausedForCall = Boolean(callState.inCall && this.snapshot.audioEnabled);
      this.update({
        status: 'live',
        connectionState: 'LIVE',
        pausedForCall: this.pausedForCall,
        muted: !captureAudio,
        syncState: this.pausedForCall ? 'paused_call' : this.effectiveSyncState('synced'),
        cameraFacing: effectiveWantVideo ? facing : this.snapshot.cameraFacing,
        localStreamUrl: asStream(stream).getVideoTracks().length ? asStream(stream).toURL() : null,
        notice: this.pausedForCall
          ? 'Phone call active — stream paused and will auto-resume when call ends.'
          : notificationsGranted
            ? null
            : 'Notifications are off: the Stop notification may be hidden ' +
              'by Android. Use Stop in this app.',
      });
      await updateMicForegroundService(
        `${captureAudio ? 'Microphone' : ''}` +
          `${captureAudio && effectiveWantVideo ? ' + ' : ''}` +
          `${effectiveWantVideo ? 'Camera' : ''} ${this.pausedForCall ? 'paused for call.' : 'live. Tap Stop to end.'}`,
        captureAudio,
        effectiveWantVideo,
        Math.max(1, this.receivers.size),
      );
      this.update({streamState: 'live'});
      if (Platform.OS === 'android' && !this.pausedForCall && (await getCallState()).inCall) {
        await this.pauseForPhoneCall('call');
      }
      for (const receiver of this.receivers.values()) {
        await this.offerToPeer(receiver.deviceId);
      }
    } catch (error) {
      // Keep the FGS alive when paired persistently: Android blocks
      // restarting a mic/camera FGS from background/screen-lock, so
      // stopping it here is what broke the second Play.
      if (!this.persistentAuth) {
      await stopMicForegroundService();
    } else {
      await updateMicForegroundService(
        'Connected in background · ready for Receiver',
        true,
        false,
        this.receivers.size,
      );
    }
      void setSelfAudioActive(false);
      this.pausedForCall = false;
      this.localStream &&
        asStream(this.localStream).getTracks().forEach(t => asTrack(t).stop());
      this.localStream = null;
      const message = error instanceof Error ? error.message : 'Could not start.';
      this.update({
        status: 'error',
        connectionState:
          this.snapshot.connectionState === 'PERMISSION_REQUIRED'
            ? 'PERMISSION_REQUIRED'
            : 'ONLINE',
        error: message,
      });
      throw error;
    }
  }

  /** Immediate stop: tracks off first, then tell the server. */
  async stopSessionExplicit(reason?: string): Promise<void> {
    const wasActive = this.sessionActive;
    this.sessionActive = false;
    this.videoDesired = false;
    this.clearVideoRecoveryTimers();
    this.videoStartedByRemote = false;
    this.clearBufferTimers();
    this.bufferingInFlight = false;
    this.pausedForCall = false;
    void setSelfAudioActive(false);
    void stopAudioBuffering();
    void clearBufferedSegments();
    void stopBufferedPlayback();
    this.incomingBufferChunks.clear();
    this.update({
      bufferingActive: false,
      bufferedSegmentsCount: 0,
      bufferNotice: null,
      pausedForCall: false,
    });
    this.localStream &&
      asStream(this.localStream).getTracks().forEach(t => asTrack(t).stop());
    this.localStream = null;
    await stopConcurrentCameras();
    for (const id of [...this.peers.keys()]) {
      this.closePeer(id);
    }
    // Persistent pairing: FGS stays (Connected) so receiver Play can
    // restart capture from background/screen-lock. Revoke clears
    // persistentAuth first, so Revoke still stops the service.
    if (!this.persistentAuth) {
      await stopMicForegroundService();
    } else {
      await updateMicForegroundService(
        'Connected in background · ready for Receiver',
        true,
        false,
        this.receivers.size,
      );
    }
    if (wasActive && this.api) {
      try {
        await this.api.stopSession({
          remoteCameraAllowed: this.snapshot.remoteCameraAllowed,
          audioEnabled: false,
          videoEnabled: false,
          permissions: this.snapshot.remotePermissions,
        });
      } catch {
        // Local stop already happened; server state reconciles on status.
      }
    }
    if (this.snapshot.role === 'sender') {
      this.update({
        status: 'paired',
        connectionState: this.signaling?.connected ? 'ONLINE' : 'DISCONNECTED',
        localStreamUrl: null,
        cameraFacing: null,
        notice: reason ?? 'Stopped. Microphone and camera are off.',
      });
      this.syncReceivers();
    }
  }

  /** Immediate revoke: close the peer now, then DELETE on the server. */
  async revokeReceiver(deviceId: string): Promise<void> {
    this.closePeer(deviceId);
    this.receivers.delete(deviceId);
    this.syncReceivers();
    if (this.api) {
      await this.api.revokePairedReceiver(deviceId);
    }
    this.update({notice: 'Receiver revoked and disconnected.'});
  }

  private effectiveSyncState(fallback: SyncState): SyncState {
    if (this.pausedForCall) return 'paused_call';
    if (this.bufferingInFlight) return 'buffering';
    return fallback;
  }

  private hasHealthyLocalVideoTrack(): boolean {
    if (!this.localStream) return false;
    const t = asStream(this.localStream).getVideoTracks()[0];
    return Boolean(t && !asTrack(t).muted && asTrack(t).readyState !== 'ended');
  }

  /** Sender camera muted/ended (e.g. preempted by another camera app):
   * restart capture and renegotiate once camera becomes free. */
  private clearVideoRecoveryTimers(): void {
    for (const [key, timer] of [...this.mutedRecoveryTimers]) {
      if (key === 'sender-local') {
        clearTimeout(timer);
        this.mutedRecoveryTimers.delete(key);
      }
    }
  }

  private watchLocalVideoMute(stream: MediaStream): void {
    const track = asStream(stream).getVideoTracks()[0];
    if (!track) return;
    const tr = asTrack(track);
    const armRecovery = () => {
      tr.enabled = true;
      const key = 'sender-local';
      if (this.mutedRecoveryTimers.has(key)) return;
      const timer = setTimeout(() => {
        this.mutedRecoveryTimers.delete(key);
        if (!this.videoDesired || !this.sessionActive || !this.localStream ||
            this.localStream !== stream ||
            (!tr.muted && tr.readyState !== 'ended')) return;
        void this.recoverMediaIfNeeded();
      }, 3000);
      this.mutedRecoveryTimers.set(key, timer);
    };
    tr.onmute = armRecovery;
    tr.onended = armRecovery;
    tr.onunmute = () => {
      tr.enabled = true;
      this.update({trackDiag: 'sender ' + diagOf(stream)});
    };
  }

  private watchLocalAudioTrack(stream: MediaStream): void {
    const track = asStream(stream).getAudioTracks()[0];
    if (!track) return;
    const tr = asTrack(track);
    tr.onended = () => {
      if (!this.sessionActive || this.pausedForCall || !this.snapshot.audioEnabled) {
        return;
      }
      if (this.localStream === stream) {
        asStream(stream).removeTrack(track);
        void this.ensureAudioTrack();
      }
    };
  }

  private async releaseLocalAudioTracks(): Promise<void> {
    await setSelfAudioActive(false);
    if (!this.localStream) return;
    for (const track of asStream(this.localStream).getAudioTracks()) {
      asTrack(track).onended = null;
      asTrack(track).stop();
      asStream(this.localStream).removeTrack(track);
      for (const pc of this.peers.values()) {
        for (const sender of asPeer(pc).getSenders()) {
          if (sender.track === track) {
            await sender.replaceTrack(null).catch(() => undefined);
          }
        }
      }
    }
  }

  private async attachAndBroadcastAudioTrack(track: MediaStreamTrack): Promise<void> {
    if (!this.localStream) return;
    asStream(this.localStream).addTrack(track);
    this.watchLocalAudioTrack(this.localStream);
    for (const [peerId, pc] of this.peers) {
      await this.attachTrackToPeer(pc, track);
      await this.offerToPeer(peerId).catch(() => undefined);
    }
  }

  private async recoverLocalVideoIfNeeded(): Promise<void> {
    if (AppState.currentState !== 'active') return;
    if (this.videoDesired && this.snapshot.videoEnabled && !this.hasHealthyLocalVideoTrack() && this.localStream) {
      const facing = this.snapshot.cameraFacing === 'front' ? 'front' : 'rear';
      const fresh = await this.ensureVideoTrack(facing, this.snapshot.quality).catch(() => null);
      if (fresh) {
        asTrack(fresh).enabled = true;
        this.watchLocalVideoMute(this.localStream);
        for (const id of this.peers.keys()) {
          await this.offerToPeer(id).catch(() => undefined);
        }
      }
    }
  }

  async recoverMediaIfNeeded(): Promise<void> {
    if (this.snapshot.role !== 'sender' || !this.sessionActive || this.pausedForCall) {
      return;
    }
    if (this.snapshot.audioEnabled && !this.bufferingInFlight) {
      const hasLiveAudio = this.localStream
        ? asStream(this.localStream).getAudioTracks().some(t => asTrack(t).readyState !== 'ended')
        : false;
      if (!hasLiveAudio) {
        if (this.hasConnectedPeer() || this.signaling?.connected) {
          await this.ensureAudioTrack().catch(() => null);
        } else {
          this.scheduleLocalAudioBuffer();
        }
      }
    }
    await this.recoverLocalVideoIfNeeded();
  }

  private async pauseForPhoneCall(_reason = 'call'): Promise<void> {
    if (this.snapshot.role !== 'sender') return;
    if (this.pausedForCall && !this.bufferingInFlight) return;
    this.clearBufferTimers();
    if (this.bufferingInFlight) {
      this.bufferingInFlight = false;
      await stopAudioBuffering();
    }
    await this.releaseLocalAudioTracks();
    this.pausedForCall = true;
    this.update({
      pausedForCall: true,
      bufferingActive: false,
      muted: true,
      syncState: 'paused_call',
      notice: 'Paused for phone call — will auto-resume when call ends.',
    });
    if (this.sessionActive) {
      await updateMicForegroundService(
        'Paused during phone call · will auto-resume',
        false,
        this.snapshot.videoEnabled && this.hasHealthyLocalVideoTrack(),
        Math.max(1, this.receivers.size),
      );
    }
    this.signaling?.sendHeartbeat();
  }

  private async resumeFromPhoneCall(): Promise<void> {
    if (this.snapshot.role !== 'sender' || !this.pausedForCall) return;
    if (Platform.OS === 'android') {
      const state = await getCallState();
      if (state.inCall) return;
    }
    this.pausedForCall = false;
    if (!this.sessionActive) {
      this.update({
        pausedForCall: false,
        syncState: this.effectiveSyncState(this.signaling?.connected ? 'synced' : 'offline'),
        notice: null,
      });
      this.signaling?.sendHeartbeat();
      return;
    }
    let audioRestored = false;
    if (this.snapshot.audioEnabled) {
      const track = await this.ensureAudioTrack().catch(() => null);
      audioRestored = Boolean(track);
      if (!this.hasConnectedPeer()) {
        this.scheduleLocalAudioBuffer();
      }
    }
    await this.recoverLocalVideoIfNeeded();
    const camLive = this.snapshot.videoEnabled && this.hasHealthyLocalVideoTrack();
    this.update({
      pausedForCall: false,
      muted: !this.snapshot.audioEnabled || !audioRestored,
      syncState: this.effectiveSyncState(this.signaling?.connected ? 'synced' : 'offline'),
      notice: audioRestored
        ? '● Call ended — stream resumed automatically.'
        : 'Call ended — stream restored.',
    });
    await updateMicForegroundService(
      `${this.snapshot.audioEnabled ? 'Microphone' : ''}` +
        `${this.snapshot.audioEnabled && camLive ? ' + ' : ''}` +
        `${camLive ? 'Camera' : ''} live. Tap Stop to end.`,
      this.snapshot.audioEnabled && audioRestored,
      camLive,
      Math.max(1, this.receivers.size),
    );
    this.signaling?.sendHeartbeat();
  }

  private async ensureAudioTrack(): Promise<MediaStreamTrack | null> {
    if (!this.localStream) {
      return null;
    }
    if (this.pausedForCall) {
      return null;
    }
    if (Platform.OS === 'android') {
      const callState = await getCallState();
      if (callState.inCall) {
        await this.pauseForPhoneCall(callState.reason);
        return null;
      }
    }
    const existing = asStream(this.localStream).getAudioTracks()[0];
    if (existing && asTrack(existing).readyState !== 'ended') {
      // A previous AUDIO_OFF / setRemotePermissions(audio:false) may
      // have left this track enabled=false. Returning it as-is gave
      // silent audio (Play Video / Play Audio with no sound), so
      // always re-enable before returning. pausedForCall already
      // returned null above, so this never unmutes a phone call.
      asTrack(existing).enabled = true;
      await setSelfAudioActive(true);
      this.update({audioEnabled: true, muted: false});
      return existing;
    }
    if (existing) {
      asStream(this.localStream).removeTrack(existing);
    }
    if (!(await requestMicrophonePermission())) {
      this.update({connectionState: 'PERMISSION_REQUIRED', error: 'Microphone permission was denied.'});
      return null;
    }
    await setSelfAudioActive(true);
    const stream = await getUserMedia({audio: audioConstraints(), video: false}).catch(async err => {
      await setSelfAudioActive(false);
      throw err;
    });
    const track = asStream(stream).getAudioTracks()[0];
    if (!track) {
      await setSelfAudioActive(false);
      return null;
    }
    asTrack(track).enabled = true;
    await this.attachAndBroadcastAudioTrack(track);
    this.update({audioEnabled: true, muted: false});
    return track;
  }

  private async ensureVideoTrack(
    facing: 'front' | 'rear',
    quality: VideoQuality,
  ): Promise<MediaStreamTrack | null> {
    if (!this.videoDesired) {
      return null; // audio-only: camera must never be acquired
    }
    if (!this.localStream) {
      return null;
    }
    const existing = asStream(this.localStream).getVideoTracks()[0];
    if (existing && this.snapshot.cameraFacing !== facing &&
        asTrack(existing).readyState !== 'ended') {
      const ok = await this.switchCamera(facing, quality);
      return ok ? asStream(this.localStream).getVideoTracks()[0] ?? null : null;
    }
    if (existing && !asTrack(existing).muted &&
        asTrack(existing).readyState !== 'ended') {
      asTrack(existing).enabled = true;
      await this.applyQuality(existing, quality);
      return existing;
    }
    if (existing) {
      // Muted/ended camera track = black video at receiver. Drop it
      // and reacquire below; publishTrack renegotiates.
      asTrack(existing).stop();
      asStream(this.localStream).removeTrack(existing);
      for (const pc of this.peers.values()) {
        for (const sender of asPeer(pc).getSenders()) {
          if (sender.track === existing) {
            await sender.replaceTrack(null).catch(() => undefined);
          }
        }
      }
    }
    if (!(await requestCameraPermission())) {
      this.update({connectionState: 'PERMISSION_REQUIRED', error: 'Camera permission was denied.'});
      return null;
    }
    const stream = await getUserMedia({
      audio: false,
      video: videoConstraints(facing, quality),
    });
    const track = asStream(stream).getVideoTracks()[0];
    if (!track) {
      return null;
    }
    if (!this.videoDesired || !this.localStream) {
      asTrack(track).stop();
      return null;
    }
    asStream(this.localStream).addTrack(track);
    await this.publishTrack(track);
    this.update({
      videoEnabled: true,
      cameraFacing: facing,
      quality,
      localStreamUrl: asStream(this.localStream).toURL(),
    });
    return track;
  }

  private async applyQuality(track: MediaStreamTrack, quality: VideoQuality): Promise<void> {
    const preset = VIDEO_QUALITY_PRESETS[quality];
    try {
      await asTrack(track).applyConstraints?.({
        width: {ideal: preset.width},
        height: {ideal: preset.height},
        frameRate: {ideal: preset.frameRate, max: preset.frameRate},
      });
    } catch {
      // Device may not support the preset; keep current track.
    }
    this.update({quality});
  }

  /**
   * Attach a track reusing the existing transceiver of the same kind.
   * stopVideoTrack/releaseLocalAudioTracks replaceTrack(null), which
   * keeps the m-line; addTrack afterwards created a NEW m-line, so a
   * renegotiation offer's m-line order/count no longer matched the
   * previous answer and the browser rejected it ("order of m-lines
   * in subsequent offer doesn't match"). Reuse keeps order stable:
   * audio first, video second, always.
   */
  private async attachTrackToPeer(
    pc: RTCPeerConnection,
    track: MediaStreamTrack,
  ): Promise<void> {
    if (!this.localStream) return;
    const peer = asPeer(pc);
    const kind = asTrack(track).kind;
    const transceivers = peer.getTransceivers?.() ?? [];
    const byKind = transceivers.find(
      t => t.receiver?.track && asTrack(t.receiver.track).kind === kind,
    );
    if (byKind) {
      if (byKind.sender.track !== track) {
        await byKind.sender.replaceTrack(track).catch(() => undefined);
      }
      return;
    }
    const senders = peer.getSenders();
    const sameKind = senders.find(
      sd => sd.track && asTrack(sd.track).kind === kind,
    );
    if (sameKind) {
      if (sameKind.track !== track) {
        await sameKind.replaceTrack(track).catch(() => undefined);
      }
      return;
    }
    if (senders.some(sd => sd.track === track)) return;
    peer.addTrack(track, this.localStream);
  }

  private async publishTrack(track: MediaStreamTrack): Promise<void> {
    if (!this.localStream) {
      return;
    }
    for (const [deviceId, pc] of this.peers) {
      await this.attachTrackToPeer(pc, track);
      await this.offerToPeer(deviceId);
    }
  }

  private async stopVideoTrack(): Promise<void> {
    if (!this.localStream) {
      return;
    }
    this.clearVideoRecoveryTimers();
    for (const track of asStream(this.localStream).getVideoTracks()) {
      asTrack(track).onmute = null;
      asTrack(track).onended = null;
      asTrack(track).onunmute = null;
      asTrack(track).enabled = false;
      asTrack(track).stop();
      asStream(this.localStream).removeTrack(track);
      for (const pc of this.peers.values()) {
        for (const sender of asPeer(pc).getSenders()) {
          if (sender.track === track) {
            await sender.replaceTrack(null).catch(() => undefined);
          }
        }
      }
    }
    await stopConcurrentCameras().catch(() => undefined);
    this.update({videoEnabled: false, cameraFacing: null, localStreamUrl: null});
  }

  private switchCamera(
    facing: 'front' | 'rear',
    quality: VideoQuality,
  ): Promise<boolean> {
    // Serialized: rapid Front/Rear taps queue instead of racing two
    // camera opens (a black-frame cause).
    const run = async () => {
      this.cameraSwitchInProgress = true;
      try {
        return await this.switchCameraInner(facing, quality);
      } finally {
        this.cameraSwitchInProgress = false;
      }
    };
    const result = this.cameraSwitchQueue.then(run, run);
    this.cameraSwitchQueue = result.catch(() => undefined);
    return result;
  }

  private async switchCameraInner(
    facing: 'front' | 'rear',
    quality: VideoQuality,
  ): Promise<boolean> {
    if (!this.videoDesired || !this.localStream) {
      return false;
    }
    const current = asStream(this.localStream).getVideoTracks()[0];
    if (current && this.snapshot.cameraFacing === facing &&
        !asTrack(current).muted && asTrack(current).readyState !== 'ended') {
      await this.applyQuality(current, quality);
      asTrack(current).enabled = true;
      return true;
    }
    if (!(await requestCameraPermission())) {
      this.update({connectionState: 'PERMISSION_REQUIRED'});
      return false;
    }
    // Stop the old camera FIRST: many Android phones return a black /
    // muted track when a second camera opens while the first is live.
    if (current) {
      asTrack(current).stop();
      asStream(this.localStream).removeTrack(current);
    }
    let next: MediaStreamTrack | null = null;
    for (let attempt = 0; attempt < 2 && !next; attempt++) {
      try {
        const stream = await getUserMedia({
          audio: false,
          video: videoConstraints(facing, quality),
        });
        next = asStream(stream).getVideoTracks()[0] ?? null;
        if (next && asTrack(next).readyState === 'ended') next = null;
      } catch {
        next = null;
      }
      if (!next) await new Promise(r => setTimeout(r, 350));
    }
    if (!next && facing === 'front') {
      // Front failed: rear fallback is fine. Rear must NEVER fall
      // back to front (pop-up selfie) — rear-only retry above already ran.
      const fallback = 'rear';
      try {
        const stream = await getUserMedia({
          audio: false, video: videoConstraints(fallback, quality),
        });
        next = asStream(stream).getVideoTracks()[0] ?? null;
        if (next) facing = fallback;
      } catch { /* handled below */ }
    }
    if (!next || !this.localStream) {
      this.update({error: 'Camera switch failed. Tap Front/Rear again.'});
      return false;
    }
    if (!this.videoDesired) {
      asTrack(next).stop();
      return false;
    }
    asTrack(next).enabled = true;
    asStream(this.localStream).addTrack(next);
    // Replace on EVERY video sender (not only track===current: after a
    // previous switch the sender track reference can differ), add when
    // a peer has no video sender, then renegotiate so the receiver
    // re-renders instead of holding the old black frame.
    for (const [deviceId, pc] of this.peers) {
      await this.attachTrackToPeer(pc, next);
      await this.offerToPeer(deviceId).catch(() => undefined);
    }
    this.watchLocalVideoMute(this.localStream);
    this.update({
      cameraFacing: facing,
      videoEnabled: true,
      quality,
      error: null,
      localStreamUrl: asStream(this.localStream).toURL(),
      trackDiag: 'sender ' + diagOf(this.localStream),
    });
    return true;
  }

  /* ------------------------------------------- remote control (sender) */

  /**
   * Validates and applies a receiver control command. Rejected unless:
   * sender is paired with the peer, a session is active (explicitly
   * started), the envelope is fresh/non-replayed, and — for anything
   * that turns a sensor ON or moves the camera — the sender's
   * allow-remote-camera toggle is ON. AUDIO_OFF/VIDEO_OFF (sensor-off)
   * are always honoured for a paired peer in an active session.
   */
  private handleControl(
    payload: ControlPayload,
    prevalidated: boolean,
  ): Promise<void> {
    // Serialized: VIDEO_OFF + AUDIO_ON (Play Audio) must never race a
    // VIDEO_ON / camera switch still in flight.
    const run = () => this.handleControlNow(payload, prevalidated);
    const result = this.controlQueue.then(run, run);
    this.controlQueue = result.catch(() => undefined);
    return result;
  }

  private async handleControlNow(
    payload: ControlPayload,
    prevalidated: boolean,
  ): Promise<void> {
    const from = payload.from;
    const command = payload.command;
    const reject = (message: string) => {
      this.sendControlResult(from, command, false, message);
    };
    if (!CONTROL_COMMANDS.includes(command)) {
      return;
    }
    if (!prevalidated && !validateEnvelope(payload)) {
      return; // replay/stale: silent drop
    }
    if (!this.receivers.has(from)) {
      reject('Not a paired receiver.');
      return;
    }
    if (!this.sessionActive || !this.localStream) {
      // One-time Allow already given: a Play control auto-starts the
      // stream (previously it was rejected 'No active session' and
      // Play silently did nothing).
      if (this.persistentAuth && (command === 'AUDIO_ON' || command === 'VIDEO_ON')) {
        try {
          this.videoDesired = command === 'VIDEO_ON';
          if (!this.videoDesired) this.clearVideoRecoveryTimers();
          this.update({
            audioEnabled: true,
            videoEnabled: command === 'VIDEO_ON',
            remotePermissions: command === 'VIDEO_ON'
              ? {...ALL_PERMISSIONS}
              : {audio: true, video: false, cameraSwitch: false},
            remoteCameraAllowed: command === 'VIDEO_ON',
            cameraFacing: command === 'VIDEO_ON' ? 'rear' : null,
          });
          await this.startSessionExplicit();
          await this.offerToPeer(from);
          this.sendControlResult(from, command, true);
        } catch (err) {
          reject(err instanceof Error ? err.message : 'Could not start stream.');
        }
        return;
      }
      reject('No active session on the sender.');
      return;
    }
    // Separate permissions, intersected: pairing grant and this
    // request's grant. Sensor-OFF commands are always honoured.
    const granted = intersectPermissions(
      this.receivers.get(from)?.permissions ?? {...ALL_PERMISSIONS},
      this.snapshot.remotePermissions,
    );
    if (command === 'AUDIO_ON' && !granted.audio) {
      reject('Audio permission was not allowed by the sender.');
      return;
    }
    if (command === 'VIDEO_ON' && !granted.video) {
      reject('Video permission was not allowed by the sender.');
      return;
    }
    if (command.startsWith('CAMERA_') && !granted.cameraSwitch) {
      reject('Camera-switch permission was not allowed by the sender.');
      return;
    }
    if (command.startsWith('CAMERA_') && !granted.video) {
      reject('Video permission was not allowed by the sender.');
      return;
    }
    const quality = payload.quality ?? this.snapshot.quality;
    try {
      switch (command) {
        case 'AUDIO_ON': {
          // Play Audio = mic ONLY. Release any camera left over from a
          // previous video session before starting audio, so the
          // pop-up selfie camera retracts and never rises for audio.
          this.videoDesired = false;
          this.videoStartedByRemote = false;
          this.clearVideoRecoveryTimers();
          await this.stopVideoTrack();
          const track = await this.ensureAudioTrack();
          if (track) {
            asTrack(track).enabled = true;
          }
          this.update({audioEnabled: true, muted: !track || this.pausedForCall});
          break;
        }
        case 'AUDIO_OFF':
          await this.releaseLocalAudioTracks();
          this.update({audioEnabled: false, muted: true});
          break;
        case 'VIDEO_ON': {
          // Play Video = video + AUDIO. Previously this ensured only
          // the camera: if audioEnabled was false or the mic track
          // had been disabled (prior AUDIO_OFF / permission toggle),
          // Play Video streamed silent video. Restore audio too
          // (unless paused for a phone call, or audio permission was
          // not granted at all). Video first, then audio, so a
          // re-added mic track's offer already includes the camera.
          this.videoDesired = true;
          this.videoStartedByRemote = true;
          const facing = 'rear';
          const track = await this.ensureVideoTrack(facing, quality);
          if (track) {
            asTrack(track).enabled = true;
          }
          if (granted.audio && !this.pausedForCall) {
            const audioTrack = await this.ensureAudioTrack();
            if (audioTrack) {
              asTrack(audioTrack).enabled = true;
            }
            this.update({
              audioEnabled: true,
              muted: !audioTrack || this.pausedForCall,
              videoEnabled: true,
            });
          } else {
            this.update({videoEnabled: true});
          }
          break;
        }
        case 'VIDEO_OFF':
          this.videoDesired = false;
          this.videoStartedByRemote = false;
          this.clearVideoRecoveryTimers();
          await this.stopVideoTrack();
          break;
        case 'CAMERA_FRONT':
        case 'CAMERA_BACK': {
          this.videoDesired = true;
          this.videoStartedByRemote = true;
          await this.switchCamera(
            command === 'CAMERA_FRONT' ? 'front' : 'rear',
            quality,
          );
          break;
        }
        case 'CAMERA_BOTH': {
          const supported = await isConcurrentCameraSupported();
          if (!supported) {
            // Never fake a second feed.
            this.update({error: CAMERA_BOTH_UNSUPPORTED_MESSAGE});
            reject(CAMERA_BOTH_UNSUPPORTED_MESSAGE);
            return;
          }
          // A native module claims support, but publishing two native
          // tracks needs its WebRTC integration, which is not in this
          // JS build. Report unsupported rather than fake it.
          this.update({error: CAMERA_BOTH_UNSUPPORTED_MESSAGE});
          reject(CAMERA_BOTH_UNSUPPORTED_MESSAGE);
          return;
        }
      }
      this.sendControlResult(from, command, true);
    } catch (error) {
      reject(error instanceof Error ? error.message : 'Command failed.');
    }
  }

  private sendControlResult(
    to: string,
    command: ControlCommand,
    ok: boolean,
    message?: string,
  ): void {
    const payload = {
      type: 'control_result',
      from: this.credentials?.deviceId,
      to,
      command,
      ok,
      message,
      cameraFacing: this.snapshot.cameraFacing,
      audioEnabled: this.snapshot.audioEnabled,
      videoEnabled: this.snapshot.videoEnabled,
      ...makeEnvelope(),
    };
    const channel = this.channels.get(to);
    if (channel && channel.readyState === 'open') {
      channel.send(JSON.stringify(payload));
    } else {
      const event =
        command === 'AUDIO_ON' || command === 'AUDIO_OFF'
          ? 'audio_control'
          : 'camera_control';
      this.signaling?.sendControlResult(event, payload);
    }
  }

  /* -------------------------------------------------------- receiver */

  /** Independent receiver Audio ON/OFF (explicit tap, permission-gated). */
  async setReceiverAudioOn(on: boolean): Promise<void> {
    if (on && !this.snapshot.grantedPermissions.audio) {
      this.update({error: 'Audio permission was not allowed for this sender.'});
      return;
    }
    this.update({
      receiverAudioOn: on,
      listening: on || this.snapshot.receiverVideoOn,
      status: on || this.snapshot.receiverVideoOn ? 'listening' : 'paired',
      connectionState:
        on || this.snapshot.receiverVideoOn ? 'LIVE' : 'ONLINE',
      error: null,
    });
    if (on) {
      safeInCallStart(true); this.update({speakerOn:true});
      this.remoteStream &&
        asStream(this.remoteStream)
          .getAudioTracks()
          .forEach(t => (asTrack(t).enabled = true));
      await this.answerPendingOffer();
    } else {
      this.remoteStream &&
        asStream(this.remoteStream)
          .getAudioTracks()
          .forEach(t => (asTrack(t).enabled = false));
      if (!this.snapshot.receiverVideoOn) {
        safeInCallStop();
      }
    }
    this.sendCommand(on ? 'AUDIO_ON' : 'AUDIO_OFF');
  }

  /** Independent receiver Video ON/OFF (explicit tap, permission-gated). */
  async setReceiverVideoOn(on: boolean): Promise<void> {
    if (on && !this.snapshot.grantedPermissions.video) {
      this.update({error: 'Video permission was not allowed for this sender.'});
      return;
    }
    this.update({
      receiverVideoOn: on,
      listening: on || this.snapshot.receiverAudioOn,
      status: on || this.snapshot.receiverAudioOn ? 'listening' : 'paired',
      connectionState:
        on || this.snapshot.receiverAudioOn ? 'LIVE' : 'ONLINE',
      error: null,
    });
    this.remoteStream &&
      asStream(this.remoteStream)
        .getVideoTracks()
        .forEach(t => (asTrack(t).enabled = on));
    if (on) {
      await this.answerPendingOffer();
    }
    this.sendCommand(on ? 'VIDEO_ON' : 'VIDEO_OFF', this.snapshot.quality);
  }

  sendCameraCommand(facing: CameraFacing): void {
    if (!this.snapshot.grantedPermissions.cameraSwitch) {
      this.update({
        error: 'Camera-switch permission was not allowed for this sender.',
      });
      return;
    }
    if (!this.snapshot.grantedPermissions.video) {
      this.update({error: 'Video permission was not allowed for this sender.'});
      return;
    }
    if (!this.snapshot.receiverVideoOn) {
      void this.setReceiverVideoOn(true);
    }
    const command: ControlCommand =
      facing === 'front'
        ? 'CAMERA_FRONT'
        : facing === 'rear'
          ? 'CAMERA_BACK'
          : 'CAMERA_BOTH';
    this.update({error: null});
    this.sendCommand(command, this.snapshot.quality);
  }

  setQuality(quality: VideoQuality): void {
    this.update({quality});
    if (this.snapshot.receiverVideoOn) {
      this.sendCommand('VIDEO_ON', quality);
    }
  }

  setSpeakerOn(speakerOn: boolean): void {
    this.update({speakerOn});
    if (this.snapshot.receiverAudioOn) {
      safeInCallSpeaker(speakerOn);
    }
  }

  /** Data channel first; socket camera_control/audio_control fallback. */
  private sendCommand(command: ControlCommand, quality?: VideoQuality): void {
    const from = this.credentials?.deviceId ?? '';
    const to = this.senderDeviceId ?? undefined;
    const payload = {
      type: 'control',
      command,
      quality,
      from,
      to,
      sessionId: this.snapshot.sessionId ?? undefined,
      ...makeEnvelope(),
    };
    const channel = to ? this.channels.get(to) : undefined;
    if (channel && channel.readyState === 'open') {
      channel.send(JSON.stringify(payload));
      return;
    }
    if (command === 'AUDIO_ON' || command === 'AUDIO_OFF') {
      this.signaling?.sendAudioControl({...payload, command});
    } else {
      this.signaling?.sendCameraControl({...payload, command});
    }
  }

  private async answerPendingOffer(): Promise<void> {
    if (this.pendingOffer) {
      const offer = this.pendingOffer;
      this.pendingOffer = null;
      await this.answerOffer(offer);
    }
  }

  private answerOffer(payload: SdpPayload): Promise<void> {
    // Serialize per peer: duplicate offers (start loop + approve +
    // control + reconnect) must never interleave setRemote/answer.
    return this.enqueueSignaling(payload.from, () => this.answerOfferNow(payload));
  }

  private async answerOfferNow(payload: SdpPayload): Promise<void> {
    if (!this.signaling) {
      return;
    }
    if (!payload.sdp) {
      this.update({streamState: 'error',
        error: 'Connection problem. Tap Stop, then try again.'});
      return;
    }
    let pc = this.peers.get(payload.from);
    const existingState = pc ? asPeer(pc).signalingState : undefined;
    // Exact duplicate of the offer we already answered, peer stable:
    // ignore silently instead of createAnswer-in-stable error.
    if (pc && this.lastAnsweredOfferSdp.get(payload.from) === payload.sdp &&
        (existingState === 'stable' || existingState === undefined) &&
        asPeer(pc).connectionState !== 'closed' &&
        asPeer(pc).connectionState !== 'failed') {
      return;
    }
    // Peer stuck mid-negotiation / dead: recreate cleanly (new session).
    if (pc && (existingState === 'have-local-offer' ||
               existingState === 'closed' ||
               asPeer(pc).connectionState === 'closed' ||
               asPeer(pc).connectionState === 'failed')) {
      this.closePeer(payload.from);
      pc = undefined;
    }
    this.update({streamState: 'connecting', error: null,
      notice: 'Connecting\u2026 answering sender.'});
    if (!pc) {
      pc = this.createPeerConnection(payload.from);
    }
    const peer = asPeer(pc);
    peer.ontrack = event => {
      // rn-webrtc: event.streams can be empty; build stream from track.
      let stream: MediaStream = event.streams[0] as MediaStream;
      if (!stream) {
        stream = (this.remoteStream ?? new (rtc().MediaStream)()) as MediaStream;
        const exists = asStream(stream).getTracks().some(t=>asTrack(t).id===asTrack(event.track).id);
        if (!exists) asStream(stream).addTrack(event.track);
      }
      this.remoteStream = stream;
      const apply=()=>{
        asStream(stream).getAudioTracks().forEach(t=>{asTrack(t).enabled=true;});
        asStream(stream).getVideoTracks().forEach(t=>{asTrack(t).enabled=true;});
        this.update({remoteStreamUrl: asStream(stream).toURL(),
          trackDiag: 'receiver '+diagOf(stream)});
        this.scheduleMutedVideoRecovery(payload.from, stream);
      };
      const tr=asTrack(event.track);
      tr.onmute=apply; tr.onunmute=apply; tr.onended=apply;
      apply();
      safeInCallStart(true);
      this.update({streamState:'live', connectionState:'LIVE',
        receiverAudioOn:true, listening:true,
        receiverVideoOn: this.snapshot.receiverVideoOn || asStream(stream).getVideoTracks().length>0,
        notice:'\u25cf Live \u2014 stream connected.'});
    };
    await peer.setRemoteDescription(
      new (rtc().RTCSessionDescription)({type: 'offer', sdp: payload.sdp}),
    );
    this.remoteDescriptionSet.add(payload.from);
    await this.flushQueuedIce(payload.from);
    // Only answer in have-remote-offer; anything else is a duplicate
    // or superseded offer \u2014 ignore, never surface InvalidStateError.
    if (peer.signalingState && peer.signalingState !== 'have-remote-offer') {
      return;
    }
    const answer = await peer.createAnswer();
    const sdp = capVideoBitrate(preferOpus(answer.sdp ?? '', this.settings?.audioQuality));
    await peer.setLocalDescription(
      new (rtc().RTCSessionDescription)({type: 'answer', sdp}),
    );
    this.lastAnsweredOfferSdp.set(payload.from, payload.sdp);
    this.signaling.sendAnswer({
      sessionId: this.snapshot.sessionId ?? undefined,
      from: this.credentials?.deviceId ?? '',
      to: payload.from,
      sdp,
    });
  }

  /** Video track live but muted (black) >3s: ask sender to restart
   * capture via VIDEO_ON control; sender reacquires + renegotiates. */
  private scheduleMutedVideoRecovery(deviceId: string, stream: MediaStream): void {
    const video = asStream(stream).getVideoTracks()[0];
    if (!video || !asTrack(video).muted || !this.snapshot.receiverVideoOn) {
      const t = this.mutedRecoveryTimers.get(deviceId);
      if (t) { clearTimeout(t); this.mutedRecoveryTimers.delete(deviceId); }
      return;
    }
    if (this.mutedRecoveryTimers.has(deviceId)) return;
    const timer = setTimeout(() => {
      this.mutedRecoveryTimers.delete(deviceId);
      const v = this.remoteStream
        ? asStream(this.remoteStream).getVideoTracks()[0] : undefined;
      if (v && asTrack(v).muted && this.snapshot.receiverVideoOn) {
        this.update({notice: 'Video is black \u2014 restarting sender camera\u2026'});
        this.sendCommand('VIDEO_ON', this.snapshot.quality);
      }
    }, 3000);
    this.mutedRecoveryTimers.set(deviceId, timer);
  }

  /* ---------------------------------------------------------- shared */

  private offerToPeer(deviceId: string, iceRestart = false): Promise<void> {
    return this.enqueueSignaling(deviceId, () => this.offerToPeerNow(deviceId, iceRestart));
  }

  private async offerToPeerNow(deviceId: string, iceRestart = false): Promise<void> {
    if (!this.localStream || !this.signaling) {
      return;
    }
    const existingPc = this.peers.get(deviceId);
    if (existingPc) {
      const peerState = asPeer(existingPc).connectionState;
      if (peerState === 'closed' || peerState === 'failed') {
        this.closePeer(deviceId);
      } else if (!iceRestart) {
        const st = asPeer(existingPc).signalingState;
        // Offer already outstanding or negotiation in flight: a second
        // createOffer/setLocalDescription is what produced duplicate
        // offers at the receiver. Renegotiation re-enters via queue
        // after the answer lands (state back to stable).
        if (st === 'have-local-offer' || st === 'have-remote-offer') {
          this.pendingReoffer.add(deviceId);
          return;
        }
      }
    }
    /* Stable m-line order: audio first, video second, always —
       localStream track order changes when a track is stopped and
       re-acquired, and a reordered renegotiation offer is rejected
       by the browser. */
    const orderedTracks = [
      ...asStream(this.localStream).getAudioTracks(),
      ...asStream(this.localStream).getVideoTracks(),
    ];
    let pc = this.peers.get(deviceId);
    if (!pc) {
      pc = this.createPeerConnection(deviceId);
      const peer = asPeer(pc);
      for (const track of orderedTracks) {
        peer.addTrack(track, this.localStream);
      }
      const channel = peer.createDataChannel('securemic-control');
      this.wireChannel(deviceId, channel);
    }
    const peer = asPeer(pc);
    for (const track of orderedTracks) {
      asTrack(track).enabled = true;
      await this.attachTrackToPeer(pc, track);
    }
    this.update({trackDiag:'sender '+diagOf(this.localStream)});
    const offer = await peer.createOffer({
      offerToReceiveAudio: false,
      offerToReceiveVideo: false,
      iceRestart,
    });
    const sdp = capVideoBitrate(preferOpus(offer.sdp ?? '', this.settings?.audioQuality));
    await peer.setLocalDescription(
      new (rtc().RTCSessionDescription)({type: 'offer', sdp}),
    );
    this.signaling.sendOffer({
      sessionId: this.snapshot.sessionId ?? undefined,
      from: this.credentials?.deviceId ?? '',
      to: deviceId,
      sdp,
    });
    const existing = this.receivers.get(deviceId);
    if (existing && !existing.connected) {
      this.receivers.set(deviceId, {...existing, connected: true});
      this.syncReceivers();
    }
  }

  private wireChannel(deviceId: string, channel: DataChannelExt): void {
    this.channels.set(deviceId, channel);
    channel.onopen = () => {
      if (this.snapshot.role === 'sender') {
        void this.flushBufferedSegments(deviceId);
      }
    };
    channel.onmessage = event => {
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(event.data) as Record<string, unknown>;
      } catch {
        return;
      }
      if (this.snapshot.role === 'sender' && parsed.type === 'control') {
        // Trust the channel's peer identity over the claimed `from`.
        void this.handleControl(
          {...(parsed as unknown as ControlPayload), from: deviceId},
          false,
        );
      } else if (this.snapshot.role === 'receiver' && parsed.type === 'audio_buffer_chunk') {
        this.handleIncomingBufferChunk(parsed);
      } else if (this.snapshot.role === 'receiver' && parsed.type === 'control_result') {
        const message =
          typeof parsed.message === 'string' ? parsed.message : null;
        if (message) {
          this.update({error: message});
        }
        if (
          parsed.cameraFacing === 'front' ||
          parsed.cameraFacing === 'rear' ||
          parsed.cameraFacing === 'both' ||
          parsed.cameraFacing === null
        ) {
          this.update({cameraFacing: parsed.cameraFacing});
        }
      }
    };
    channel.onclose = () => {
      if (this.channels.get(deviceId) === channel) {
        this.channels.delete(deviceId);
      }
    };
  }

  private createPeerConnection(deviceId: string): RTCPeerConnection {
    const pc = new (rtc().RTCPeerConnection)({iceServers: FALLBACK_ICE_SERVERS, iceTransportPolicy: 'all', bundlePolicy: 'max-bundle', rtcpMuxPolicy: 'require'} as any);
    this.startStats();
    const peer = asPeer(pc);
    peer.onicecandidate = event => {
      this.signaling?.sendIceCandidate({
        sessionId: this.snapshot.sessionId ?? undefined,
        from: this.credentials?.deviceId ?? '',
        to: deviceId,
        candidate: event.candidate
          ? {
              candidate: event.candidate.candidate,
              sdpMid: event.candidate.sdpMid ?? null,
              sdpMLineIndex: event.candidate.sdpMLineIndex ?? null,
            }
          : null,
      });
    };
    peer.ondatachannel = event => this.wireChannel(deviceId, event.channel);
    peer.onconnectionstatechange = () => {
      const state = peer.connectionState;
      if (state === 'connected') {
        this.reconnectAttempts.delete(deviceId);
        const timer = this.reconnectTimers.get(deviceId);
        if (timer) {
          clearTimeout(timer);
          this.reconnectTimers.delete(deviceId);
        }
        this.clearBufferTimers();
        if (this.snapshot.role === 'sender' && this.bufferingInFlight) {
          void this.stopLocalAudioBufferAndRestore(deviceId);
        } else {
          this.restoreTracksAfterReconnect();
        }
        if (this.sessionActive || this.snapshot.receiverAudioOn || this.snapshot.receiverVideoOn) {
          this.update({
            connectionState: 'LIVE',
            streamState: 'live',
            syncState: this.effectiveSyncState('synced'),
            reconnectAttempt: 0,
            reconnectDelayMs: null,
            status: this.snapshot.role === 'sender' ? 'live' : 'listening',
          });
        }
      } else if (state === 'disconnected' || state === 'failed') {
        this.update({
          streamState: 'connecting',
          notice: 'Reconnecting…',
        });
        this.schedulePeerReconnect(deviceId);
        this.scheduleLocalAudioBuffer();
      } else if (state === 'closed') {
        this.closePeer(deviceId);
      }
    };
    this.peers.set(deviceId, pc);
    return pc;
  }

  private handleAnswer(payload: SdpPayload): Promise<void> {
    return this.enqueueSignaling(payload.from, async () => {
      const pc = this.peers.get(payload.from);
      if (!pc || !payload.sdp) {
        return;
      }
      if (this.lastRemoteAnswerSdp.get(payload.from) === payload.sdp) {
        return; // duplicate answer
      }
      const st = asPeer(pc).signalingState;
      if (st && st !== 'have-local-offer' && st !== 'have-local-pranswer') {
        return; // stale/duplicate answer for an already-stable peer
      }
      await asPeer(pc).setRemoteDescription(
        new (rtc().RTCSessionDescription)({type: 'answer', sdp: payload.sdp}),
      );
      this.lastRemoteAnswerSdp.set(payload.from, payload.sdp);
      this.remoteDescriptionSet.add(payload.from);
      await this.flushQueuedIce(payload.from);
      if (this.pendingReoffer.delete(payload.from) && this.sessionActive) {
        void this.offerToPeer(payload.from);
      }
    });
  }

  private async handleIce(payload: IcePayload): Promise<void> {
    if (!payload.candidate) {
      return;
    }
    if (!this.remoteDescriptionSet.has(payload.from)) {
      const queue = this.queuedIce.get(payload.from) ?? [];
      queue.push(payload.candidate);
      this.queuedIce.set(payload.from, queue);
      return;
    }
    const pc = this.peers.get(payload.from);
    if (pc) {
      await asPeer(pc).addIceCandidate(new (rtc().RTCIceCandidate)(payload.candidate));
    }
  }

  private async flushQueuedIce(deviceId: string): Promise<void> {
    const queue = this.queuedIce.get(deviceId) ?? [];
    this.queuedIce.delete(deviceId);
    const pc = this.peers.get(deviceId);
    if (!pc) {
      return;
    }
    for (const candidate of queue) {
      if (candidate) {
        await asPeer(pc).addIceCandidate(new (rtc().RTCIceCandidate)(candidate));
      }
    }
  }

  /* ----------------------------------------------------- reconnection */

  private enterReconnecting(attempt?: number, delayMs?: number): void {
    const nextAttempt = attempt ?? this.snapshot.reconnectAttempt + 1;
    this.update({
      syncState: this.effectiveSyncState('reconnecting'),
      reconnectAttempt: nextAttempt,
      reconnectDelayMs: delayMs ?? this.snapshot.reconnectDelayMs,
    });
    if (this.snapshot.connectionState === 'LIVE' || this.sessionActive) {
      if (!this.tracksBeforeReconnect && this.localStream) {
        this.tracksBeforeReconnect = {
          audio: this.snapshot.audioEnabled,
          video: this.snapshot.videoEnabled,
        };
      }
      this.update({connectionState: 'RECONNECTING', notice: 'Reconnecting…'});
    }
  }

  private clearBufferTimers(): void {
    if (this.bufferGraceTimer) {
      clearTimeout(this.bufferGraceTimer);
      this.bufferGraceTimer = null;
    }
  }

  private hasConnectedPeer(): boolean {
    for (const pc of this.peers.values()) {
      if (asPeer(pc).connectionState === 'connected') {
        return true;
      }
    }
    return false;
  }

  /**
   * Local audio buffering during disconnect gaps: waits 1.5s grace so brief
   * ICE hiccups don't interrupt WebRTC, then releases WebRTC's audio track and
   * records compact AAC segments locally until connection returns.
   */
  private scheduleLocalAudioBuffer(): void {
    if (
      this.snapshot.role !== 'sender' ||
      !this.sessionActive ||
      !this.snapshot.audioEnabled ||
      this.pausedForCall ||
      this.settings?.localAudioBuffer === false ||
      this.bufferingInFlight ||
      this.bufferGraceTimer
    ) {
      return;
    }
    this.bufferGraceTimer = setTimeout(() => {
      this.bufferGraceTimer = null;
      if (
        !this.sessionActive ||
        !this.snapshot.audioEnabled ||
        this.pausedForCall ||
        this.hasConnectedPeer() ||
        this.bufferingInFlight
      ) {
        return;
      }
      void this.beginLocalAudioBuffering();
    }, 1500);
  }

  private async beginLocalAudioBuffering(): Promise<void> {
    if (this.pausedForCall || this.bufferingInFlight || !this.sessionActive || !this.snapshot.audioEnabled) {
      return;
    }
    if (Platform.OS === 'android' && (await getCallState()).inCall) {
      await this.pauseForPhoneCall('call');
      return;
    }
    await this.releaseLocalAudioTracks();
    const ok = await startAudioBuffering();
    if (!ok) {
      return;
    }
    this.bufferingInFlight = true;
    this.update({
      bufferingActive: true,
      syncState: 'buffering',
      bufferNotice: 'Reconnecting…',
    });
  }

  private async stopLocalAudioBufferAndRestore(deviceId?: string): Promise<void> {
    this.clearBufferTimers();
    if (this.bufferingInFlight) {
      this.bufferingInFlight = false;
      await stopAudioBuffering();
    }
    if (!this.pausedForCall && this.sessionActive && this.snapshot.audioEnabled && this.localStream) {
      const existing = asStream(this.localStream).getAudioTracks()[0];
      if (!existing || asTrack(existing).readyState === 'ended') {
        await setSelfAudioActive(true);
        const freshStream = await getUserMedia({audio: audioConstraints(), video: false}).catch(async () => {
          await setSelfAudioActive(false);
          return null;
        });
        const freshTrack = freshStream ? asStream(freshStream).getAudioTracks()[0] : null;
        if (freshTrack && this.localStream) {
          await this.attachAndBroadcastAudioTrack(freshTrack);
        }
      }
    }
    const remaining = await listBufferedSegments();
    this.update({
      bufferingActive: false,
      bufferedSegmentsCount: remaining.length,
      syncState: this.effectiveSyncState(this.signaling?.connected ? 'synced' : 'reconnecting'),
      bufferNotice: remaining.length ? `Syncing ${remaining.length} buffered audio clip(s)…` : null,
    });
    if (deviceId) {
      await this.flushBufferedSegments(deviceId);
    }
  }

  private async flushBufferedSegments(deviceId: string): Promise<void> {
    if (this.flushingBuffer || this.snapshot.role !== 'sender') return;
    const channel = this.channels.get(deviceId);
    if (!channel || channel.readyState !== 'open') return;
    this.flushingBuffer = true;
    try {
      const segments = await listBufferedSegments();
      this.update({bufferedSegmentsCount: segments.length});
      const CHUNK_CHARS = 12000;
      let sentCount = 0;
      for (const seg of segments) {
        if (channel.readyState !== 'open') break;
        const total = Math.max(1, Math.ceil(seg.base64.length / CHUNK_CHARS));
        for (let i = 0; i < total; i += 1) {
          if (channel.readyState !== 'open') break;
          const slice = seg.base64.slice(i * CHUNK_CHARS, (i + 1) * CHUNK_CHARS);
          channel.send(
            JSON.stringify({
              type: 'audio_buffer_chunk',
              clipId: seg.fileName,
              chunkIndex: i,
              totalChunks: total,
              durationMs: seg.durationMs ?? 0,
              createdAt: seg.createdAt,
              data: slice,
            }),
          );
        }
        if (channel.readyState === 'open') {
          await deleteBufferedSegment(seg.fileName);
          sentCount += 1;
        }
      }
      const left = await listBufferedSegments();
      this.update({
        bufferedSegmentsCount: left.length,
        bufferNotice:
          sentCount > 0 ? `Synced ${sentCount} buffered audio clip(s) to Receiver.` : this.snapshot.bufferNotice,
      });
    } catch {
      // retry on next channel open
    } finally {
      this.flushingBuffer = false;
    }
  }

  private handleIncomingBufferChunk(parsed: Record<string, unknown>): void {
    const clipId = typeof parsed.clipId === 'string' ? parsed.clipId : '';
    const idx = typeof parsed.chunkIndex === 'number' ? parsed.chunkIndex : -1;
    const total = typeof parsed.totalChunks === 'number' ? parsed.totalChunks : 0;
    const data = typeof parsed.data === 'string' ? parsed.data : '';
    const durationMs = typeof parsed.durationMs === 'number' ? parsed.durationMs : 0;
    if (!clipId || idx < 0 || total <= 0 || idx >= total || !data) {
      return;
    }
    let entry = this.incomingBufferChunks.get(clipId);
    if (!entry) {
      entry = {chunks: new Array<string>(total).fill(''), total, durationMs};
      this.incomingBufferChunks.set(clipId, entry);
    }
    entry.chunks[idx] = data;
    if (entry.chunks.every(c => c.length > 0)) {
      this.incomingBufferChunks.delete(clipId);
      const joined = entry.chunks.join('');
      const secs = Math.max(1, Math.round(entry.durationMs / 1000));
      this.update({bufferNotice: `Replaying ${secs}s of buffered audio…`});
      void playBufferedAudio(joined);
    }
  }

  private restoreTracksAfterReconnect(): void {
    if (!this.tracksBeforeReconnect || !this.localStream) {
      return;
    }
    const before = this.tracksBeforeReconnect;
    this.tracksBeforeReconnect = null;
    asStream(this.localStream)
      .getAudioTracks()
      .forEach(t => (asTrack(t).enabled = before.audio && !this.pausedForCall));
    asStream(this.localStream)
      .getVideoTracks()
      .forEach(t => (asTrack(t).enabled = before.video));
  }

  private schedulePeerReconnect(deviceId: string): void {
    const active =
      this.sessionActive ||
      this.snapshot.receiverAudioOn ||
      this.snapshot.receiverVideoOn;
    if (!active) {
      this.closePeer(deviceId);
      return;
    }
    if (!this.settings?.autoReconnect) {
      void this.disconnect('Connection lost. Auto-reconnect is off.');
      return;
    }
    this.enterReconnecting();
    if (this.reconnectTimers.has(deviceId)) {
      return;
    }
    const attempt = (this.reconnectAttempts.get(deviceId) ?? 0) + 1;
    this.reconnectAttempts.set(deviceId, attempt);
    // No attempt cap: connection persists until Stop/Revoke/uninstall
    // (delay capped at 30s by reconnectDelayMs, low battery).
    const timer = setTimeout(() => {
      this.reconnectTimers.delete(deviceId);
      const stillActive =
        this.sessionActive ||
        this.snapshot.receiverAudioOn ||
        this.snapshot.receiverVideoOn;
      if (!stillActive || !this.settings?.autoReconnect) {
        return;
      }
      if (this.snapshot.role === 'sender' && this.sessionActive) {
        if (!this.signaling?.connected) {
          this.schedulePeerReconnect(deviceId);
          return;
        }
        void this.offerToPeer(deviceId, true)
          .catch(() => undefined)
          .finally(() => {
            const pc = this.peers.get(deviceId);
            const activeAfter =
              this.sessionActive ||
              this.snapshot.receiverAudioOn ||
              this.snapshot.receiverVideoOn;
            if (
              activeAfter &&
              this.settings?.autoReconnect &&
              (!pc || asPeer(pc).connectionState !== 'connected')
            ) {
              this.schedulePeerReconnect(deviceId);
            }
          });
      } else if (this.snapshot.role === 'receiver') {
        if (this.signaling?.connected) {
          this.signaling.sendReconnectRequest(
            this.credentials?.deviceId ?? '',
            this.snapshot.sessionId ?? undefined,
          );
        }
        const pc = this.peers.get(deviceId);
        if (!pc || asPeer(pc).connectionState !== 'connected') {
          this.schedulePeerReconnect(deviceId);
        }
      }
    }, reconnectDelayMs(attempt));
    this.reconnectTimers.set(deviceId, timer);
  }

  private handleSignalingReconnect(): void {
    if (!this.snapshot.role) return;
    const wasReconnecting = this.snapshot.connectionState === 'RECONNECTING';
    const isLiveSession =
      this.sessionActive ||
      this.snapshot.receiverAudioOn ||
      this.snapshot.receiverVideoOn;
    this.update({
      syncState: this.effectiveSyncState('synced'),
      lastSyncAt: Date.now(),
      reconnectAttempt: 0,
      reconnectDelayMs: null,
      notice: null,
      connectionState: isLiveSession ? 'LIVE' : 'ONLINE',
    });
    if (this.snapshot.role === 'sender' && this.sessionActive) {
      if (this.bufferingInFlight) {
        void this.stopLocalAudioBufferAndRestore();
      }
      for (const receiver of this.receivers.values()) {
        const pc = this.peers.get(receiver.deviceId);
        const peerState = pc ? asPeer(pc).connectionState : null;
        if (
          receiver.connected ||
          (wasReconnecting && peerState !== 'connected') ||
          peerState === 'disconnected' ||
          peerState === 'failed'
        ) {
          void this.offerToPeer(receiver.deviceId, true);
        }
      }
      this.restoreTracksAfterReconnect();
      this.update({connectionState: 'LIVE'});
    } else if (
      this.snapshot.role === 'receiver' &&
      (wasReconnecting ||
        this.snapshot.receiverAudioOn ||
        this.snapshot.receiverVideoOn)
    ) {
      this.signaling?.sendReconnectRequest(
        this.credentials?.deviceId ?? '',
        this.snapshot.sessionId ?? undefined,
      );
    }
  }

  private handleSignalingDisconnect(reason: string): void {
    this.update({syncState: this.effectiveSyncState('reconnecting')});
    if (this.settings?.autoReconnect) {
      this.enterReconnecting();
      this.scheduleLocalAudioBuffer();
      return;
    }
    void this.disconnect(`Connection lost (${reason}). Everything stopped.`);
  }

  private async handleSessionEnded(reason: string): Promise<void> {
    this.sessionActive = false;
    this.videoDesired = false;
    this.videoStartedByRemote = false;
    this.clearVideoRecoveryTimers();
    this.clearBufferTimers();
    this.bufferingInFlight = false;
    this.pausedForCall = false;
    void setSelfAudioActive(false);
    void stopAudioBuffering();
    void clearBufferedSegments();
    void stopBufferedPlayback();
    this.incomingBufferChunks.clear();
    this.localStream &&
      asStream(this.localStream).getTracks().forEach(t => asTrack(t).stop());
    this.localStream = null;
    this.remoteStream = null;
    this.pendingOffer = null;
    for (const id of [...this.peers.keys()]) {
      this.closePeer(id);
    }
    safeInCallStop();
    // Keep foreground service alive after receiver Stop: sender stays
    // connected/persistent (swipe from Recents must not kill it).
    // Only explicit Stop/Revoke (stopSessionExplicit) stops it.
    this.update({
      status: 'paired',
      connectionState: this.signaling?.connected ? 'ONLINE' : 'DISCONNECTED',
      receiverAudioOn: false,
      receiverVideoOn: false,
      listening: false,
      streamState: 'idle',
      localStreamUrl: null,
      remoteStreamUrl: null,
      bufferingActive: false,
      bufferedSegmentsCount: 0,
      bufferNotice: null,
      pausedForCall: false,
      syncState: this.signaling?.connected ? 'synced' : 'offline',
      notice: reason,
    });
  }

  private closePeer(deviceId: string): void {
    const pc = this.peers.get(deviceId);
    if (pc) {
      const peer = asPeer(pc);
      peer.onicecandidate = null;
      peer.ontrack = null;
      peer.onconnectionstatechange = null;
      peer.ondatachannel = null;
      peer.close();
      this.peers.delete(deviceId);
    }
    this.channels.get(deviceId)?.close();
    this.channels.delete(deviceId);
    this.remoteDescriptionSet.delete(deviceId);
    this.queuedIce.delete(deviceId);
    this.lastAnsweredOfferSdp.delete(deviceId);
    this.lastRemoteAnswerSdp.delete(deviceId);
    const mt = this.mutedRecoveryTimers.get(deviceId);
    if (mt) { clearTimeout(mt); this.mutedRecoveryTimers.delete(deviceId); }
    const timer = this.reconnectTimers.get(deviceId);
    if (timer) {
      clearTimeout(timer);
      this.reconnectTimers.delete(deviceId);
    }
  }

  private resetTransport(): void {
    this.generation += 1;
    this.clearBufferTimers();
    this.bufferingInFlight = false;
    this.pausedForCall = false;
    this.unsubCallMonitor?.();
    this.unsubCallMonitor = null;
    this.unsubCameraAvail?.();
    this.unsubCameraAvail = null;
    void setSelfAudioActive(false);
    void stopAudioBuffering();
    void clearBufferedSegments();
    void stopBufferedPlayback();
    this.incomingBufferChunks.clear();
    for (const id of [...this.peers.keys()]) {
      this.closePeer(id);
    }
    this.receivers.clear();
    this.pendingOffer = null;
    this.update({
      pendingPairing: null,
      pendingSessionRequest: null,
      bufferingActive: false,
      bufferedSegmentsCount: 0,
      bufferNotice: null,
      pausedForCall: false,
    });
    this.sessionActive = false;
    this.videoStartedByRemote = false;
    this.localStream &&
      asStream(this.localStream).getTracks().forEach(t => asTrack(t).stop());
    this.localStream = null;
    this.remoteStream = null;
    this.senderDeviceId = null;
    this.tracksBeforeReconnect = null;
  }

  /** Full teardown: tracks stopped, peers closed, socket down. */
  async disconnect(reason?: string): Promise<void> {
    // Idle teardown is a NO-OP: no native calls (InCallManager,
    // foreground service, cameras) when nothing ever started.
    // Connect must never trigger native teardown.
    if (!this.signaling && !this.sessionActive && !this.localStream &&
        !this.remoteStream && this.peers.size === 0) {
      if (reason) this.update({...INITIAL, error: reason});
      return;
    }
    const wasSenderActive = this.snapshot.role === 'sender' && this.sessionActive;
    this.resetTransport();
    if (wasSenderActive && this.api) {
      try {
        await this.api.stopSession({
          remoteCameraAllowed: this.snapshot.remoteCameraAllowed,
          audioEnabled: false,
          videoEnabled: false,
          permissions: this.snapshot.remotePermissions,
        });
      } catch {
        // local teardown already done
      }
    }
    this.signaling?.disconnect();
    this.signaling = null;
    this.api = null;
    this.credentials = null;
    safeInCallStop();
    // Foreground-service / concurrent-camera teardown is SENDER-only
    // native work; calling it from Receiver toggle/request paths is
    // a crash suspect, so receivers skip it entirely.
    if (wasSenderActive || this.snapshot.role === 'sender') {
      void stopCallMonitoring();
      try { await stopMicForegroundService(); } catch { /* best-effort */ }
      try { await stopConcurrentCameras(); } catch { /* best-effort */ }
    }
    this.update({...INITIAL, error: reason ?? null});
  }
}

export const secureMic = new SecureMicService();

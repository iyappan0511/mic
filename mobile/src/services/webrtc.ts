import {Platform} from 'react-native';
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
  isConcurrentCameraSupported,
  stopConcurrentCameras,
} from './cameraCapability';
import {
  ensureMicForegroundService,
  getForegroundServiceState,
  onForegroundServiceState,
  onMicStopRequested,
  startMicForegroundService,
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
  syncState?: SyncState;
  lastSyncAt?: number | null;
  reconnectAttempt?: number;
  reconnectDelayMs?: number | null;
  bufferingActive?: boolean;
  bufferedSegmentsCount?: number;
  bufferNotice?: string | null;
  pausedForCall?: boolean;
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
  cameraFacing: null,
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
  release?(): void;
  getSettings?(): {facingMode?: string; deviceId?: string};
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

function errMsg(err: unknown, fallback = 'Command failed.'): string {
  if (err instanceof Error && err.message) return err.message;
  if (typeof err === 'string' && err.trim()) return err;
  if (err && typeof err === 'object' && 'message' in err) {
    const m = (err as {message?: unknown}).message;
    if (typeof m === 'string' && m.trim()) return m;
  }
  return fallback;
}

function withWebRtcTimeout<T>(work: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    work.then(
      val => {
        clearTimeout(timer);
        resolve(val);
      },
      err => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

function stopAndReleaseTrack(track: MediaStreamTrack): void {
  const t = asTrack(track);
  try { t.stop(); } catch {}
  try { t.release?.(); } catch {}
}

async function getUserMedia(constraints: Record<string, unknown>): Promise<MediaStream> {
  const md = rtc().mediaDevices as unknown as {
    getUserMedia(c: Record<string, unknown>): Promise<MediaStream>;
  };
  const c = constraints as {audio?: unknown; video?: unknown};
  const hasAudio = Boolean(c.audio);
  const hasVideo = Boolean(c.video);
  const rawFacing =
    c.video && typeof c.video === 'object'
      ? (c.video as {facingMode?: unknown}).facingMode
      : undefined;
  const hasExplicitFacing = rawFacing !== undefined;
  const facingStr =
    typeof rawFacing === 'string'
      ? rawFacing
      : rawFacing && typeof rawFacing === 'object' && 'ideal' in rawFacing
        ? String((rawFacing as {ideal?: unknown}).ideal ?? 'environment')
        : 'environment';
  const attempts: Record<string, unknown>[] = [constraints];
  if (hasVideo || hasAudio) {
    attempts.push({
      audio: hasAudio,
      video: hasVideo ? {facingMode: facingStr} : false,
    });
    if (hasVideo && !hasExplicitFacing) {
      attempts.push({audio: hasAudio, video: true});
    }
  }
  let lastError: unknown;
  for (const candidate of attempts) {
    try {
      const stream = await withWebRtcTimeout(
        md.getUserMedia(candidate),
        8000,
        'Microphone/camera access timed out.',
      );
      asStream(stream).getTracks().forEach(t => {
        asTrack(t).enabled = true;
      });
      return stream;
    } catch (err) {
      lastError = err;
    }
  }
  throw new Error(errMsg(lastError, 'Could not open microphone/camera.'));
}
function diagOf(stream: MediaStream|null): string {
  if(!stream) return 'tracks: none';
  const f=(t:MediaStreamTrack)=>{const x=asTrack(t);return `${x.kind}:${x.readyState??'?'}${x.muted?'/muted':''}${x.enabled?'':'/off'}`;};
  const all=asStream(stream).getTracks();
  return 'tracks: '+(all.length?all.map(f).join(' · '):'none');
}

function audioConstraints(): Record<string, unknown> {
  return {echoCancellation: true, noiseSuppression: true, autoGainControl: true};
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
  private pendingOfferDevices = new Set<string>();
  private lastOfferSentAt = new Map<string, number>();
  private startingSessionPromise: Promise<void> | null = null;
  private pendingVideoError: string | null = null;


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
    const guarded = () =>
      withWebRtcTimeout(job(), 15000, 'WebRTC signaling operation timed out.');
    const next = prev.then(guarded, guarded);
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
  updateSenderAuth(api: ApiClient, credentials: Credentials): void {
    this.api = api;
    this.credentials = credentials;
  }
  private defaultCameraFacing(): 'front' | 'rear' {
    return this.snapshot.cameraFacing === 'front' ? 'front' : 'rear';
  }

  async recoverMediaIfNeeded(): Promise<void> {
    if (this.snapshot.role !== 'sender') {
      return;
    }
    if (this.persistentAuth || this.sessionActive) {
      await ensureMicForegroundService(true).catch(() => false);
    }
    if (!this.sessionActive || !this.localStream) {
      return;
    }
    if (!this.videoStartedByRemote && !this.snapshot.videoEnabled) {
      return;
    }
    const existing = asStream(this.localStream).getVideoTracks()[0];
    if (
      existing &&
      !asTrack(existing).muted &&
      asTrack(existing).readyState !== 'ended'
    ) {
      return;
    }
    try {
      const facing = this.defaultCameraFacing();
      const track = await this.ensureVideoTrack(facing, this.snapshot.quality);
      if (track) {
        asTrack(track).enabled = true;
      }
    } catch {
      // Preserve live audio even if camera re-acquire fails.
    }
  }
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
      cameraFacing: this.snapshot.cameraFacing,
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
      onReconnecting: () => this.enterReconnecting(),
      onDisconnect: reason => this.handleSignalingDisconnect(reason),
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
        this.receivers.set(p.deviceId, {
          deviceId: p.deviceId,
          name: p.name ?? this.receivers.get(p.deviceId)?.name ?? 'Receiver',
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
        if (!this.receivers.has(payload.from)) {
          return;
        }
        if (this.sessionActive && this.localStream) {
          void this.offerToPeer(payload.from, true).catch(() => undefined);
        } else if (this.persistentAuth) {
          void (async () => {
            await this.startSessionExplicit();
            await this.offerToPeer(payload.from, true);
          })().catch(() => undefined);
        }
      },
    });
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
      onReconnecting: () => this.enterReconnecting(),
      onDisconnect: reason => this.handleSignalingDisconnect(reason),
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
    this.update({
      pendingSessionRequest: null,
      remotePermissions: permissions,
      remoteCameraAllowed: permissions.video || permissions.cameraSwitch,
      audioEnabled: permissions.audio,
      videoEnabled: permissions.video,
      notice: 'Access allowed for this request.',
    });
    if (this.sessionActive && this.localStream) {
      await this.setSenderAudioEnabled(permissions.audio);
      if (permissions.video) {
        try {
          await this.setSenderVideoEnabled(true);
        } catch {
          // Keep approved audio live if camera cannot start right now.
        }
      } else {
        await this.setSenderVideoEnabled(false).catch(() => undefined);
      }
      if (pending.receiverId) {
        const pc = this.peers.get(pending.receiverId);
        const connected = pc && asPeer(pc).connectionState === 'connected';
        await this.offerToPeer(pending.receiverId, !connected);
      }
    } else {
      if (this.sessionActive && !this.localStream) {
        this.sessionActive = false;
      }
      if (pending.receiverId) {
        const existingPc = this.peers.get(pending.receiverId);
        if (existingPc && asPeer(existingPc).connectionState !== 'connected') {
          this.closePeer(pending.receiverId);
        }
      }
      await this.startSessionExplicit();
      if (pending.receiverId && !this.peers.has(pending.receiverId)) {
        await this.offerToPeer(pending.receiverId, true);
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
    if (!permissions.video && this.videoStartedByRemote) {
      void this.stopVideoTrack();
      this.videoStartedByRemote = false;
    }
    if (!permissions.audio && this.sessionActive && this.localStream) {
      asStream(this.localStream)
        .getAudioTracks()
        .forEach(t => (asTrack(t).enabled = false));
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
    this.update({audioEnabled: enabled, muted: !enabled});
    if (!this.sessionActive) {
      return;
    }
    if (enabled) {
      const track = await this.ensureAudioTrack();
      if (track) {
        asTrack(track).enabled = true;
      }
    } else {
      this.localStream &&
        asStream(this.localStream)
          .getAudioTracks()
          .forEach(t => (asTrack(t).enabled = false));
    }
  }

  async setSenderVideoEnabled(enabled: boolean): Promise<void> {
    this.update({videoEnabled: enabled});
    if (!this.sessionActive) {
      return;
    }
    if (enabled) {
      this.videoStartedByRemote = false;
      const track = await this.ensureVideoTrack(
        this.defaultCameraFacing(),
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
    if (this.sessionActive && this.localStream) {
      return;
    }
    if (this.startingSessionPromise) {
      return this.startingSessionPromise;
    }
    const task = withWebRtcTimeout(
      this.startSessionExplicitInner(),
      25000,
      'Could not initialize stream within 25s.',
    );
    this.startingSessionPromise = task;
    try {
      await task;
    } finally {
      if (this.startingSessionPromise === task) {
        this.startingSessionPromise = null;
      }
    }
  }

  private async startSessionExplicitInner(): Promise<void> {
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
    this.pendingVideoError = null;
    this.update({status: 'starting', connectionState: 'CONNECTING', error: null});
    try {
      if (this.snapshot.audioEnabled) {
        if (!(await requestMicrophonePermission())) {
          this.update({connectionState: 'PERMISSION_REQUIRED'});
          throw new Error('Microphone permission was denied.');
        }
      }
      let wantVideo = this.snapshot.videoEnabled;
      let videoDeferredError: string | null = null;
      if (wantVideo) {
        if (!(await requestCameraPermission())) {
          if (!this.snapshot.audioEnabled) {
            this.update({connectionState: 'PERMISSION_REQUIRED'});
            throw new Error('Camera permission was denied.');
          }
          wantVideo = false;
          videoDeferredError = 'Camera permission was denied on sender.';
          this.pendingVideoError = videoDeferredError;
        }
      }
      const notificationsGranted = this.settings?.notifications
        ? await requestNotificationPermission()
        : false;
      if (Platform.OS === 'android') {
        const serviceStarted = await startMicForegroundService(
          `${this.snapshot.audioEnabled ? 'Microphone' : ''}` +
            `${this.snapshot.audioEnabled && wantVideo ? ' + ' : ''}` +
            `${wantVideo ? 'Camera' : ''} live. Tap Stop to end.`,
        );
        if (!serviceStarted) {
          throw new Error(
            'Could not start the foreground service, so nothing was ' +
              'started. Quiwe never streams without the persistent ' +
              'Stop notification.',
          );
        }
        if (wantVideo) {
          await ensureMicForegroundService(true).catch(() => false);
        }
      }
      let activeFacing: 'front' | 'rear' = this.defaultCameraFacing();
      let stream: MediaStream;
      if (this.snapshot.audioEnabled && wantVideo) {
        try {
          stream = await getUserMedia({
            audio: audioConstraints(),
            video: videoConstraints(activeFacing, this.snapshot.quality),
          });
        } catch (primaryErr) {
          const fallbackFacing: 'front' | 'rear' =
            activeFacing === 'rear' ? 'front' : 'rear';
          try {
            stream = await getUserMedia({
              audio: audioConstraints(),
              video: videoConstraints(fallbackFacing, this.snapshot.quality),
            });
            activeFacing = fallbackFacing;
          } catch (combinedErr) {
            // On Android 11-15 in background/lock, Camera2 can fail while mic succeeds.
            // Acquire audio cleanly so live listening never aborts.
            stream = await getUserMedia({audio: audioConstraints(), video: false});
            wantVideo = false;
            videoDeferredError = errMsg(
              combinedErr ?? primaryErr,
              'Camera could not start in background; audio is live.',
            );
            this.pendingVideoError = videoDeferredError;
          }
        }
      } else {
        stream = await getUserMedia({
          audio: this.snapshot.audioEnabled ? audioConstraints() : false,
          video: wantVideo
            ? videoConstraints(activeFacing, this.snapshot.quality)
            : false,
        });
      }
      if (generation !== this.generation) {
        asStream(stream).getTracks().forEach(stopAndReleaseTrack);
        return;
      }
      asStream(stream).getTracks().forEach(t=>{asTrack(t).enabled=true;});
      const hasVideo = asStream(stream).getVideoTracks().length > 0;
      if (wantVideo && !hasVideo)
        throw new Error('Camera gave no video track. Check camera permission on sender.');
      if (this.snapshot.audioEnabled && asStream(stream).getAudioTracks().length===0)
        throw new Error('Microphone gave no audio track. Check mic permission on sender.');
      if (hasVideo) {
        this.pendingVideoError = null;
      }
      this.localStream = stream;
      this.watchLocalVideoMute(stream);
      this.update({trackDiag: 'sender '+diagOf(stream)});
      await this.api.startSession({
        ...this.flags(),
        videoEnabled: hasVideo,
      });
      this.sessionActive = true;
      this.update({
        status: 'live',
        connectionState: 'LIVE',
        videoEnabled: hasVideo,
        error: videoDeferredError,
        cameraFacing: hasVideo ? activeFacing : this.snapshot.cameraFacing,
        localStreamUrl: hasVideo ? asStream(stream).toURL() : null,
        notice: notificationsGranted
          ? null
          : 'Notifications are off: the Stop notification may be hidden ' +
            'by Android. Use Stop in this app.',
      });
      await updateMicForegroundService(
        `${this.snapshot.audioEnabled ? 'Microphone' : ''}` +
          `${this.snapshot.audioEnabled && hasVideo ? ' + ' : ''}` +
          `${hasVideo ? 'Camera' : ''} live. Tap Stop to end.`,
      );
      this.update({streamState: 'live'});
      for (const receiver of this.receivers.values()) {
        await this.offerToPeer(receiver.deviceId, true).catch(() => undefined);
      }
    } catch (error) {
      // Keep the FGS alive when paired persistently: Android blocks
      // restarting a mic/camera FGS from background/screen-lock, so
      // stopping it here is what broke the second Play.
      if (!this.persistentAuth) await stopMicForegroundService();
      this.localStream &&
        asStream(this.localStream).getTracks().forEach(stopAndReleaseTrack);
      this.localStream = null;
      const message = errMsg(error, 'Could not start.');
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
    this.videoStartedByRemote = false;
    this.pendingVideoError = null;
    this.localStream &&
      asStream(this.localStream).getTracks().forEach(stopAndReleaseTrack);
    this.localStream = null;
    await stopConcurrentCameras();
    for (const id of [...this.peers.keys()]) {
      this.closePeer(id);
    }
    // Persistent pairing: FGS stays (Connected) so receiver Play can
    // restart capture from background/screen-lock. Revoke clears
    // persistentAuth first, so Revoke still stops the service.
    if (!this.persistentAuth) await stopMicForegroundService();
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

  /** Sender camera muted (black at receiver) >3s: restart capture
   * and renegotiate to every connected receiver. */
  private watchLocalVideoMute(stream: MediaStream): void {
    const track = asStream(stream).getVideoTracks()[0];
    if (!track) return;
    const tr = asTrack(track);
    tr.onmute = () => {
      tr.enabled = true;
      const key = 'sender-local';
      if (this.mutedRecoveryTimers.has(key)) return;
      const timer = setTimeout(() => {
        this.mutedRecoveryTimers.delete(key);
        if (!this.sessionActive || !this.localStream ||
            this.localStream !== stream || !tr.muted) return;
        void (async () => {
          const facing = this.defaultCameraFacing();
          const fresh = await this.ensureVideoTrack(facing, this.snapshot.quality)
            .catch(() => null);
          if (fresh) {
            asTrack(fresh).enabled = true;
            this.watchLocalVideoMute(this.localStream as MediaStream);
            for (const id of this.peers.keys()) {
              await this.offerToPeer(id).catch(() => undefined);
            }
          }
        })();
      }, 3000);
      this.mutedRecoveryTimers.set(key, timer);
    };
    tr.onunmute = () => {
      tr.enabled = true;
      this.update({trackDiag: 'sender ' + diagOf(stream)});
    };
  }

  private async ensureAudioTrack(): Promise<MediaStreamTrack | null> {
    if (!this.localStream) {
      return null;
    }
    const existing = asStream(this.localStream).getAudioTracks()[0];
    if (existing && asTrack(existing).readyState !== 'ended') {
      return existing;
    }
    if (existing) {
      stopAndReleaseTrack(existing);
      asStream(this.localStream).removeTrack(existing);
    }
    if (!(await requestMicrophonePermission())) {
      this.update({connectionState: 'PERMISSION_REQUIRED', error: 'Microphone permission was denied.'});
      return null;
    }
    const stream = await getUserMedia({audio: audioConstraints(), video: false});
    const track = asStream(stream).getAudioTracks()[0];
    if (!track) {
      return null;
    }
    asStream(this.localStream).addTrack(track);
    await this.publishTrack(track);
    this.update({audioEnabled: true, muted: false});
    return track;
  }

  private async ensureVideoTrack(
    facing: 'front' | 'rear',
    quality: VideoQuality,
  ): Promise<MediaStreamTrack | null> {
    if (!this.localStream) {
      throw new Error('No active local stream on sender.');
    }
    const existing = asStream(this.localStream).getVideoTracks()[0];
    if (existing && !asTrack(existing).muted &&
        asTrack(existing).readyState !== 'ended') {
      asTrack(existing).enabled = true;
      if (this.snapshot.quality !== quality) {
        await this.applyQuality(existing, quality);
      }
      return existing;
    }
    if (existing) {
      // Muted/ended camera track = black video at receiver. Drop it
      // and reacquire below; publishTrack renegotiates.
      stopAndReleaseTrack(existing);
      asStream(this.localStream).removeTrack(existing);
      for (const pc of this.peers.values()) {
        for (const sender of asPeer(pc).getSenders()) {
          if (sender.track === existing) {
            await sender.replaceTrack(null).catch(() => undefined);
          }
        }
      }
      await new Promise(r => setTimeout(r, 250));
    }
    if (!(await requestCameraPermission())) {
      this.update({connectionState: 'PERMISSION_REQUIRED', error: 'Camera permission was denied on sender.'});
      throw new Error('Camera permission was denied on sender.');
    }
    if (Platform.OS === 'android') {
      await ensureMicForegroundService(true).catch(() => false);
    }
    let stream: MediaStream | null = null;
    let activeFacing: 'front' | 'rear' = facing;
    let lastError: unknown;
    const facingsToTry: Array<'front' | 'rear'> = [
      facing,
      facing,
      facing === 'rear' ? 'front' : 'rear',
    ];
    for (let attempt = 0; attempt < facingsToTry.length && !stream; attempt++) {
      const candidateFacing = facingsToTry[attempt]!;
      try {
        stream = await getUserMedia({
          audio: false,
          video: videoConstraints(candidateFacing, quality),
        });
        activeFacing = candidateFacing;
      } catch (err) {
        lastError = err;
        stream = null;
        if (attempt === 0) {
          await new Promise(r => setTimeout(r, 300));
        }
      }
    }
    if (!stream) {
      const msg = errMsg(lastError, 'Could not start camera on sender.');
      this.pendingVideoError = msg;
      this.update({error: msg});
      throw new Error(msg);
    }
    const track = asStream(stream).getVideoTracks()[0];
    if (!track) {
      throw new Error('Camera returned no video track on sender.');
    }
    this.pendingVideoError = null;
    asTrack(track).enabled = true;
    asStream(this.localStream).addTrack(track);
    await this.publishTrack(track);
    this.watchLocalVideoMute(this.localStream);
    this.update({
      videoEnabled: true,
      cameraFacing: activeFacing,
      quality,
      error: null,
      localStreamUrl: asStream(this.localStream).toURL(),
      trackDiag: 'sender ' + diagOf(this.localStream),
    });
    return track;
  }

  private async applyQuality(track: MediaStreamTrack, quality: VideoQuality): Promise<void> {
    const preset = VIDEO_QUALITY_PRESETS[quality];
    const currentFacingMode =
      asTrack(track).getSettings?.()?.facingMode ??
      (this.defaultCameraFacing() === 'front' ? 'user' : 'environment');
    try {
      await asTrack(track).applyConstraints?.({
        facingMode: currentFacingMode,
        width: {ideal: preset.width},
        height: {ideal: preset.height},
        frameRate: {ideal: preset.frameRate, max: preset.frameRate},
      });
    } catch {
      // Device may not support the preset; keep current track.
    }
    this.update({quality});
  }

  private async publishTrack(track: MediaStreamTrack, previous?: MediaStreamTrack): Promise<void> {
    if (!this.localStream) {
      return;
    }
    const trackId = asTrack(track).id;
    const trackKind = asTrack(track).kind;
    for (const [deviceId, pc] of this.peers) {
      const peer = asPeer(pc);
      const senders = peer.getSenders();
      const alreadyAttached = senders.some(
        sd => sd.track && asTrack(sd.track).id === trackId,
      );
      if (!alreadyAttached) {
        const transceivers =
          (pc as {getTransceivers?: () => Array<{sender?: unknown; receiver?: {track?: {kind?: string}}}>}).getTransceivers?.() ?? [];
        const reusable = senders.find(sd => {
          if (previous && sd.track === previous) return true;
          const sdKind = (sd.track as {kind?: string} | null)?.kind;
          if (sdKind === trackKind) return true;
          const tr = transceivers.find(t => t.sender === sd);
          return !sd.track && tr?.receiver?.track?.kind === trackKind;
        });
        let replaced = false;
        if (reusable) {
          try {
            await reusable.replaceTrack(track);
            replaced = true;
          } catch {
            replaced = false;
          }
        }
        if (!replaced) {
          try {
            peer.addTrack(track, this.localStream);
          } catch {
            // Peer may be closing or already tracking; offerToPeer reconciles.
          }
        }
      }
      await this.offerToPeer(deviceId);
    }
  }

  private async stopVideoTrack(): Promise<void> {
    if (!this.localStream) {
      return;
    }
    for (const track of asStream(this.localStream).getVideoTracks()) {
      stopAndReleaseTrack(track);
      asStream(this.localStream).removeTrack(track);
      for (const pc of this.peers.values()) {
        for (const sender of asPeer(pc).getSenders()) {
          if (sender.track === track) {
            await sender.replaceTrack(null);
          }
        }
      }
    }
    this.update({videoEnabled: false, cameraFacing: null, localStreamUrl: null});
  }

  private switchCamera(
    facing: 'front' | 'rear',
    quality: VideoQuality,
  ): Promise<boolean> {
    // Serialized: rapid Front/Rear taps queue instead of racing two
    // camera opens (a black-frame cause).
    const run = () => this.switchCameraInner(facing, quality);
    const result = this.cameraSwitchQueue.then(run, run);
    this.cameraSwitchQueue = result.catch(() => undefined);
    return result;
  }

  private async switchCameraInner(
    facing: 'front' | 'rear',
    quality: VideoQuality,
  ): Promise<boolean> {
    if (!this.localStream) {
      return false;
    }
    const targetFacingMode = facing === 'front' ? 'user' : 'environment';
    const current = asStream(this.localStream).getVideoTracks()[0];
    const actualFacing = current ? asTrack(current).getSettings?.()?.facingMode : undefined;
    const alreadyOnTarget =
      !!current &&
      !asTrack(current).muted &&
      asTrack(current).readyState !== 'ended' &&
      (actualFacing
        ? actualFacing === targetFacingMode
        : this.snapshot.cameraFacing === facing);
    if (alreadyOnTarget && current) {
      await this.applyQuality(current, quality);
      asTrack(current).enabled = true;
      this.update({cameraFacing: facing, videoEnabled: true, error: null});
      return true;
    }
    if (!(await requestCameraPermission())) {
      this.update({connectionState: 'PERMISSION_REQUIRED'});
      return false;
    }
    if (Platform.OS === 'android') {
      await ensureMicForegroundService(true).catch(() => false);
    }

    // Fast path: switch camera lens in-place inside CameraVideoCapturer via applyConstraints.
    // Preserves the active Camera2 session in background without track release or SDP churn.
    if (
      current &&
      !asTrack(current).muted &&
      asTrack(current).readyState !== 'ended' &&
      typeof asTrack(current).applyConstraints === 'function'
    ) {
      const preset = VIDEO_QUALITY_PRESETS[quality];
      for (const c of [
        {
          facingMode: targetFacingMode,
          width: {ideal: preset.width},
          height: {ideal: preset.height},
          frameRate: {ideal: preset.frameRate, max: preset.frameRate},
        },
        {facingMode: targetFacingMode},
      ]) {
        try {
          await asTrack(current).applyConstraints!(c);
          const switchedMode = asTrack(current).getSettings?.()?.facingMode;
          if (!switchedMode || switchedMode === targetFacingMode) {
            asTrack(current).enabled = true;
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
        } catch {
          // Try simpler constraint or fall through to release + reacquire below.
        }
      }
    }

    // Fallback: natively release old track so Camera2 unlocks, then open requested lens.
    if (current) {
      stopAndReleaseTrack(current);
      asStream(this.localStream).removeTrack(current);
      await new Promise(r => setTimeout(r, 300));
    }
    let next: MediaStreamTrack | null = null;
    let lastError: unknown;
    for (let attempt = 0; attempt < 2 && !next; attempt++) {
      try {
        const stream = await getUserMedia({
          audio: false,
          video: videoConstraints(facing, quality),
        });
        const cand = asStream(stream).getVideoTracks()[0] ?? null;
        const candMode = cand ? asTrack(cand).getSettings?.()?.facingMode : undefined;
        if (cand && asTrack(cand).readyState !== 'ended' && (!candMode || candMode === targetFacingMode)) {
          next = cand;
        } else if (cand) {
          stopAndReleaseTrack(cand);
        }
      } catch (err) {
        lastError = err;
        next = null;
      }
      if (!next && attempt === 0) await new Promise(r => setTimeout(r, 350));
    }
    if (!next) {
      // Restore opposite lens so video doesn't stay black, while returning false so failure surfaces.
      const fallback = facing === 'front' ? 'rear' : 'front';
      try {
        const stream = await getUserMedia({
          audio: false,
          video: videoConstraints(fallback, quality),
        });
        const restored = asStream(stream).getVideoTracks()[0] ?? null;
        if (restored && this.localStream) {
          asTrack(restored).enabled = true;
          asStream(this.localStream).addTrack(restored);
          await this.publishTrack(restored, current);
          this.watchLocalVideoMute(this.localStream);
          this.update({
            cameraFacing: fallback,
            videoEnabled: true,
            localStreamUrl: asStream(this.localStream).toURL(),
            trackDiag: 'sender ' + diagOf(this.localStream),
            error: errMsg(lastError, `Could not switch to ${facing} camera.`),
          });
          return false;
        }
      } catch { /* handled below */ }
      this.update({error: errMsg(lastError, `Could not switch to ${facing} camera.`)});
      return false;
    }
    asTrack(next).enabled = true;
    asStream(this.localStream).addTrack(next);
    await this.publishTrack(next, current);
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
  private async handleControl(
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
      if (
        this.persistentAuth &&
        (command === 'AUDIO_ON' ||
          command === 'VIDEO_ON' ||
          command === 'CAMERA_FRONT' ||
          command === 'CAMERA_BACK')
      ) {
        const wantsVideo = command !== 'AUDIO_ON';
        try {
          if (wantsVideo) {
            this.videoStartedByRemote = true;
          }
          this.update({
            audioEnabled: true,
            videoEnabled: wantsVideo,
            ...(command === 'CAMERA_FRONT' || command === 'CAMERA_BACK'
              ? {cameraFacing: command === 'CAMERA_FRONT' ? 'front' : 'rear'}
              : {}),
            remotePermissions: {...ALL_PERMISSIONS},
            remoteCameraAllowed: true,
          });
          await this.startSessionExplicit();
          await this.offerToPeer(from, true);
          const hasVideo =
            Boolean(this.localStream) &&
            asStream(this.localStream as MediaStream).getVideoTracks().length > 0;
          if (wantsVideo && !hasVideo) {
            reject(this.snapshot.error || 'Camera could not start on sender.');
            return;
          }
          this.sendControlResult(from, command, true);
        } catch (err) {
          reject(errMsg(err, 'Could not start stream.'));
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
          const track = await this.ensureAudioTrack();
          if (track) {
            asTrack(track).enabled = true;
            this.update({audioEnabled: true, muted: false});
          }
          const pc = this.peers.get(from);
          if (!pc || asPeer(pc).connectionState !== 'connected') {
            await this.offerToPeer(from, true);
          }
          break;
        }
        case 'AUDIO_OFF':
          asStream(this.localStream)
            .getAudioTracks()
            .forEach(t => (asTrack(t).enabled = false));
          this.update({audioEnabled: false, muted: true});
          break;
        case 'VIDEO_ON': {
          this.videoStartedByRemote = true;
          const facing = this.defaultCameraFacing();
          const track = await this.ensureVideoTrack(facing, quality);
          if (!track) {
            reject(this.snapshot.error || 'Could not start camera on sender.');
            return;
          }
          asTrack(track).enabled = true;
          const pc = this.peers.get(from);
          if (!pc || asPeer(pc).connectionState !== 'connected') {
            await this.offerToPeer(from, true);
          }
          break;
        }
        case 'VIDEO_OFF':
          this.videoStartedByRemote = false;
          await this.stopVideoTrack();
          break;
        case 'CAMERA_FRONT':
        case 'CAMERA_BACK': {
          this.videoStartedByRemote = true;
          const switched = await this.switchCamera(
            command === 'CAMERA_FRONT' ? 'front' : 'rear',
            quality,
          );
          if (!switched) {
            reject(this.snapshot.error || 'Camera switch failed on sender.');
            return;
          }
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
      reject(errMsg(error));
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
      if (!ok && message) {
        this.pendingVideoError = message;
      }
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
        error: 'Sender offer had no SDP \u2014 signaling error. Tap Stop, then Play again.'});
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
    if (!this.signaling.connected) {
      this.signaling.ensureConnected(true);
    }
    const existingPc = this.peers.get(deviceId);
    if (existingPc) {
      const peerObj = asPeer(existingPc);
      const st = peerObj.signalingState;
      const cs = peerObj.connectionState;
      if (cs === 'closed' || cs === 'failed') {
        this.closePeer(deviceId);
      } else if (st === 'have-local-offer' || st === 'have-remote-offer') {
        const sentAgeMs = Date.now() - (this.lastOfferSentAt.get(deviceId) ?? 0);
        // If receiver never answered (>4s) or caller explicitly requested ICE restart
        // while not yet connected, recycle the stuck peer so a fresh offer goes out.
        if (cs !== 'connected' && (iceRestart || sentAgeMs > 4000)) {
          this.closePeer(deviceId);
        } else {
          this.pendingOfferDevices.add(deviceId);
          return;
        }
      }
    }
    let pc = this.peers.get(deviceId);
    if (!pc) {
      pc = this.createPeerConnection(deviceId);
      const peer = asPeer(pc);
      for (const track of asStream(this.localStream).getTracks()) {
        peer.addTrack(track, this.localStream);
      }
      const channel = peer.createDataChannel('securemic-control');
      this.wireChannel(deviceId, channel);
    }
    const peer = asPeer(pc);
    const senderTrackIds = new Set(peer.getSenders().map(sd=>sd.track?asTrack(sd.track).id:null));
    for (const track of asStream(this.localStream).getTracks()) {
      asTrack(track).enabled = true;
      if (!senderTrackIds.has(asTrack(track).id)) peer.addTrack(track, this.localStream);
    }
    this.update({trackDiag:'sender '+diagOf(this.localStream)});
    const offer = await withWebRtcTimeout(
      peer.createOffer({
        offerToReceiveAudio: false,
        offerToReceiveVideo: false,
        iceRestart,
      }),
      8000,
      'Peer createOffer timed out.',
    );
    const sdp = capVideoBitrate(preferOpus(offer.sdp ?? '', this.settings?.audioQuality));
    await withWebRtcTimeout(
      peer.setLocalDescription(
        new (rtc().RTCSessionDescription)({type: 'offer', sdp}),
      ),
      8000,
      'Peer setLocalDescription timed out.',
    );
    this.lastOfferSentAt.set(deviceId, Date.now());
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
      const msg = this.pendingVideoError;
      if (
        msg &&
        this.snapshot.role === 'sender' &&
        this.sessionActive &&
        this.localStream &&
        asStream(this.localStream).getVideoTracks().length === 0
      ) {
        this.pendingVideoError = null;
        this.sendControlResult(deviceId, 'VIDEO_ON', false, msg);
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
        this.restoreTracksAfterReconnect();
        if (this.sessionActive || this.snapshot.receiverAudioOn || this.snapshot.receiverVideoOn) {
          this.update({connectionState: 'LIVE', streamState: 'live',
            status: this.snapshot.role === 'sender' ? 'live' : 'listening'});
        }
      } else if (state === 'disconnected' || state === 'failed') {
        this.update({streamState: 'connecting',
          notice: 'Connection interrupted — reconnecting… (strict networks may need TURN)'});
        this.schedulePeerReconnect(deviceId);
      } else if (state === 'closed') {
        this.closePeer(deviceId);
      }
    };
    this.peers.set(deviceId, pc);
    return pc;
  }

  private async handleAnswer(payload: SdpPayload): Promise<void> {
    let shouldRenegotiate = false;
    await this.enqueueSignaling(payload.from, async () => {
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
      shouldRenegotiate = this.pendingOfferDevices.delete(payload.from);
    });
    if (shouldRenegotiate) {
      await this.offerToPeer(payload.from);
    }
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

  private enterReconnecting(): void {
    if (this.snapshot.connectionState === 'LIVE' || this.sessionActive) {
      if (!this.tracksBeforeReconnect && this.localStream) {
        this.tracksBeforeReconnect = {
          audio: this.snapshot.audioEnabled,
          video: this.snapshot.videoEnabled,
        };
        // Keep capture alive while reconnecting (screen lock / battery
        // saver socket drops): disabling tracks here left black video
        // after reconnect. FGS + notification stay visible.
      }
      this.update({connectionState: 'RECONNECTING', notice: 'Reconnecting…'});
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
      .forEach(t => (asTrack(t).enabled = before.audio));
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
      if (this.snapshot.role === 'sender' && this.sessionActive) {
        void this.offerToPeer(deviceId, true);
      } else if (this.snapshot.role === 'receiver') {
        this.signaling?.sendReconnectRequest(
          this.credentials?.deviceId ?? '',
          this.snapshot.sessionId ?? undefined,
        );
      }
    }, reconnectDelayMs(attempt));
    this.reconnectTimers.set(deviceId, timer);
  }

  private handleSignalingReconnect(): void {
    if (this.snapshot.connectionState !== 'RECONNECTING') {
      if (this.snapshot.role) {
        this.update({
          connectionState: this.sessionActive ? 'LIVE' : 'ONLINE',
        });
      }
      return;
    }
    this.update({notice: 'Signaling reconnected.'});
    if (this.snapshot.role === 'sender' && this.sessionActive) {
      for (const receiver of this.receivers.values()) {
        if (receiver.connected) {
          void this.offerToPeer(receiver.deviceId, true);
        }
      }
      this.restoreTracksAfterReconnect();
      this.update({connectionState: 'LIVE'});
    } else if (this.snapshot.role === 'receiver') {
      this.signaling?.sendReconnectRequest(
        this.credentials?.deviceId ?? '',
        this.snapshot.sessionId ?? undefined,
      );
    }
  }

  private handleSignalingDisconnect(reason: string): void {
    if (this.settings?.autoReconnect) {
      this.enterReconnecting();
      return;
    }
    void this.disconnect(`Connection lost (${reason}). Everything stopped.`);
  }

  private async handleSessionEnded(reason: string): Promise<void> {
    this.sessionActive = false;
    this.localStream &&
      asStream(this.localStream).getTracks().forEach(stopAndReleaseTrack);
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
      sessionId: null,
      connectionState: this.signaling?.connected ? 'ONLINE' : 'DISCONNECTED',
      receiverAudioOn: false,
      receiverVideoOn: false,
      listening: false,
      streamState: 'idle',
      localStreamUrl: null,
      remoteStreamUrl: null,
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
    this.pendingOfferDevices.delete(deviceId);
    this.lastOfferSentAt.delete(deviceId);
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
    for (const id of [...this.peers.keys()]) {
      this.closePeer(id);
    }
    this.receivers.clear();
    this.pendingOffer = null;
    this.pendingOfferDevices.clear();
    this.pendingVideoError = null;
    this.update({pendingPairing: null, pendingSessionRequest: null});
    this.sessionActive = false;
    this.videoStartedByRemote = false;
    this.localStream &&
      asStream(this.localStream).getTracks().forEach(stopAndReleaseTrack);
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
      try { await stopMicForegroundService(); } catch { /* best-effort */ }
      try { await stopConcurrentCameras(); } catch { /* best-effort */ }
    }
    this.update({...INITIAL, error: reason ?? null});
  }
}

export const secureMic = new SecureMicService();

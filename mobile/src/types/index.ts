export type Role = 'sender' | 'receiver';

/** Build-time role lock: locked builds are one of the two apps. */
export type AppRole = Role | 'unlocked';

/** Receiver-side account kinds. The Sender app has NO account at all. */
export type AccountRole = 'super_admin' | 'sub_receiver';

/**
 * Connection lifecycle shown to the user. LIVE means media is flowing
 * after an explicit start/approval — never reached automatically.
 */
export type ConnectionState =
  | 'ONLINE'
  | 'CONNECTING'
  | 'LIVE'
  | 'RECONNECTING'
  | 'DISCONNECTED'
  | 'PERMISSION_REQUIRED';

/** Legacy coarse status kept for the app header / status pill. */
export type MicStatus =
  | 'idle'
  | 'pairing'
  | 'paired'
  | 'starting'
  | 'live'
  | 'listening'
  | 'stopping'
  | 'error';

export type SyncState = 'synced' | 'reconnecting' | 'buffering' | 'paused_call' | 'online' | 'offline';

export type VideoQuality = '480p15' | '720p';
export type AudioQuality = 'opus-32' | 'opus-64';
export type CameraFacing = 'front' | 'rear' | 'both';

/** Remote-control commands a receiver may send to a paired sender. */
export type ControlCommand =
  | 'CAMERA_FRONT'
  | 'CAMERA_BACK'
  | 'CAMERA_BOTH'
  | 'VIDEO_ON'
  | 'VIDEO_OFF'
  | 'AUDIO_ON'
  | 'AUDIO_OFF';

/**
 * The three separately-grantable remote-access permissions. Granted
 * (a) when the sender approves a pairing, (b) again per session
 * request on the sender's Allow/Deny screen, and (c) by the Super
 * Admin when assigning a sender to a Sub Receiver. Effective
 * permission is the intersection; each layer can only narrow.
 */
export interface RemotePermissions {
  audio: boolean;
  video: boolean;
  cameraSwitch: boolean;
}

export const NO_PERMISSIONS: RemotePermissions = {
  audio: false,
  video: false,
  cameraSwitch: false,
};

export const ALL_PERMISSIONS: RemotePermissions = {
  audio: true,
  video: true,
  cameraSwitch: true,
};

/** Intersect two permission sets (a layer can only narrow). */
export function intersectPermissions(
  a: RemotePermissions,
  b: RemotePermissions,
): RemotePermissions {
  return {
    audio: a.audio && b.audio,
    video: a.video && b.video,
    cameraSwitch: a.cameraSwitch && b.cameraSwitch,
  };
}

/** Rotating token pair returned by every auth endpoint. */
export interface TokenPair {
  accessToken: string;
  refreshToken?: string;
  /** ISO timestamp when the access token expires, if the server says. */
  accessTokenExpiresAt?: string;
}

/**
 * Sender device credentials. Created automatically on first launch —
 * there is no login/signup/Google/email anywhere in the Sender app.
 * `deviceId` is generated on-device and bound to the crypto identity
 * in the platform Keystore/keychain (see security/keys.ts).
 */
export interface Credentials {
  deviceId: string;
  /** Access token (kept under the legacy name `token`). */
  token: string;
  refreshToken?: string;
  accessTokenExpiresAt?: string;
  deviceName: string;
  role: Role;
  publicKey?: string;
}

/** Receiver account session (Super Admin or Sub Receiver, ID + password). */
export interface AuthSession extends TokenPair {
  accountRole: AccountRole;
  userId: string;
  displayName?: string;
  /** Super Admin only. Never present in the Sender app. */
  email?: string;
  /** Sub Receiver only: the Receiver ID issued by the Super Admin. */
  receiverId?: string;
  /** Receiver-app device id used for signaling presence. */
  deviceId: string;
  /** Backend receiver device bound to this account, once paired. */
  receiverDeviceId?: string;
  /**
   * Device token for signaling (returned when the receiver device
   * is created at pairing). Account tokens do NOT authenticate
   * signaling; without this, decisions are polled over REST.
   */
  deviceToken?: string;
}

export interface PairedDevice {
  id: string;
  name: string;
  role?: Role;
  online?: boolean;
  platform?: string;
  lastSeenAt?: string;
  isThisDevice?: boolean;
  permissions?: RemotePermissions;
  pairedAt?: string;
  status?: string;
}

/** A paired receiver as shown on the Sender dashboard (persistent). */
export interface PairedReceiver {
  /** Pairing id if the backend exposes one, else the receiver id. */
  id: string;
  receiverId: string;
  name: string;
  accountRole?: AccountRole;
  online?: boolean;
  lastSeenAt?: string;
  pairedAt?: string;
  permissions: RemotePermissions;
  status?: string;
}

/** A sender device as shown on the Receiver dashboard. */
export interface SenderDevice {
  id: string;
  deviceId: string;
  name: string;
  online: boolean;
  platform?: string;
  model?: string;
  appVersion?: string;
  batteryLevel?: number;
  isCharging?: boolean | null;
  syncState?: SyncState | string | null;
  lastSyncAt?: string | null;
  bufferedChunks?: number;
  lastSeenAt?: string;
  pairedAt?: string;
  /** 'paired' | 'pending' | 'revoked' | backend-specific string. */
  status?: string;
  /** Permissions effective for the signed-in receiver. */
  permissions: RemotePermissions;
  /** Sub Receiver assignment expiry (ISO), if any. */
  assignmentExpiresAt?: string;
  /** Whether a session is currently live on this sender. */
  sessionActive?: boolean;
}

export interface SenderAssignment {
  id?: string;
  receiverAccountId?: string;
  senderDeviceId: string;
  senderName?: string;
  permissions: RemotePermissions;
  /** ISO timestamp; null/undefined = no expiry. */
  expiresAt?: string | null;
}

/** A Sub Receiver account managed by the Super Admin. */
export interface SubReceiver {
  id: string;
  receiverId: string;
  name: string;
  enabled: boolean;
  createdAt?: string;
  lastLoginAt?: string;
  /** ISO timestamp; null/undefined = account does not expire. */
  expiresAt?: string | null;
  assignments: SenderAssignment[];
}

export interface LogEntry {
  id: string;
  at?: string;
  actor?: string;
  action: string;
  detail?: string;
  senderDeviceId?: string;
  receiverId?: string;
}

export interface PairingCreateResult {
  /** 6-digit code (sender-created: typed on receiver; receiver-created: typed on sender). */
  code: string;
  pairingId?: string;
  expiresAt?: string;
  expiresInSeconds?: number;
  /** Receiver-created code: receiver device bound to the account. */
  receiverDeviceId?: string;
  /** Present only when that receiver device was just created. */
  deviceToken?: string;
}

export interface PairingJoinResult {
  pairingId: string;
  senderDeviceId?: string;
  senderName?: string;
  status?: string;
  receiverDeviceId?: string;
  receiverName?: string;
  deviceToken?: string;
}

/** Pending pairing request awaiting the sender's Allow/Deny. */
export interface PairingRequest {
  pairingId: string;
  receiverId?: string;
  receiverName: string;
  accountRole?: AccountRole;
  requestedPermissions?: RemotePermissions;
  requestedAt?: string;
}

/** Per-request remote-access (session) request awaiting sender approval. */
export interface RemoteAccessRequest {
  requestId: string;
  sessionId?: string;
  receiverId?: string;
  receiverName: string;
  accountRole?: AccountRole;
  requestedPermissions: RemotePermissions;
  requestedAt?: string;
}

export interface SessionRequestResult {
  requestId: string;
  sessionId?: string;
  status: 'awaiting_approval' | 'approved' | 'denied' | string;
  senderDeviceId?: string;
  receiverDeviceId?: string;
  deviceToken?: string;
}

export interface SessionFlags {
  remoteCameraAllowed: boolean;
  audioEnabled: boolean;
  videoEnabled: boolean;
  permissions?: RemotePermissions;
}

export interface SessionStatus extends Partial<SessionFlags> {
  active: boolean;
  sessionId?: string;
  receiverCount?: number;
}

export interface IceServerConfig {
  urls: string | string[];
  username?: string;
  credential?: string;
}

/**
 * Every signaling/control message carries a fresh nonce + timestamp so
 * the peer can reject replays and stale messages.
 */
export interface SignalingEnvelope {
  nonce: string;
  timestamp: number;
}

export interface DevicePresencePayload extends Partial<SignalingEnvelope> {
  deviceId: string;
  name?: string;
  role?: Role;
}

export interface DeviceTelemetryPayload {
  deviceId: string;
  role?: Role;
  online?: boolean;
  batteryLevel?: number | null;
  isCharging?: boolean | null;
  syncState?: SyncState | string | null;
  lastSyncAt?: number | string | null;
  bufferedChunks?: number;
}

export interface SyncAckPayload {
  ok?: boolean;
  serverTime?: number;
  syncState?: SyncState | string;
  lastSyncAt?: number;
}

export interface PairingRequestPayload extends Partial<SignalingEnvelope> {
  pairingId: string;
  receiver?: {deviceId?: string; name?: string};
  sender?: {deviceId?: string; name?: string};
  receiverDeviceId?: string;
  receiverId?: string;
  receiverName?: string;
  deviceId?: string;
  name?: string;
  accountRole?: AccountRole;
  requestedPermissions?: RemotePermissions;
  permissions?: RemotePermissions;
}

export interface PairingApprovedPayload extends Partial<SignalingEnvelope> {
  pairingId?: string;
  receiver?: {deviceId?: string; name?: string};
  sender?: {deviceId?: string; name?: string};
  senderDeviceId?: string;
  senderName?: string;
  receiverDeviceId?: string;
  receiverId?: string;
  receiverName?: string;
  permissions?: RemotePermissions;
}

export interface SessionCreatedPayload extends Partial<SignalingEnvelope> {
  sessionId?: string;
  session?: {id?: string; senderId?: string};
  senderDeviceId?: string;
  permissions?: RemotePermissions;
}

export interface SessionEndedPayload extends Partial<SignalingEnvelope> {
  sessionId?: string;
  reason?: string;
}

/** Receiver -> sender: please approve this remote-access request. */
export interface SessionRequestPayload extends Partial<SignalingEnvelope> {
  requestId?: string;
  request?: {
    id?: string;
    requestId?: string;
    sessionId?: string;
    receiverDeviceId?: string;
    receiverAccountId?: string;
    senderDeviceId?: string;
    permissions?: RemotePermissions;
    status?: string;
  };
  sessionId?: string;
  receiverId?: string;
  receiverDeviceId?: string;
  receiverName?: string;
  name?: string;
  accountRole?: AccountRole;
  requestedPermissions?: RemotePermissions;
  permissions?: RemotePermissions;
}

/** Sender -> receiver: the Allow/Deny decision for a session request. */
export interface SessionDecisionPayload extends Partial<SignalingEnvelope> {
  requestId?: string;
  request?: {
    id?: string;
    requestId?: string;
    sessionId?: string;
    senderDeviceId?: string;
    permissions?: RemotePermissions;
    status?: string;
  };
  session?: {id?: string; senderId?: string};
  sessionId?: string;
  senderDeviceId?: string;
  approved?: boolean;
  permissions?: RemotePermissions;
  reason?: string;
}

export interface ReceiverPresencePayload extends Partial<SignalingEnvelope> {
  deviceId: string;
  name?: string;
}

export interface SdpPayload extends SignalingEnvelope {
  sessionId?: string;
  from: string;
  to: string;
  sdp: string;
  type: 'offer' | 'answer';
}

export interface IcePayload extends SignalingEnvelope {
  sessionId?: string;
  from: string;
  to: string;
  candidate: {
    candidate: string;
    sdpMid: string | null;
    sdpMLineIndex: number | null;
  } | null; // null = end-of-candidates
}

export interface ControlPayload extends SignalingEnvelope {
  from: string;
  to?: string;
  sessionId?: string;
  command: ControlCommand;
  quality?: VideoQuality;
}

export interface ControlResultPayload extends Partial<SignalingEnvelope> {
  from?: string;
  command?: ControlCommand;
  ok?: boolean;
  message?: string;
  cameraFacing?: CameraFacing | null;
  audioEnabled?: boolean;
  videoEnabled?: boolean;
}

export interface ReconnectRequestPayload extends Partial<SignalingEnvelope> {
  from: string;
  sessionId?: string;
}

/** Legacy local-PIN bundle type (PIN UI removed; kept for stored data). */
export interface PinHashBundle {
  algorithm: 'sha256-iterated';
  iterations: number;
  saltHex: string;
  hashHex: string;
}

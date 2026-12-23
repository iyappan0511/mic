import {io, Socket} from 'socket.io-client';
import {SOCKET_URL} from '../config';
import {makeEnvelope, validateEnvelope} from '../security/envelope';
import type {
  ControlPayload,
  ControlResultPayload,
  DevicePresencePayload,
  IcePayload,
  PairingApprovedPayload,
  PairingRequestPayload,
  AccountRole,
  ReceiverPresencePayload,
  ReconnectRequestPayload,
  Role,
  SdpPayload,
  SessionCreatedPayload,
  SessionDecisionPayload,
  SessionEndedPayload,
  SessionRequestPayload,
} from '../types';

/**
 * Socket events (backend contract, exact names):
 *   device_online / device_offline
 *   pairing_request / pairing_approved / pairing_denied
 *   session_request / session_approved / session_denied
 *   session_created / session_ended
 *   receiver_connected / receiver_disconnected
 *   permissions_updated / device_revoked
 *   webrtc_offer / webrtc_answer / ice_candidate
 *   camera_control / audio_control
 *   reconnect_request
 * Every message we emit carries nonce + timestamp; inbound peer
 * signaling/control messages must pass the replay guard.
 */
export interface SignalingHandlers {
  onDeviceOnline?: (payload: DevicePresencePayload) => void;
  onDeviceOffline?: (payload: DevicePresencePayload) => void;
  onPairingRequest?: (payload: PairingRequestPayload) => void;
  onPairingApproved?: (payload: PairingApprovedPayload) => void;
  onPairingDenied?: (payload: PairingApprovedPayload) => void;
  onSessionRequest?: (payload: SessionRequestPayload) => void;
  onSessionApproved?: (payload: SessionDecisionPayload) => void;
  onSessionDenied?: (payload: SessionDecisionPayload) => void;
  onPermissionsUpdated?: (payload: SessionDecisionPayload) => void;
  onDeviceRevoked?: (payload: DevicePresencePayload) => void;
  onSessionCreated?: (payload: SessionCreatedPayload) => void;
  onSessionEnded?: (payload: SessionEndedPayload) => void;
  onReceiverConnected?: (payload: ReceiverPresencePayload) => void;
  onReceiverDisconnected?: (payload: ReceiverPresencePayload) => void;
  onOffer?: (payload: SdpPayload) => void;
  onAnswer?: (payload: SdpPayload) => void;
  onIceCandidate?: (payload: IcePayload) => void;
  onCameraControl?: (payload: ControlPayload) => void;
  onAudioControl?: (payload: ControlPayload) => void;
  onControlResult?: (payload: ControlResultPayload) => void;
  onReconnectRequest?: (payload: ReconnectRequestPayload) => void;
  onConnect?: () => void;
  onReconnecting?: (attempt: number, delayMs: number) => void;
  onDisconnect?: (reason: string) => void;
  onConnectError?: (error: Error) => void;
}

const MAX_RECONNECT_ATTEMPTS = Number.POSITIVE_INFINITY; // persistent until revoke/uninstall; delay capped 30s
const STALE_SOCKET_MS = 75000;
const HEARTBEAT_VERIFY_MS = 4500;

/** Exponential backoff: 1s, 2s, 4s … capped at 30s, ±20% jitter. */
export function reconnectDelayMs(attempt: number): number {
  const base = Math.min(8000, 1000 * 2 ** Math.max(0, attempt - 1)); // Quickshare24: 1s,2s,4s,8s cap
  return Math.round(base * (0.8 + Math.random() * 0.4));
}

/**
 * Socket.IO signaling client. Media never passes through here — only
 * session setup, SDP/ICE, and control messages (media is peer-to-peer
 * DTLS-SRTP).
 *
 * Reconnection: manual exponential backoff, only when the user enabled
 * auto-reconnect in Settings AND only to restore signaling for a
 * session the user already explicitly started/joined. It never starts
 * mic/camera/listening by itself; the WebRTC layer keeps tracks
 * disabled while reconnecting and fails closed after the attempt cap.
 */
export class SignalingClient {
  private socket: Socket | null = null;
  private handlers: SignalingHandlers = {};
  private params: {token: string; deviceId: string; role: Role; accountRole?: AccountRole} | null = null;
  private autoReconnect = true;
  private intentionalClose = false;
  private connecting = false;
  private reconnectAttempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private verifyTimer: ReturnType<typeof setTimeout> | null = null;
  private lastInboundAt = 0;
  private telemetryProvider: (() => Record<string, unknown>) | null = null;

  setHandlers(handlers: SignalingHandlers): void {
    this.handlers = handlers;
  }

  setTelemetryProvider(provider: (() => Record<string, unknown>) | null): void {
    this.telemetryProvider = provider;
  }

  sendHeartbeat(onAck?: () => void): void {
    if (this.socket?.connected) {
      try {
        const extra = this.telemetryProvider ? this.telemetryProvider() : {};
        this.socket.emit('presence_heartbeat', extra, () => {
          this.lastInboundAt = Date.now();
          if (this.verifyTimer) {
            clearTimeout(this.verifyTimer);
            this.verifyTimer = null;
          }
          onAck?.();
        });
      } catch {}
    }
  }

  setAutoReconnect(enabled: boolean): void {
    this.autoReconnect = enabled;
    if (!enabled && this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  get connected(): boolean {
    return !!this.socket?.connected;
  }

  get reconnectPending(): boolean {
    return this.reconnectTimer !== null;
  }

  /**
   * Watchdog entry point (persistent sender): revive a dead socket
   * without resetting backoff or tearing down handlers. Covers the
   * cases the internal loop cannot: autoReconnect was off when the
   * drop happened, or a connect_error arrived with no disconnect
   * event to schedule from. No-op when connected, already retrying,
   * never configured, or intentionally disconnected (Revoke/Stop).
   */
  ensureConnected(forceImmediate = false): void {
    if (
      this.socket?.connected &&
      this.lastInboundAt > 0 &&
      Date.now() - this.lastInboundAt > STALE_SOCKET_MS
    ) {
      this.teardownDeadSocket();
    }
    if (this.intentionalClose || !this.params || this.socket?.connected || this.connecting) {
      return;
    }
    this.autoReconnect = true;
    // Network-return / foreground fast path: bypass pending backoff.
    // Periodic watchdogs leave an active backoff timer intact so they
    // don't abort an in-flight attempt every few seconds.
    if (this.reconnectTimer) {
      if (!forceImmediate) {
        return;
      }
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
      this.reconnectAttempt = 0;
      this.socket?.removeAllListeners();
      this.socket?.disconnect();
      void this.openSocket(false);
      return;
    }
    this.scheduleReconnect();
  }

  /** Force an active probe on wake/network return so half-open sockets recover fast. */
  verifyAliveOrReconnect(): void {
    if (this.intentionalClose || !this.params) {
      return;
    }
    if (!this.socket?.connected) {
      this.ensureConnected(true);
      return;
    }
    if (this.lastInboundAt > 0 && Date.now() - this.lastInboundAt > STALE_SOCKET_MS) {
      this.teardownDeadSocket();
      this.ensureConnected(true);
      return;
    }
    if (this.verifyTimer) {
      return;
    }
    const probeSocket = this.socket;
    this.verifyTimer = setTimeout(() => {
      this.verifyTimer = null;
      if (this.socket === probeSocket && !this.intentionalClose) {
        this.teardownDeadSocket();
        this.ensureConnected(true);
      }
    }, HEARTBEAT_VERIFY_MS);
    this.sendHeartbeat();
  }

  private teardownDeadSocket(): void {
    if (this.verifyTimer) {
      clearTimeout(this.verifyTimer);
      this.verifyTimer = null;
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    this.connecting = false;
    if (this.socket) {
      this.socket.removeAllListeners();
      this.socket.disconnect();
      this.socket = null;
    }
  }

  connect(params: {
    token: string;
    deviceId: string;
    role: Role;
    accountRole?: AccountRole;
    autoReconnect?: boolean;
  }): Promise<void> {
    this.disconnect();
    this.params = params;
    this.autoReconnect = params.autoReconnect ?? true;
    this.intentionalClose = false;
    this.reconnectAttempt = 0;
    return this.openSocket(true);
  }

  private openSocket(isInitial: boolean): Promise<void> {
    const params = this.params;
    if (!params) {
      return Promise.reject(new Error('Signaling not configured.'));
    }
    this.connecting = true;
    return new Promise((resolve, reject) => {
      const socket = io(SOCKET_URL, {
        transports: ['websocket'],
        reconnection: false, // manual backoff below
        timeout: 8000,
        auth: {token: params.token, deviceId: params.deviceId, role: params.role, accountRole: params.accountRole},
      });
      this.socket = socket;
      let settled = false;
      const connectSafetyTimer = setTimeout(() => {
        if (this.socket === socket && !socket.connected) {
          this.connecting = false;
        }
      }, 9500);

      const sockAny = socket as unknown as {
        onAny?: (cb: () => void) => void;
        io?: {
          on?: (ev: string, cb: () => void) => void;
          engine?: {on?: (ev: string, cb: () => void) => void};
        };
      };
      sockAny.onAny?.(() => {
        this.lastInboundAt = Date.now();
        if (this.verifyTimer) {
          clearTimeout(this.verifyTimer);
          this.verifyTimer = null;
        }
      });
      try {
        sockAny.io?.on?.('packet', () => {
          this.lastInboundAt = Date.now();
        });
        sockAny.io?.engine?.on?.('packet', () => {
          this.lastInboundAt = Date.now();
        });
      } catch {
        // ignore
      }

      socket.on('connect', () => {
        clearTimeout(connectSafetyTimer);
        this.lastInboundAt = Date.now();
        this.connecting = false;
        this.reconnectAttempt = 0;
        if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
        this.sendHeartbeat();
        this.heartbeatTimer = setInterval(() => {
          this.sendHeartbeat();
        }, 10000);
        this.handlers.onConnect?.();
        if (!settled) {
          settled = true;
          resolve();
        }
      });
      socket.on('sync_ack', () => {
        this.lastInboundAt = Date.now();
        if (this.verifyTimer) {
          clearTimeout(this.verifyTimer);
          this.verifyTimer = null;
        }
      });
      socket.on('connect_error', (error: Error) => {
        clearTimeout(connectSafetyTimer);
        this.connecting = false;
        if (this.heartbeatTimer) {
          clearInterval(this.heartbeatTimer);
          this.heartbeatTimer = null;
        }
        this.handlers.onConnectError?.(error);
        if (!settled) {
          settled = true;
          if (isInitial) {
            reject(error);
          } else {
            resolve(); // retry loop continues via scheduleReconnect
          }
        }
        this.scheduleReconnect();
      });
      socket.on('disconnect', (reason: string) => {
        clearTimeout(connectSafetyTimer);
        this.connecting = false;
        if (this.heartbeatTimer) {
          clearInterval(this.heartbeatTimer);
          this.heartbeatTimer = null;
        }
        if (this.intentionalClose) {
          return;
        }
        this.handlers.onDisconnect?.(reason);
        this.scheduleReconnect();
      });

      socket.on('device_online', (p: DevicePresencePayload) =>
        this.handlers.onDeviceOnline?.(p),
      );
      socket.on('device_offline', (p: DevicePresencePayload) =>
        this.handlers.onDeviceOffline?.(p),
      );
      socket.on('pairing_request', (p: PairingRequestPayload) =>
        this.handlers.onPairingRequest?.(p),
      );
      socket.on('pairing_approved', (p: PairingApprovedPayload) =>
        this.handlers.onPairingApproved?.(p),
      );
      socket.on('pairing_denied', (p: PairingApprovedPayload) =>
        this.handlers.onPairingDenied?.(p),
      );
      socket.on('session_request', (p: SessionRequestPayload) =>
        this.handlers.onSessionRequest?.(p),
      );
      socket.on('session_approved', (p: SessionDecisionPayload) =>
        this.handlers.onSessionApproved?.(p),
      );
      socket.on('session_denied', (p: SessionDecisionPayload) =>
        this.handlers.onSessionDenied?.(p),
      );
      socket.on('permissions_updated', (p: SessionDecisionPayload) =>
        this.handlers.onPermissionsUpdated?.(p),
      );
      socket.on('device_revoked', (p: DevicePresencePayload) =>
        this.handlers.onDeviceRevoked?.(p),
      );
      socket.on('session_created', (p: SessionCreatedPayload) =>
        this.handlers.onSessionCreated?.(p),
      );
      socket.on('session_ended', (p: SessionEndedPayload) =>
        this.handlers.onSessionEnded?.(p),
      );
      socket.on('receiver_connected', (p: ReceiverPresencePayload) =>
        this.handlers.onReceiverConnected?.(p),
      );
      socket.on('receiver_disconnected', (p: ReceiverPresencePayload) =>
        this.handlers.onReceiverDisconnected?.(p),
      );
      // Peer signaling/control: replay guard is mandatory.
      // Normalize: backend relays SDP/ICE under `payload` (and now
      // also `sdp`/`candidate`). Reading only p.sdp meant offers
      // arrived with sdp===undefined and were never answered.
      const normSdp = (p: SdpPayload & {payload?: unknown}): SdpPayload => ({
        ...p,
        sdp:
          p.sdp ??
          (typeof p.payload === 'string'
            ? p.payload
            : ((p.payload as {sdp?: string} | undefined)?.sdp ?? '')),
      });
      socket.on('webrtc_offer', (p: SdpPayload & {payload?: unknown}) => {
        if (validateEnvelope(p)) {
          this.handlers.onOffer?.(normSdp(p));
        }
      });
      socket.on('webrtc_answer', (p: SdpPayload & {payload?: unknown}) => {
        if (validateEnvelope(p)) {
          this.handlers.onAnswer?.(normSdp(p));
        }
      });
      socket.on('ice_candidate', (p: IcePayload & {payload?: unknown}) => {
        if (validateEnvelope(p)) {
          this.handlers.onIceCandidate?.({
            ...p,
            candidate:
              p.candidate ??
              ((p.payload as IcePayload['candidate']) ?? null),
          });
        }
      });
      socket.on('camera_control', (p: ControlPayload & ControlResultPayload) => {
        if (p.command && validateEnvelope(p)) {
          this.handlers.onCameraControl?.(p as ControlPayload);
        } else if (!p.command) {
          this.handlers.onControlResult?.(p);
        }
      });
      socket.on('audio_control', (p: ControlPayload & ControlResultPayload) => {
        if (p.command && validateEnvelope(p)) {
          this.handlers.onAudioControl?.(p as ControlPayload);
        } else if (!p.command) {
          this.handlers.onControlResult?.(p);
        }
      });
      socket.on('reconnect_request', (p: ReconnectRequestPayload) => {
        if (validateEnvelope(p)) {
          this.handlers.onReconnectRequest?.(p);
        }
      });
    });
  }

  private scheduleReconnect(): void {
    if (
      this.intentionalClose ||
      !this.autoReconnect ||
      this.reconnectTimer ||
      this.socket?.connected
    ) {
      return;
    }
    if (this.reconnectAttempt >= MAX_RECONNECT_ATTEMPTS) {
      this.handlers.onDisconnect?.('Reconnect attempts exhausted.');
      return;
    }
    this.reconnectAttempt += 1;
    const delay = reconnectDelayMs(this.reconnectAttempt);
    this.handlers.onReconnecting?.(this.reconnectAttempt, delay);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.intentionalClose) {
        return;
      }
      this.socket?.removeAllListeners();
      this.socket?.disconnect();
      void this.openSocket(false);
    }, delay);
  }

  /** Emit with a fresh nonce + timestamp. Returns false if offline. */
  emit(event: string, payload: Record<string, unknown>): boolean {
    if (!this.socket?.connected) {
      return false;
    }
    this.socket.emit(event, {...payload, ...makeEnvelope()});
    return true;
  }

  sendOffer(payload: Omit<SdpPayload, 'nonce' | 'timestamp' | 'type'>): void {
    this.emit('webrtc_offer', {...payload, type: 'offer'});
  }

  sendAnswer(payload: Omit<SdpPayload, 'nonce' | 'timestamp' | 'type'>): void {
    this.emit('webrtc_answer', {...payload, type: 'answer'});
  }

  sendIceCandidate(payload: Omit<IcePayload, 'nonce' | 'timestamp'>): void {
    this.emit('ice_candidate', {...payload});
  }

  sendCameraControl(payload: Omit<ControlPayload, 'nonce' | 'timestamp'>): boolean {
    return this.emit('camera_control', {...payload});
  }

  sendAudioControl(payload: Omit<ControlPayload, 'nonce' | 'timestamp'>): boolean {
    return this.emit('audio_control', {...payload});
  }

  sendControlResult(
    event: 'camera_control' | 'audio_control',
    payload: Record<string, unknown>,
  ): void {
    this.emit(event, payload);
  }

  sendReconnectRequest(from: string, sessionId?: string): void {
    this.emit('reconnect_request', {from, sessionId});
  }

  /**
   * Refresh-token rotation: swap the access token used for the next
   * (re)connect. A live socket keeps its already-authenticated
   * session; if the server drops it for auth, the reconnect loop
   * picks up the new token instead of the rotated-out one.
   */
  updateToken(token: string): void {
    if (this.params) {
      this.params = {...this.params, token};
    }
  }

  disconnect(): void {
    this.intentionalClose = true;
    this.connecting = false;
    if (this.verifyTimer) {
      clearTimeout(this.verifyTimer);
      this.verifyTimer = null;
    }
    if (this.heartbeatTimer) { clearInterval(this.heartbeatTimer); this.heartbeatTimer = null; }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.socket) {
      this.socket.removeAllListeners();
      this.socket.disconnect();
      this.socket = null;
    }
  }
}

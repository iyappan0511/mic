import {API_BASE_URL} from '../config';
import type {
  AccountRole,
  AuthSession,
  Credentials,
  LogEntry,
  PairedDevice,
  PairedReceiver,
  PairingCreateResult,
  PairingJoinResult,
  PairingRequest,
  RemoteAccessRequest,
  RemotePermissions,
  SenderAssignment,
  SenderDevice,
  SessionFlags,
  SessionRequestResult,
  SessionStatus,
  SubReceiver,
  TokenPair,
} from '../types';
import {ALL_PERMISSIONS, NO_PERMISSIONS} from '../types';

export class ApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

/**
 * Tunnel-restart hardening: key flows (login/auto-session, pairing
 * code, device list, connect) auto-retry on gateway errors
 * (502/503/504 — e.g. srv.us while the tunnel restarts) and on
 * network failures, up to 5 retries with 2/4/6/8/10s backoff, so the
 * user never sees a raw 503 during a tunnel restart. Other errors
 * (4xx etc.) fail immediately as before.
 */
const RETRY_BACKOFF_MS = [1000, 2000, 3000, 5000, 8000]; // Quickshare24 fast retry

function isRetryable(error: unknown): boolean {
  if (error instanceof ApiError) {
    return error.status === 502 || error.status === 503 || error.status === 504;
  }
  // fetch() network failure / abort surfaces as a non-ApiError.
  return error instanceof Error;
}

async function withRetry<T>(work: () => Promise<T>): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= RETRY_BACKOFF_MS.length; attempt++) {
    try {
      return await work();
    } catch (error) {
      lastError = error;
      if (attempt >= RETRY_BACKOFF_MS.length || !isRetryable(error)) {
        throw error;
      }
      await new Promise(resolve => setTimeout(resolve, RETRY_BACKOFF_MS[attempt]));
    }
  }
  throw lastError;
}

type Json = Record<string, unknown>;

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}
function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}
function bool(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}
function dateStr(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return new Date(value).toISOString();
  }
  return str(value);
}
function obj(value: unknown): Json {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Json)
    : {};
}
function list(value: unknown, ...keys: string[]): Json[] {
  if (Array.isArray(value)) {
    return value.filter(v => v && typeof v === 'object') as Json[];
  }
  const root = obj(value);
  for (const key of keys) {
    if (Array.isArray(root[key])) {
      return (root[key] as unknown[]).filter(
        v => v && typeof v === 'object',
      ) as Json[];
    }
  }
  return [];
}

/** Accept {audio,video,cameraSwitch} plus common alias spellings. */
export function normalizePermissions(
  raw: unknown,
  fallback: RemotePermissions = NO_PERMISSIONS,
): RemotePermissions {
  const p = obj(raw);
  if (Object.keys(p).length === 0) {
    return {...fallback};
  }
  return {
    audio: bool(p.audio) ?? bool(p.audioAllowed) ?? bool(p.canAudio) ?? fallback.audio,
    video: bool(p.video) ?? bool(p.videoAllowed) ?? bool(p.canVideo) ?? fallback.video,
    cameraSwitch:
      bool(p.cameraSwitch) ??
      bool(p.camera_switch) ??
      bool(p.remoteCameraAllowed) ??
      bool(p.canSwitchCamera) ??
      fallback.cameraSwitch,
  };
}

function normalizeTokens(raw: Json): TokenPair | null {
  const root = obj(raw.tokens) && Object.keys(obj(raw.tokens)).length
    ? {...raw, ...obj(raw.tokens)}
    : raw;
  const accessToken =
    str(root.accessToken) ?? str(root.token) ?? str(root.access_token);
  if (!accessToken) {
    return null;
  }
  const expiresIn = num(root.expiresIn) ?? num(root.expiresInSeconds);
  return {
    accessToken,
    refreshToken: str(root.refreshToken) ?? str(root.refresh_token),
    accessTokenExpiresAt:
      str(root.accessTokenExpiresAt) ??
      dateStr(root.expiresAt) ??
      (expiresIn ? new Date(Date.now() + expiresIn * 1000).toISOString() : undefined),
  };
}

function normalizeSender(raw: Json): SenderDevice {
  const deviceId = str(raw.deviceId) ?? str(raw.id) ?? str(raw.senderDeviceId) ?? '';
  const assignment = obj(raw.assignment);
  return {
    id: str(raw.id) ?? deviceId,
    deviceId,
    name: str(raw.name) ?? str(raw.deviceName) ?? str(raw.senderName) ?? deviceId,
    online: bool(raw.online) ?? bool(raw.isOnline) ?? false,
    platform: str(raw.platform),
    model: str(raw.model) ?? str(raw.deviceModel) ?? undefined,
    appVersion: str(raw.appVersion),
    batteryLevel: num(raw.batteryLevel) ?? num(raw.battery),
    isCharging: bool(raw.isCharging) ?? null,
    syncState: str(raw.syncState) ?? null,
    lastSyncAt: dateStr(raw.lastSyncAt) ?? dateStr(raw.lastSeenAt) ?? null,
    bufferedChunks: num(raw.bufferedChunks),
    lastSeenAt: dateStr(raw.lastSeenAt) ?? dateStr(raw.lastSeen),
    pairedAt: dateStr(raw.pairedAt) ?? dateStr(raw.createdAt),
    status:
      'pairingStatus' in raw
        ? (str(raw.pairingStatus) ?? 'not_paired')
        : str(raw.status),
    permissions: normalizePermissions(
      raw.permissions ?? assignment.permissions,
      ALL_PERMISSIONS,
    ),
    assignmentExpiresAt:
      dateStr(raw.assignmentExpiresAt) ??
      dateStr(raw.expiresAt) ??
      dateStr(assignment.expiresAt) ??
      undefined,
    sessionActive: bool(raw.sessionActive) ?? bool(raw.isLive),
  };
}

function normalizePairedReceiver(raw: Json): PairedReceiver {
  const receiverId =
    str(raw.receiverDeviceId) ?? str(raw.deviceId) ?? str(raw.receiverId) ?? str(raw.id) ?? '';
  const role = str(raw.accountRole) ?? str(raw.role);
  return {
    id: str(raw.pairingId) ?? str(raw.id) ?? receiverId,
    receiverId,
    name:
      str(raw.receiverName) ?? str(raw.displayName) ?? str(raw.name) ?? receiverId,
    accountRole:
      role === 'super_admin' || role === 'sub_receiver' ? role : undefined,
    online: bool(raw.online) ?? bool(raw.isOnline),
    lastSeenAt: dateStr(raw.lastSeenAt),
    pairedAt: dateStr(raw.pairedAt) ?? dateStr(raw.createdAt),
    permissions: normalizePermissions(raw.permissions, ALL_PERMISSIONS),
    status: str(raw.pairingStatus) ?? str(raw.status),
  };
}

function normalizeAssignment(raw: Json): SenderAssignment {
  return {
    id: str(raw.id) ?? str(raw.assignmentId),
    receiverAccountId: str(raw.receiverAccountId),
    senderDeviceId:
      str(raw.senderDeviceId) ?? str(raw.deviceId) ?? str(raw.senderId) ?? '',
    senderName: str(raw.senderName) ?? str(raw.name),
    permissions: normalizePermissions(raw.permissions),
    expiresAt: dateStr(raw.expiresAt) ?? null,
  };
}

function normalizeSubReceiver(raw: Json): SubReceiver {
  const id = str(raw.id) ?? str(raw.receiverId) ?? '';
  return {
    id,
    receiverId: str(raw.receiverId) ?? id,
    name: str(raw.displayName) ?? str(raw.name) ?? id,
    enabled: bool(raw.enabled) ?? (str(raw.status) !== 'disabled'),
    createdAt: dateStr(raw.createdAt),
    lastLoginAt: dateStr(raw.lastLoginAt),
    expiresAt: dateStr(raw.expiresAt) ?? null,
    assignments: list(raw.assignments, 'assignments', 'senders')
      .map(normalizeAssignment)
      .filter(a => a.senderDeviceId),
  };
}

function normalizeLog(raw: Json, index: number): LogEntry {
  return {
    id: str(raw.id) ?? `log-${index}`,
    at: dateStr(raw.at) ?? dateStr(raw.createdAt) ?? dateStr(raw.timestamp),
    actor:
      str(raw.actor) ??
      str(raw.actorName) ??
      str(raw.receiverName) ??
      str(raw.actorId),
    action: str(raw.action) ?? str(raw.event) ?? str(raw.type) ?? 'event',
    detail:
      str(raw.detail) ??
      str(raw.message) ??
      str(raw.description) ??
      (raw.metadata && Object.keys(obj(raw.metadata)).length
        ? JSON.stringify(raw.metadata)
        : undefined),
    senderDeviceId: str(raw.senderDeviceId) ?? str(raw.deviceId),
    receiverId: str(raw.receiverId),
  };
}

export interface ApiClientOptions {
  accessToken?: string | null;
  refreshToken?: string | null;
  accessTokenExpiresAt?: string;
  /** Called after every refresh rotation so the caller can persist. */
  onTokensRotated?: (tokens: TokenPair) => void | Promise<void>;
  /** Called when refresh fails / session is revoked: force sign-out. */
  onAuthExpired?: () => void;
  /** Extra headers per request (e.g. Firebase App Check token). */
  extraHeaders?: () => Promise<Record<string, string>>;
}

/**
 * REST client (base: `<host>/api`).
 *
 * Sender (no account — device identity only):
 *   POST /sender/register {deviceId, publicKey, deviceName, platform,…}
 *   POST /sender/pairing-code -> {code (6 digits), expiresAt}
 *   POST /sender/pairing/approve {pairingId, permissions} (Allow)
 *   POST /sender/pairing/deny {pairingId} (Deny)
 *   GET  /sender/devices              persistent paired receivers
 *   DELETE /sender/devices/:id        revoke a paired receiver
 *   GET  /sender/pairing/requests + /sessions/requests (pending)
 *   POST /sessions/request/:id/approve|deny {permissions}
 *   POST /session/start|stop, GET /session/status (explicit Start/Stop)
 *
 * Receiver accounts:
 *   POST /auth/receiver/login {receiverId,password}  ID+password only
 *   POST /auth/sub/login {receiverId, password}  Sub Receiver
 *   POST /auth/refresh {refreshToken}        rotation (see below)
 *   POST /auth/logout
 *   POST /receiver/pairing-code -> {code (6 digits), expiresAt} add-device code
 *   POST /receiver/pairing/join {code, publicKey} add a sender (sender code)
 *   POST /sender/pairing/join {code} sender joins a receiver code (approved)
 *   GET  /admin/senders | /receiver/senders  all / assigned senders
 *   POST /sessions/request {senderDeviceId, permissions}
 *   GET/POST /admin/receivers, PATCH/DELETE /admin/receivers/:id
 *   POST /admin/receivers/:id/disable|enable|reset-password|revoke-sessions
 *   POST/PATCH/DELETE /admin/assignments[/:id], GET /admin/assignments
 *   GET  /admin/logs, GET /sessions/requests (history)
 *   POST /admin/senders/:id/revoke
 *
 * Refresh rotation: access tokens are short-lived; on a 401 (or when
 * the known expiry is <30s away) the client exchanges the refresh
 * token ONCE (single-flight), persists the rotated pair via
 * onTokensRotated, and retries the original request exactly once.
 * A failed refresh means the session was revoked/expired:
 * onAuthExpired fires and the error propagates — never a retry loop,
 * never a silent re-login.
 *
 * A few calls fall back to the legacy endpoint spelling on 404 only
 * (pairing verify, device delete, session approve) so the app works
 * against either backend generation; the primary paths above are
 * always tried first.
 */
export class ApiClient {
  private readonly baseUrl: string;
  private accessToken: string | null;
  private refreshToken: string | null;
  private accessTokenExpiresAt?: string;
  private readonly options: ApiClientOptions;
  private refreshInFlight: Promise<boolean> | null = null;

  constructor(baseUrl: string = API_BASE_URL, tokenOrOptions: string | null | ApiClientOptions = null) {
    this.baseUrl = baseUrl.replace(/\/$/, '');
    const options: ApiClientOptions =
      typeof tokenOrOptions === 'string' || tokenOrOptions === null
        ? {accessToken: tokenOrOptions}
        : tokenOrOptions;
    this.options = options;
    this.accessToken = options.accessToken ?? null;
    this.refreshToken = options.refreshToken ?? null;
    this.accessTokenExpiresAt = options.accessTokenExpiresAt;
  }

  setToken(token: string | null): void {
    this.accessToken = token;
  }

  setTokens(tokens: TokenPair | null): void {
    this.accessToken = tokens?.accessToken ?? null;
    this.refreshToken = tokens?.refreshToken ?? null;
    this.accessTokenExpiresAt = tokens?.accessTokenExpiresAt;
  }

  get hasRefreshToken(): boolean {
    return Boolean(this.refreshToken);
  }

  private expirySoon(): boolean {
    if (!this.accessTokenExpiresAt || !this.refreshToken) {
      return false;
    }
    const at = Date.parse(this.accessTokenExpiresAt);
    return Number.isFinite(at) && at - Date.now() < 30_000;
  }

  /** Single-flight refresh-token rotation. True if new tokens stored. */
  async refreshSession(): Promise<boolean> {
    if (!this.refreshToken) {
      return false;
    }
    if (!this.refreshInFlight) {
      const refreshToken = this.refreshToken;
      this.refreshInFlight = (async () => {
        try {
          const raw = await withRetry(() =>
            this.rawRequest<Json>('/auth/refresh', {
              method: 'POST',
              auth: false,
              body: {refreshToken},
            }),
          );
          const tokens = normalizeTokens(raw);
          if (!tokens) {
            return false;
          }
          // Rotation: the old refresh token is dead the moment the
          // server answers; keep the new one even if it is absent
          // (non-rotating backend) by retaining the previous value.
          this.setTokens({
            ...tokens,
            refreshToken: tokens.refreshToken ?? refreshToken,
          });
          await this.options.onTokensRotated?.({
            accessToken: this.accessToken ?? tokens.accessToken,
            refreshToken: this.refreshToken ?? undefined,
            accessTokenExpiresAt: this.accessTokenExpiresAt,
          });
          return true;
        } catch {
          return false;
        } finally {
          this.refreshInFlight = null;
        }
      })();
    }
    return this.refreshInFlight;
  }

  private async rawRequest<T>(
    path: string,
    options: {method?: string; body?: unknown; auth?: boolean} = {},
  ): Promise<T> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);
    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
        Pragma: 'no-cache',
      };
      if (options.auth !== false && this.accessToken) {
        headers.Authorization = `Bearer ${this.accessToken}`;
      }
      if (this.options.extraHeaders) {
        Object.assign(headers, await this.options.extraHeaders().catch(() => ({})));
      }
      const response = await fetch(`${this.baseUrl}${path}`, {
        method: options.method ?? 'GET',
        headers,
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
        signal: controller.signal,
      });
      const text = await response.text();
      let data: unknown = null;
      if (text) {
        try {
          data = JSON.parse(text);
        } catch {
          data = null;
        }
      }
      if (!response.ok) {
        const errObj =
          data && typeof data === 'object'
            ? obj((data as Json).error)
            : {};
        const message =
          str(errObj.message) ??
          (data && typeof data === 'object' && typeof (data as Json).error === 'string'
            ? String((data as Json).error)
            : data && typeof data === 'object' && 'message' in data
              ? String((data as {message: unknown}).message)
              : `Request failed (${response.status})`);
        throw new ApiError(response.status, message);
      }
      return data as T;
    } finally {
      clearTimeout(timeout);
    }
  }

  private async request<T>(
    path: string,
    options: {method?: string; body?: unknown; auth?: boolean; retry?: boolean} = {},
  ): Promise<T> {
    const attempt = async (): Promise<T> => {
      if (options.auth !== false && this.expirySoon()) {
        await this.refreshSession();
      }
      try {
        return await this.rawRequest<T>(path, options);
      } catch (error) {
        const unauthorized =
          error instanceof ApiError && error.status === 401 && options.auth !== false;
        if (!unauthorized) {
          throw error;
        }
        if (await this.refreshSession()) {
          return this.rawRequest<T>(path, options); // retry exactly once
        }
        this.options.onAuthExpired?.();
        throw error;
      }
    };
    return options.retry ? withRetry(attempt) : attempt();
  }

  /** Try primary; on 404 only, try the legacy spelling. */
  private async requestWithFallback<T>(
    primary: () => Promise<T>,
    fallback: () => Promise<T>,
  ): Promise<T> {
    try {
      return await primary();
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) {
        return fallback();
      }
      throw error;
    }
  }

  /* ---------------------------------------------------------- sender */

  /** POST /api/sender/register — automatic, no account involved. */
  async registerSender(params: {
    deviceId: string;
    publicKey?: string;
    deviceName: string;
    platform: string;
    appVersion?: string;
    fcmToken?: string;
    signature?: string;
  }): Promise<Credentials> {
    const raw = await this.request<Json>('/sender/register', {
      method: 'POST',
      auth: false,
      retry: true,
      body: {
        name: params.deviceName,
        ...(params.publicKey ? {publicKey: params.publicKey} : {}),
        platform: params.platform,
        appVersion: params.appVersion,
        fcmToken: params.fcmToken,
      },
    });
    const tokens = normalizeTokens(raw);
    const deviceId = str(raw.deviceId) ?? str(raw.id) ?? params.deviceId;
    if (!tokens) {
      throw new ApiError(0, 'Server did not return sender tokens.');
    }
    this.setTokens(tokens);
    return {
      deviceId,
      token: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      accessTokenExpiresAt: tokens.accessTokenExpiresAt,
      deviceName:
        str(obj(raw.device).name) ?? str(raw.name) ?? params.deviceName,
      role: 'sender',
      publicKey: params.publicKey,
    };
  }

  /** Legacy alias kept for older callers; sender registration only. */
  async registerDevice(params: {
    name: string;
    role: 'sender' | 'receiver';
    publicKey: string;
    deviceId?: string;
  }): Promise<Credentials> {
    if (params.role !== 'sender') {
      throw new ApiError(
        0,
        'Receiver devices are not registered: sign in as Super Admin or Sub Receiver.',
      );
    }
    return this.registerSender({
      deviceId: params.deviceId ?? '',
      publicKey: params.publicKey,
      deviceName: params.name,
      platform: 'android',
    });
  }

  /** Sender: POST /api/sender/pairing-code -> 6-digit code (~2 min). */
  async createPairing(): Promise<PairingCreateResult> {
    const raw = await this.request<Json>('/sender/pairing-code', {
      method: 'POST',
      retry: true,
      body: {},
    });
    const code = str(raw.code) ?? str(raw.pairingCode);
    if (!code) {
      throw new ApiError(0, 'Server did not return a pairing code.');
    }
    return {
      code,
      pairingId: str(raw.pairingId) ?? str(raw.id),
      expiresAt: dateStr(raw.expiresAt),
      expiresInSeconds:
        num(raw.expiresInSeconds) ??
        (num(raw.expiresInMs) ? Math.round((num(raw.expiresInMs) ?? 0) / 1000) : undefined),
    };
  }

  /**
   * Sender Connect: POST /api/sender/pairing/join {code} — the sender
   * typed the receiver's 6-digit code and tapped Connect, which is the
   * explicit consent, so the pairing comes back approved. Mic/camera
   * stay off until a later per-request Allow on this phone.
   */
  async senderJoinPairing(code: string): Promise<PairingJoinResult> {
    const raw = await this.request<Json>('/sender/pairing/join', {
      method: 'POST',
      retry: true,
      body: {code},
    });
    const receiver = obj(raw.receiver);
    const sender = obj(raw.sender);
    return {
      pairingId: str(raw.pairingId) ?? str(raw.id) ?? '',
      senderDeviceId: str(sender.deviceId) ?? str(raw.senderId),
      senderName: str(sender.name),
      status: str(raw.status),
      receiverDeviceId:
        str(receiver.deviceId) ?? str(raw.receiverId) ?? str(raw.receiverDeviceId),
      receiverName: str(raw.receiverName) ?? str(receiver.name),
    };
  }

  /** Sender Allow: POST /api/pairing/approve {pairingId, permissions}. */
  async approvePairing(
    pairingId: string,
    permissions: RemotePermissions,
  ): Promise<void> {
    await this.requestWithFallback(
      () =>
        this.request('/sender/pairing/approve', {
          method: 'POST',
          body: {pairingId, permissions},
        }),
      () =>
        this.request('/pairing/verify', {
          method: 'POST',
          body: {pairingId, permissions},
        }),
    );
  }

  /** Legacy name for approvePairing. */
  async verifyPairing(
    pairingId: string,
    permissions: RemotePermissions = ALL_PERMISSIONS,
  ): Promise<void> {
    return this.approvePairing(pairingId, permissions);
  }

  /** Sender Deny: POST /api/pairing/deny {pairingId}. */
  async denyPairing(pairingId: string): Promise<void> {
    await this.requestWithFallback(
      () => this.request('/sender/pairing/deny', {method: 'POST', body: {pairingId}}),
      () => this.request('/pairing/reject', {method: 'POST', body: {pairingId}}),
    );
  }

  /** GET /api/sender/devices — persistent paired receivers. */
  async listPairedReceivers(): Promise<PairedReceiver[]> {
    const raw = await this.request<unknown>('/sender/devices', {retry: true});
    return list(raw, 'receivers', 'pairedReceivers', 'devices')
      .map(normalizePairedReceiver)
      .filter(r => r.receiverId && r.status !== 'pending' && r.status !== 'denied');
  }

  /** DELETE /api/sender/devices/:id — revoke immediately. */
  async revokePairedReceiver(receiverId: string): Promise<void> {
    await this.requestWithFallback(
      () =>
        this.request(`/sender/devices/${encodeURIComponent(receiverId)}`, {
          method: 'DELETE',
        }),
      () =>
        this.request(`/devices/${encodeURIComponent(receiverId)}`, {
          method: 'DELETE',
        }),
    );
  }

  /**
   * GET /api/sender/pairing/requests + /api/sessions/requests
   * requests (poll fallback when a push/socket event was missed,
   * e.g. the sender app was closed; FCM wake-up needs credentials).
   */
  async listPendingRequests(): Promise<{
    pairing: PairingRequest[];
    sessions: RemoteAccessRequest[];
  }> {
    const [pairingRaw, sessionsRaw] = await Promise.all([
      this.request<Json>('/sender/pairing/requests').catch(() => ({}) as Json),
      this.request<Json>('/sessions/requests?status=pending').catch(
        () => ({}) as Json,
      ),
    ]);
    const pairing = list(pairingRaw, 'requests', 'pairingRequests')
      .map((p): PairingRequest => {
        const receiver = obj(p.receiver);
        return {
          pairingId: str(p.pairingId) ?? str(p.id) ?? '',
          receiverId:
            str(receiver.deviceId) ??
            str(p.receiverDeviceId) ??
            str(p.receiverId),
          receiverName:
            str(p.receiverName) ?? str(receiver.name) ?? 'Receiver',
          accountRole: (str(p.accountRole) as AccountRole | undefined) ?? undefined,
          requestedPermissions: normalizePermissions(
            p.requestedPermissions ?? p.permissions,
            ALL_PERMISSIONS,
          ),
          requestedAt: dateStr(p.requestedAt) ?? dateStr(p.createdAt),
        };
      })
      .filter(p => p.pairingId);
    const sessions = list(sessionsRaw, 'requests', 'sessionRequests', 'sessions')
      .map((entry): RemoteAccessRequest => {
        const p = Object.keys(obj(entry.request)).length ? obj(entry.request) : entry;
        return {
          requestId: str(p.requestId) ?? str(p.id) ?? '',
          sessionId: str(p.sessionId),
          receiverId: str(p.receiverDeviceId) ?? str(p.receiverId),
          receiverName:
            str(entry.receiverName) ?? str(p.receiverName) ?? 'Receiver',
          accountRole: (str(p.accountRole) as AccountRole | undefined) ?? undefined,
          requestedPermissions: normalizePermissions(
            p.requestedPermissions ?? p.permissions,
            ALL_PERMISSIONS,
          ),
          requestedAt: dateStr(p.requestedAt) ?? dateStr(p.createdAt),
        };
      })
      .filter(p => p.requestId);
    return {pairing, sessions};
  }

  /** Sender Allow for one remote-access request, with its toggles. */
  async approveSessionRequest(
    requestId: string,
    permissions: RemotePermissions,
  ): Promise<void> {
    await this.requestWithFallback(
      () =>
        this.request(`/sessions/request/${encodeURIComponent(requestId)}/approve`, {
          method: 'POST',
          body: {permissions},
        }),
      () =>
        this.request('/sessions/approve', {
          method: 'POST',
          body: {requestId, sessionId: requestId, permissions},
        }),
    );
  }

  /** Sender Deny for one remote-access request. */
  async denySessionRequest(requestId: string): Promise<void> {
    await this.requestWithFallback(
      () =>
        this.request(`/sessions/request/${encodeURIComponent(requestId)}/deny`, {
          method: 'POST',
          body: {},
        }),
      () =>
        this.request('/sessions/deny', {
          method: 'POST',
          body: {requestId, sessionId: requestId},
        }),
    );
  }

  /* ------------------------------------------------- receiver accounts */

  /** POST /api/auth/receiver/login {receiverId, password} — ID +
   *  password only for Super Admin and Sub Receivers. No sign-up,
   *  no third-party sign-in. Role comes from the server account. */
  async loginReceiver(params: {
    receiverId: string;
    password: string;
    deviceId: string;
  }): Promise<AuthSession> {
    const raw = await this.request<Json>('/auth/receiver/login', {
      method: 'POST',
      auth: false,
      retry: true,
      body: params,
    });
    return this.toAuthSession(raw, 'sub_receiver', params.deviceId, params.receiverId);
  }

  private toAuthSession(
    raw: Json,
    fallbackRole: AccountRole,
    deviceId: string,
    receiverId?: string,
  ): AuthSession {
    const tokens = normalizeTokens(raw);
    if (!tokens) {
      throw new ApiError(0, 'Server did not return session tokens.');
    }
    const user = Object.keys(obj(raw.account)).length ? obj(raw.account) : obj(raw.user);
    const role =
      str(raw.accountRole) ?? str(raw.role) ?? str(user.accountRole) ?? str(user.role);
    this.setTokens(tokens);
    return {
      ...tokens,
      accountRole:
        role === 'super_admin' || role === 'sub_receiver' ? role : fallbackRole,
      userId: str(user.id) ?? str(raw.userId) ?? str(raw.id) ?? receiverId ?? deviceId,
      displayName: str(user.displayName) ?? str(user.name) ?? str(raw.displayName),
      email: str(user.email) ?? str(raw.email),
      receiverId: str(user.receiverId) ?? str(raw.receiverId) ?? receiverId,
      receiverDeviceId: str(user.receiverDeviceId) ?? str(raw.receiverDeviceId),
      deviceId: str(user.receiverDeviceId) ?? str(raw.deviceId) ?? deviceId,
    };
  }

  /** POST /api/auth/logout (best effort; local sign-out always runs). */
  async logout(): Promise<void> {
    try {
      await this.request('/auth/logout', {
        method: 'POST',
        body: {refreshToken: this.refreshToken ?? undefined},
      });
    } catch {
      // Session may already be revoked server-side.
    }
    this.setTokens(null);
  }

  /**
   * Receiver add-device: POST /api/receiver/pairing-code -> 6-digit
   * code (~2 min, single-use) shown big on the receiver for the sender
   * to type + Connect. Returns the receiver device id and, when that
   * device was just created for the account, its signaling device token.
   */
  async createReceiverPairingCode(
    device?: {publicKey?: string; deviceName?: string; platform?: string; fcmToken?: string},
  ): Promise<PairingCreateResult> {
    const raw = await this.request<Json>('/receiver/pairing-code', {
      method: 'POST',
      retry: true,
      body: {...device},
    });
    const code = str(raw.code) ?? str(raw.pairingCode);
    if (!code) {
      throw new ApiError(0, 'Server did not return a pairing code.');
    }
    return {
      code,
      expiresAt: dateStr(raw.expiresAt),
      expiresInSeconds:
        num(raw.expiresInSeconds) ??
        (num(raw.expiresInMs) ? Math.round((num(raw.expiresInMs) ?? 0) / 1000) : undefined),
      receiverDeviceId: str(raw.receiverDeviceId) ?? str(raw.receiverId),
      deviceToken: str(raw.deviceToken),
    };
  }

  /**
   * Receiver (admin): POST /api/receiver/pairing/join {code, publicKey}
   * — creates the pending request the sender Allows/Denies. Returns
   * the receiver device id + (when newly created) its device token,
   * which is what signaling authenticates with.
   */
  async joinPairing(
    code: string,
    device?: {publicKey?: string; deviceName?: string; platform?: string; fcmToken?: string},
  ): Promise<PairingJoinResult> {
    const raw = await this.request<Json>('/receiver/pairing/join', {
      method: 'POST',
      retry: true,
      body: {code, ...device},
    });
    const sender = obj(raw.sender);
    return {
      pairingId: str(raw.pairingId) ?? str(raw.id) ?? '',
      senderDeviceId: str(sender.deviceId) ?? str(raw.senderDeviceId),
      senderName: str(sender.name) ?? str(raw.senderName),
      status: str(raw.status),
      receiverDeviceId: str(raw.receiverDeviceId),
      deviceToken: str(raw.deviceToken),
    };
  }

  /** GET /api/receiver/me — refresh account + receiverDeviceId. */
  async receiverMe(): Promise<{receiverDeviceId?: string; deviceToken?: string; accountRole?: AccountRole}> {
    const raw = await this.request<Json>('/receiver/me', {retry: true});
    const account = obj(raw.account);
    const role = str(account.role);
    return {
      receiverDeviceId: str(raw.receiverDeviceId) ?? str(account.receiverDeviceId),
      deviceToken: str(raw.deviceToken),
      accountRole:
        role === 'super_admin' || role === 'sub_receiver' ? role : undefined,
    };
  }

  /**
   * Sender devices for the dashboard. Super Admin sees ALL senders
   * (backend records — this is also the reinstall-restoration fetch:
   * same ID + password login, records return, no re-pairing). Sub Receiver
   * sees only assigned senders with their permissions/expiry.
   */
  async listSenders(accountRole: AccountRole): Promise<SenderDevice[]> {
    const path = accountRole === 'super_admin' ? '/admin/senders' : '/receiver/senders';
    const raw = await this.requestWithFallback(
      () => this.request<unknown>(path, {retry: true}),
      () => this.request<unknown>('/senders', {retry: true}),
    );
    return list(raw, 'senders', 'devices')
      .map(normalizeSender)
      .filter(s => s.deviceId);
  }

  /** POST /api/sessions/request — awaits sender Allow/Deny. */
  async requestSession(params: {
    senderDeviceId: string;
    permissions: RemotePermissions;
  }): Promise<SessionRequestResult> {
    const raw = await this.request<Json>('/sessions/request', {
      method: 'POST',
      body: params,
    });
    const request = Object.keys(obj(raw.request)).length ? obj(raw.request) : raw;
    const status = str(request.status) ?? 'pending';
    return {
      requestId: str(request.requestId) ?? str(request.id) ?? '',
      sessionId: str(request.sessionId),
      status: status === 'pending' ? 'awaiting_approval' : status,
      senderDeviceId: str(request.senderDeviceId) ?? params.senderDeviceId,
      receiverDeviceId: str(raw.receiverDeviceId),
      deviceToken: str(raw.deviceToken),
    };
  }

  /**
   * Cancel/end from the receiver account: POST /api/sessions/stop
   * {requestId}. A still-pending request has no session yet, so the
   * backend may 404 — the caller clears local state regardless and
   * the sender's Allow/Deny remains the deciding step.
   */
  async cancelSessionRequest(requestId: string): Promise<void> {
    await this.request('/sessions/stop', {
      method: 'POST',
      body: {requestId},
    });
  }

  /** Receiver-account session stop: POST /api/sessions/stop. */
  async stopSessionAsReceiver(requestId?: string, sessionId?: string): Promise<void> {
    await this.request('/sessions/stop', {
      method: 'POST',
      body: {requestId, sessionId},
    });
  }

  /** Super Admin: revoke a sender device entirely. */
  async revokeSenderDevice(deviceId: string): Promise<void> {
    await this.requestWithFallback(
      () =>
        this.request(`/admin/senders/${encodeURIComponent(deviceId)}/revoke`, {
          method: 'POST',
          body: {},
        }),
      () =>
        this.request(`/devices/${encodeURIComponent(deviceId)}`, {
          method: 'DELETE',
        }),
    );
  }

  /** Super Admin: DELETE device completely (not just revoke). */
  async deleteSenderDevice(deviceId: string): Promise<void> {
    await this.request(`/admin/senders/${encodeURIComponent(deviceId)}`, {
      method: 'DELETE',
    });
  }

  /* ------------------------------------------- Super Admin management */

  async listSubReceivers(): Promise<SubReceiver[]> {
    const raw = await this.request<unknown>('/admin/receivers');
    return list(raw, 'receivers', 'subReceivers', 'users')
      .map(normalizeSubReceiver)
      .filter(s => s.id);
  }

  async createSubReceiver(params: {
    name: string;
    receiverId: string;
    password: string;
  }): Promise<SubReceiver> {
    const raw = await this.request<Json>('/admin/receivers', {
      method: 'POST',
      body: {
        displayName: params.name,
        receiverId: params.receiverId,
        password: params.password,
      },
    });
    return normalizeSubReceiver(
      Object.keys(obj(raw.receiver)).length ? obj(raw.receiver) : raw,
    );
  }

  async updateSubReceiver(
    id: string,
    patch: {name?: string; receiverId?: string},
  ): Promise<SubReceiver> {
    const raw = await this.request<Json>(
      `/admin/receivers/${encodeURIComponent(id)}`,
      {
        method: 'PATCH',
        body: {displayName: patch.name, receiverId: patch.receiverId},
      },
    );
    return normalizeSubReceiver(
      Object.keys(obj(raw.receiver)).length ? obj(raw.receiver) : raw,
    );
  }

  async setSubReceiverEnabled(id: string, enabled: boolean): Promise<void> {
    await this.request(
      `/admin/receivers/${encodeURIComponent(id)}/${enabled ? 'enable' : 'disable'}`,
      {method: 'POST', body: {}},
    );
  }

  async resetSubReceiverPassword(id: string, password: string): Promise<void> {
    await this.request(
      `/admin/receivers/${encodeURIComponent(id)}/reset-password`,
      {method: 'POST', body: {password}},
    );
  }

  async revokeSubReceiverSessions(id: string): Promise<void> {
    await this.request(
      `/admin/receivers/${encodeURIComponent(id)}/revoke-sessions`,
      {method: 'POST', body: {}},
    );
  }

  async removeSubReceiver(id: string): Promise<void> {
    await this.request(`/admin/receivers/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  }

  /** GET /api/admin/assignments — merged into Sub Receivers by caller. */
  async listAssignments(): Promise<SenderAssignment[]> {
    const raw = await this.request<unknown>('/admin/assignments');
    return list(raw, 'assignments')
      .map(normalizeAssignment)
      .filter(a => a.senderDeviceId);
  }

  /** Assign (POST) or update (PATCH by assignment id) one sender. */
  async assignSender(
    subReceiverId: string,
    assignment: SenderAssignment,
  ): Promise<void> {
    if (assignment.id) {
      await this.request(`/admin/assignments/${encodeURIComponent(assignment.id)}`, {
        method: 'PATCH',
        body: {permissions: assignment.permissions, expiresAt: assignment.expiresAt},
      });
      return;
    }
    await this.request('/admin/assignments', {
      method: 'POST',
      body: {
        receiverAccountId: subReceiverId,
        senderDeviceId: assignment.senderDeviceId,
        permissions: assignment.permissions,
        expiresAt: assignment.expiresAt,
      },
    });
  }

  async unassignSender(assignmentId: string): Promise<void> {
    await this.request(`/admin/assignments/${encodeURIComponent(assignmentId)}`, {
      method: 'DELETE',
    });
  }

  /** GET /api/admin/logs — audit/activity log (Super Admin). */
  async listLogs(): Promise<LogEntry[]> {
    const raw = await this.request<unknown>('/admin/logs');
    return list(raw, 'logs', 'entries').map(normalizeLog);
  }

  /** Session history from GET /api/sessions/requests (admin: all). */
  async listHistory(_accountRole: AccountRole): Promise<LogEntry[]> {
    const raw = await this.request<unknown>('/sessions/requests');
    return list(raw, 'requests', 'history', 'sessions').map((entry, index) => {
      const r = Object.keys(obj(entry.request)).length ? obj(entry.request) : entry;
      return {
        id: str(r.id) ?? str(r.requestId) ?? `history-${index}`,
        at: dateStr(r.createdAt),
        actor: str(r.receiverAccountId),
        action: `session request ${str(r.status) ?? ''}`.trim(),
        detail: [
          str(r.senderDeviceId) ? `sender ${str(r.senderDeviceId)}` : null,
          r.permissions ? JSON.stringify(r.permissions) : null,
          dateStr(r.decidedAt) ? `decided ${dateStr(r.decidedAt)}` : null,
        ]
          .filter(Boolean)
          .join(' · '),
        senderDeviceId: str(r.senderDeviceId),
        receiverId: str(r.receiverDeviceId),
      };
    });
  }

  /* --------------------------------------------------------- sessions */

  /** POST /api/session/start — sender's explicit Start only. */
  async startSession(flags: SessionFlags): Promise<Json> {
    return this.request<Json>('/session/start', {method: 'POST', body: flags});
  }

  /** POST /api/session/stop — immediate, either side. */
  async stopSession(flags: SessionFlags): Promise<Json> {
    return this.request<Json>('/session/stop', {method: 'POST', body: flags});
  }

  async sessionStatus(): Promise<SessionStatus> {
    const raw = await this.request<Json>('/session/status');
    return {
      active: raw.active === true || raw.status === 'active',
      sessionId: str(raw.sessionId) ?? str(raw.id),
      remoteCameraAllowed: bool(raw.remoteCameraAllowed),
      audioEnabled: bool(raw.audioEnabled),
      videoEnabled: bool(raw.videoEnabled),
      receiverCount: num(raw.receiverCount),
      permissions: raw.permissions
        ? normalizePermissions(raw.permissions)
        : undefined,
    };
  }

  /* ------------------------------------------------------------ legacy */

  /** GET /api/devices (legacy paired-device list). */
  async listDevices(thisDeviceId?: string): Promise<PairedDevice[]> {
    const raw = await this.request<unknown>('/devices', {retry: true});
    return list(raw, 'devices').map((d): PairedDevice => {
      const id = str(d.id) ?? str(d.deviceId) ?? '';
      const role = str(d.role);
      return {
        id,
        name: str(d.name) ?? str(d.deviceName) ?? id,
        role: role === 'sender' || role === 'receiver' ? role : undefined,
        online: bool(d.online) ?? bool(d.isOnline),
        platform: str(d.platform),
        lastSeenAt: str(d.lastSeenAt),
        isThisDevice: id === thisDeviceId,
        permissions: d.permissions ? normalizePermissions(d.permissions) : undefined,
        pairedAt: str(d.pairedAt),
        status: str(d.status),
      };
    });
  }

  /** DELETE /api/devices/:id (legacy revoke). */
  async deleteDevice(deviceId: string): Promise<void> {
    await this.request(`/devices/${encodeURIComponent(deviceId)}`, {
      method: 'DELETE',
    });
  }
}

import {AppState, PermissionsAndroid, Platform} from 'react-native';
import {SOCKET_URL} from '../config';
import type {Credentials, RemotePermissions} from '../types';
import {ALL_PERMISSIONS} from '../types';
import type {ApiClient} from './api';
import {
  clearSenderRecoveryConfig,
  ensureMicForegroundService,
  getBatteryStatus,
  getLastStopRequestedAt,
  isBatteryOptimizationIgnored,
  onKeepAliveRequested,
  onSenderWakeRequested,
  openBatterySettings,
  requestIgnoreBatteryOptimizations,
  saveSenderRecoveryConfig,
} from './micService';
import {
  requestSenderPermissionsOnOpen,
  type SenderPermissionState,
} from './permissions';
import {ensureSenderIdentity} from './registration';
import {checkAndApplyOtaUpdate, markOtaBundleHealthy} from './otaUpdater';
import {defaultSettings, loadSettings} from './settings';
import {SignalingClient} from './signaling';
import {
  clearCredentials,
  loadCredentials,
  loadPairedReceivers,
  loadPersistentAuth,
  saveLastRole,
  savePairedReceivers,
  savePersistentAuth,
} from './storage';
import {secureMic, type SecureMicSnapshot} from './webrtc';

export interface SenderControllerState {
  serverConnected: boolean;
  busy: boolean;
  error: string | null;
  notice: string | null;
  persistentAuth: boolean;
  permissions: SenderPermissionState | null;
  batteryOptimizationIgnored: boolean;
  batteryLevel: number | null;
  isCharging: boolean;
  credentials: Credentials | null;
}

const INITIAL_STATE: SenderControllerState = {
  serverConnected: false,
  busy: false,
  error: null,
  notice: null,
  persistentAuth: false,
  permissions: null,
  batteryOptimizationIgnored: true,
  batteryLevel: null,
  isCharging: false,
  credentials: null,
};

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    work,
    new Promise<T>((_, reject) =>
      setTimeout(
        () => reject(new Error('Server not connected. Check internet and try again.')),
        ms,
      ),
    ),
  ]);
}

async function checkPermissionsSilent(): Promise<SenderPermissionState> {
  if (Platform.OS !== 'android') {
    return {microphone: true, camera: true, notifications: true};
  }
  const perms = PermissionsAndroid.PERMISSIONS as unknown as Record<string, string>;
  const micPerm = (perms.RECORD_AUDIO ?? 'android.permission.RECORD_AUDIO') as Parameters<
    typeof PermissionsAndroid.check
  >[0];
  const camPerm = (perms.CAMERA ?? 'android.permission.CAMERA') as Parameters<
    typeof PermissionsAndroid.check
  >[0];
  const notifPerm = (perms.POST_NOTIFICATIONS ??
    'android.permission.POST_NOTIFICATIONS') as Parameters<
    typeof PermissionsAndroid.check
  >[0];
  const [microphone, camera, notifications] = await Promise.all([
    PermissionsAndroid.check(micPerm).catch(() => false),
    PermissionsAndroid.check(camPerm).catch(() => false),
    Number(Platform.Version) >= 33
      ? PermissionsAndroid.check(notifPerm).catch(() => false)
      : Promise.resolve(true),
  ]);
  return {microphone, camera, notifications};
}

/**
 * Module-level singleton controller for the Sender connection.
 * Lives outside React components so swiping/closing the Activity does
 * not stop timers, signaling, or auto-approval, and Headless JS wakes
 * share the exact same connection without opening duplicate sockets.
 */
class SenderController {
  private state: SenderControllerState = {...INITIAL_STATE};
  private listeners = new Set<(state: SenderControllerState) => void>();
  private onCredentialsCallback: ((creds: Credentials | null) => void) | null = null;

  private initialized = false;
  private initPromise: Promise<void> | null = null;
  private attached = false;
  private connecting = false;
  private connectingPromise: Promise<void> | null = null;
  private identityRefreshing = false;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private retryAttempt = 0;
  private watchdogTimer: ReturnType<typeof setInterval> | null = null;
  private watchdogTick = 0;
  private disconnectedTicks = 0;
  private inFlight = new Set<string>();
  private api: ApiClient | null = null;
  private signaling: SignalingClient | null = null;
  private unsubWake: (() => void) | null = null;
  private unsubKeepAlive: (() => void) | null = null;
  private unsubSecureMic: (() => void) | null = null;
  private appStateSub: {remove(): void} | null = null;
  private headlessWaiters: Array<() => void> = [];
  private headlessPromise: Promise<void> | null = null;
  private batteryPromptedThisSession = false;

  getState(): SenderControllerState {
    return this.state;
  }

  subscribe(listener: (state: SenderControllerState) => void): () => void {
    this.listeners.add(listener);
    listener(this.state);
    return () => {
      this.listeners.delete(listener);
    };
  }

  setCredentialsHandler(cb: ((creds: Credentials | null) => void) | null): void {
    this.onCredentialsCallback = cb;
  }

  private update(patch: Partial<SenderControllerState>): void {
    this.state = {...this.state, ...patch};
    for (const listener of this.listeners) {
      listener(this.state);
    }
  }

  private setCreds(creds: Credentials | null): void {
    this.update({credentials: creds});
    this.onCredentialsCallback?.(creds);
  }

  async init(promptPermissions = false): Promise<void> {
    if (this.initialized) {
      if (promptPermissions) {
        await this.askPermissions();
      }
      await this.refreshBatteryStatus();
      return;
    }
    if (!this.initPromise) {
      this.initPromise = this.initInner(promptPermissions).finally(() => {
        this.initPromise = null;
      });
    }
    await this.initPromise;
  }

  private async initInner(promptPermissions: boolean): Promise<void> {
    this.initialized = true;
    const [storedCreds, persistent] = await Promise.all([
      loadCredentials().catch(() => null),
      loadPersistentAuth().catch(() => false),
    ]);
    if (storedCreds && !this.state.credentials) {
      this.setCreds(storedCreds);
    }
    this.update({persistentAuth: persistent});
    secureMic.setPersistentAuth(persistent);

    if (promptPermissions) {
      await this.askPermissions();
    } else {
      const silent = await checkPermissionsSilent().catch(() => ({
        microphone: false,
        camera: false,
        notifications: false,
      }));
      this.update({permissions: silent});
    }
    await this.refreshBatteryStatus();

    const wakeNow = () => {
      if (!this.state.persistentAuth) return;
      void checkAndApplyOtaUpdate(false);
      this.signaling?.verifyAliveOrReconnect();
      void this.ensurePersistentConnection(true);
      if (this.api) void this.pollPending(this.api);
    };

    if (!this.unsubWake) {
      this.unsubWake = onSenderWakeRequested(wakeNow);
    }
    if (!this.unsubKeepAlive) {
      this.unsubKeepAlive = onKeepAliveRequested(() => {
        if (!this.state.persistentAuth) return;
        void checkAndApplyOtaUpdate(false);
        void this.refreshBatteryStatus();
        this.signaling?.verifyAliveOrReconnect();
        if (!this.attached || !this.signaling) {
          void this.ensurePersistentConnection(false);
          return;
        }
        if (this.api && !this.signaling.connected) {
          void this.pollPending(this.api);
        }
        this.attemptAutoApprove();
      });
    }
    if (!this.unsubSecureMic) {
      this.unsubSecureMic = secureMic.subscribe((snap: SecureMicSnapshot) => {
        if (this.state.persistentAuth && snap.error && /revoked/i.test(snap.error)) {
          void this.handleServerRevoked();
          return;
        }
        if (this.state.persistentAuth && (snap.pendingSessionRequest || snap.pendingPairing)) {
          this.attemptAutoApprove();
        }
      });
    }
    if (!this.appStateSub) {
      try {
        this.appStateSub = AppState?.addEventListener?.('change', (nextState: string) => {
          if (nextState === 'active') {
            void this.refreshBatteryStatus();
            void checkPermissionsSilent()
              .then(p => {
                this.update({permissions: p});
                if (!p.microphone && this.state.persistentAuth) {
                  void this.askPermissions();
                }
              })
              .catch(() => undefined);
            void ensureMicForegroundService(true);
            void secureMic.recoverMediaIfNeeded();
            wakeNow();
          } else if (this.state.persistentAuth) {
            /* Quickshare27: going background/inactive must not drop
             * the connection. Re-assert the foreground service and
             * signaling heartbeat immediately, before Android
             * throttles JS timers — connection stays without the
             * user tapping the app again. LIVE notification + Stop
             * remain visible; Revoke/uninstall still ends it. */
            this.startWatchdog();
            void ensureMicForegroundService();
            this.signaling?.setAutoReconnect(true);
            this.signaling?.sendHeartbeat();
            this.signaling?.ensureConnected(false);
            if (!this.attached || !this.signaling) {
              void this.ensurePersistentConnection(false);
            }
          }
        }) ?? null;
      } catch {
        this.appStateSub = null;
      }
    }

    if (persistent) {
      void this.ensurePersistentConnection(true);
    }
  }

  /**
   * Entry point for Android HeadlessJsTaskService (`SecureMicBackgroundTask`).
   * Keeps JS running when the UI is swiped away or the service restarts via
   * START_STICKY / BootReceiver / RecoveryWorker, resolving only on Revoke.
   */
  async runHeadlessTask(): Promise<void> {
    if (this.headlessPromise) {
      return this.headlessPromise;
    }
    this.headlessPromise = (async () => {
      await this.init(false);
      markOtaBundleHealthy();
      void checkAndApplyOtaUpdate(true);
      if (!this.state.persistentAuth) {
        return;
      }
      this.startWatchdog();
      await this.ensurePersistentConnection(true);
      await new Promise<void>(resolve => {
        if (!this.state.persistentAuth) {
          resolve();
          return;
        }
        this.headlessWaiters.push(resolve);
      });
    })().finally(() => {
      this.headlessPromise = null;
    });
    return this.headlessPromise;
  }

  private resolveHeadlessWaiters(): void {
    const waiters = this.headlessWaiters.splice(0, this.headlessWaiters.length);
    for (const resolve of waiters) {
      resolve();
    }
  }

  async refreshBatteryStatus(): Promise<boolean> {
    const [ignored, battery] = await Promise.all([
      isBatteryOptimizationIgnored(),
      getBatteryStatus(),
    ]);
    this.update({
      batteryOptimizationIgnored: ignored,
      batteryLevel: battery.level,
      isCharging: battery.charging,
    });
    return ignored;
  }

  async promptBatteryOptimization(): Promise<boolean> {
    const launched = await requestIgnoreBatteryOptimizations();
    if (!launched) {
      await openBatterySettings();
    }
    setTimeout(() => {
      void this.refreshBatteryStatus();
    }, 1000);
    return launched;
  }

  async askPermissions(): Promise<SenderPermissionState> {
    const permissions = await requestSenderPermissionsOnOpen().catch(() => ({
      microphone: false,
      camera: false,
      notifications: false,
    }));
    this.update({permissions});
    if (permissions.microphone && this.state.persistentAuth) {
      void ensureMicForegroundService();
    }
    if (!this.batteryPromptedThisSession) {
      this.batteryPromptedThisSession = true;
      const ignored = await this.refreshBatteryStatus();
      if (!ignored) {
        void this.promptBatteryOptimization();
      }
    }
    return permissions;
  }

  private async refreshPaired(api: ApiClient): Promise<void> {
    try {
      const receivers = await api.listPairedReceivers();
      await savePairedReceivers(receivers);
      secureMic.setPairedReceivers(receivers);
    } catch {
      // keep cached list
    }
  }

  private async pollPending(api: ApiClient): Promise<void> {
    try {
      const pending = await api.listPendingRequests();
      const snap = secureMic.getSnapshot();
      if (!snap.pendingPairing && pending.pairing[0]) {
        secureMic.setPendingPairing(pending.pairing[0]);
      }
      if (!snap.pendingSessionRequest && pending.sessions[0]) {
        secureMic.setPendingSessionRequest(pending.sessions[0]);
      }
    } catch {
      // fallback polling best effort
    }
  }

  private scheduleRetry(): void {
    if (!this.state.persistentAuth || this.retryTimer) return;
    this.retryAttempt += 1;
    const delay = Math.min(8000, 1000 * 2 ** Math.min(this.retryAttempt - 1, 3));
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.ensurePersistentConnection(false);
    }, delay);
  }

  private stopPersistentTimers(): void {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
  }

  private startWatchdog(): void {
    if (this.watchdogTimer) return;
    this.watchdogTimer = setInterval(() => {
      if (!this.state.persistentAuth) return;
      void checkAndApplyOtaUpdate(false);
      this.watchdogTick += 1;
      const tick = this.watchdogTick;
      const signaling = this.signaling;
      signaling?.setAutoReconnect(true);
      signaling?.ensureConnected(false);
      if (!this.attached || !this.signaling) {
        void this.ensurePersistentConnection(false);
        return;
      }
      const api = this.api;
      if (api) {
        if (!signaling?.connected || tick % 3 === 0) {
          void this.pollPending(api);
        }
        if (tick % 3 === 0) {
          void this.refreshPaired(api);
          void this.refreshBatteryStatus();
        }
      }
      this.attemptAutoApprove();
      if (Date.now() - getLastStopRequestedAt() > 30000) {
        void ensureMicForegroundService();
      }
      if (signaling?.connected) {
        this.disconnectedTicks = 0;
        if (!this.state.serverConnected) {
          this.update({serverConnected: true, notice: null});
        }
      } else if (++this.disconnectedTicks >= 2 && !this.identityRefreshing) {
        this.disconnectedTicks = 0;
        this.identityRefreshing = true;
        void this.identityOnly()
          .then(({api: freshApi, creds}) => {
            this.api = freshApi;
            secureMic.updateSenderAuth(freshApi, creds);
            this.signaling?.updateToken(creds.token);
            this.signaling?.ensureConnected(true);
            void saveSenderRecoveryConfig(creds.deviceId, SOCKET_URL);
          })
          .catch(() => undefined)
          .finally(() => {
            this.identityRefreshing = false;
          });
      }
    }, 10000);
  }

  private async identityOnly(): Promise<{
    api: ApiClient;
    creds: Credentials;
    settings: Awaited<ReturnType<typeof loadSettings>>;
  }> {
    const settings = await loadSettings('sender').catch(() => defaultSettings('sender'));
    const {credentials: creds, api} = await withTimeout(
      ensureSenderIdentity(this.state.credentials, settings.deviceName, updated => {
        this.setCreds(updated);
        this.signaling?.updateToken(updated.token);
      }),
      60000,
    );
    this.setCreds(creds);
    await saveLastRole('sender').catch(() => undefined);
    this.api = api;
    return {api, creds, settings};
  }

  private async attachSignaling(
    api: ApiClient,
    creds: Credentials,
    settings: Awaited<ReturnType<typeof loadSettings>>,
    forceImmediate = false,
  ): Promise<void> {
    const forced = {...settings, autoReconnect: true};
    if (!this.signaling) {
      this.signaling = new SignalingClient();
      this.attached = false;
    }
    const signaling = this.signaling;
    signaling.setTelemetryProvider(() => {
      const snap = secureMic.getSnapshot();
      return {
        batteryLevel: this.state.batteryLevel,
        isCharging: this.state.isCharging,
        syncState: snap.pausedForCall
          ? 'paused_call'
          : snap.bufferingActive
            ? 'buffering'
            : signaling.connected
              ? 'synced'
              : 'reconnecting',
        bufferedChunks: snap.bufferedSegmentsCount,
      };
    });
    if (!this.attached) {
      secureMic.attachSender({signaling, api, credentials: creds, settings: forced});
      this.attached = true;
      const cached = await loadPairedReceivers().catch(() => []);
      if (cached.length) secureMic.setPairedReceivers(cached);
    } else {
      secureMic.updateSenderAuth(api, creds);
      signaling.updateToken(creds.token);
    }
    signaling.setAutoReconnect(true);
    if (!signaling.connected && !signaling.reconnectPending) {
      await withTimeout(
        signaling.connect({
          token: creds.token,
          deviceId: creds.deviceId,
          role: 'sender',
          autoReconnect: true,
        }),
        20000,
      ).catch(() => undefined);
    } else {
      signaling.ensureConnected(forceImmediate);
    }
  }

  async ensurePersistentConnection(forceImmediate = false): Promise<void> {
    if (!this.state.persistentAuth) return;
    if (this.connectingPromise) {
      return this.connectingPromise;
    }
    if (this.attached && this.signaling?.connected) {
      this.startWatchdog();
      if (forceImmediate) {
        this.signaling.verifyAliveOrReconnect();
      }
      void ensureMicForegroundService(AppState?.currentState === 'active');
      if (!this.state.serverConnected) {
        this.update({serverConnected: true, notice: null});
      }
      return;
    }
    this.connecting = true;
    this.startWatchdog();
    this.connectingPromise = (async () => {
      try {
        const {api, creds, settings} = await this.identityOnly();
        this.retryAttempt = 0;
        this.update({serverConnected: true, notice: null});
        void saveSenderRecoveryConfig(creds.deviceId, SOCKET_URL);
        void ensureMicForegroundService(AppState?.currentState === 'active');
        await this.attachSignaling(api, creds, settings, forceImmediate);
        await this.refreshPaired(api);
        await this.pollPending(api);
        this.attemptAutoApprove();
      } catch {
        this.update({notice: 'Reconnecting… check internet.'});
        this.scheduleRetry();
      } finally {
        this.connecting = false;
        this.connectingPromise = null;
      }
    })();
    return this.connectingPromise;
  }

  private attemptAutoApprove(): void {
    if (!this.state.persistentAuth) return;
    const snap = secureMic.getSnapshot();
    const req = snap.pendingSessionRequest;
    if (req?.requestId && !this.inFlight.has(req.requestId)) {
      if (!this.attached) {
        void this.ensurePersistentConnection(true);
        return;
      }
      this.inFlight.add(req.requestId);
      void secureMic
        .approveSessionRequest(req.requestedPermissions ?? {...ALL_PERMISSIONS})
        .catch(err =>
          this.update({
            error: err instanceof Error ? err.message : 'Could not start stream.',
          }),
        )
        .finally(() => this.inFlight.delete(req.requestId));
    }
    const pair = snap.pendingPairing;
    if (pair?.pairingId && !this.inFlight.has('pair:' + pair.pairingId)) {
      if (!this.attached) {
        void this.ensurePersistentConnection(true);
        return;
      }
      this.inFlight.add('pair:' + pair.pairingId);
      void secureMic
        .approvePairing({...ALL_PERMISSIONS})
        .catch(() => undefined)
        .finally(() => this.inFlight.delete('pair:' + pair.pairingId));
    }
  }

  async connect(pairingKey: string): Promise<void> {
    this.update({busy: true, error: null, notice: null});
    try {
      const {api, creds, settings} = await this.identityOnly();
      await withTimeout(api.senderJoinPairing(pairingKey.trim()), 60000);
      await savePersistentAuth(true);
      secureMic.setPersistentAuth(true);
      this.update({serverConnected: true, persistentAuth: true, notice: null});
      /* Quickshare27: FGS starts at Connect itself (not only on
       * stream start) and stays while paired until Revoke. */
      this.startWatchdog();
      void ensureMicForegroundService(AppState?.currentState === 'active');
      setTimeout(() => {
        void (async () => {
          this.startWatchdog();
          void saveSenderRecoveryConfig(creds.deviceId, SOCKET_URL);
          await ensureMicForegroundService(AppState?.currentState === 'active');
          await this.attachSignaling(api, creds, settings, true).catch(() => undefined);
          await this.refreshPaired(api);
          await this.pollPending(api);
          this.attemptAutoApprove();
          const ignored = await this.refreshBatteryStatus();
          if (!ignored) {
            void this.promptBatteryOptimization();
          }
        })().catch(() => undefined);
      }, 300);
    } catch (err) {
      this.update({
        error:
          err instanceof Error
            ? err.message
            : 'Could not connect. Check the key and internet, then tap Connect again.',
      });
      throw err;
    } finally {
      this.update({busy: false});
    }
  }

  async decide(allow: boolean, approvalPermissions: RemotePermissions): Promise<void> {
    const snap = secureMic.getSnapshot();
    this.update({busy: true, error: null});
    try {
      if (snap.pendingPairing) {
        if (allow) {
          await secureMic.approvePairing(approvalPermissions);
          if (this.api) await this.refreshPaired(this.api);
        } else {
          await secureMic.denyPairing();
        }
      } else if (snap.pendingSessionRequest) {
        if (allow) {
          await secureMic.approveSessionRequest(approvalPermissions);
        } else {
          await secureMic.denySessionRequest();
        }
      }
    } catch (err) {
      this.update({
        error: err instanceof Error ? err.message : 'Could not complete that action.',
      });
    } finally {
      this.update({busy: false});
    }
  }

  async stop(): Promise<void> {
    this.update({busy: true});
    try {
      await secureMic.stopSessionExplicit();
    } catch (err) {
      this.update({
        error: err instanceof Error ? err.message : 'Stop failed.',
      });
    } finally {
      this.update({busy: false});
    }
  }

  private async handleServerRevoked(): Promise<void> {
    this.stopPersistentTimers();
    await savePersistentAuth(false);
    await savePairedReceivers([]);
    await clearCredentials().catch(() => undefined);
    secureMic.setPersistentAuth(false);
    this.attached = false;
    this.signaling?.disconnect();
    this.signaling = null;
    this.api = null;
    this.setCreds(null);
    this.update({persistentAuth: false, serverConnected: false});
    void clearSenderRecoveryConfig();
    this.resolveHeadlessWaiters();
  }

  async revoke(): Promise<void> {
    this.stopPersistentTimers();
    await savePersistentAuth(false);
    secureMic.setPersistentAuth(false);
    const deviceId = this.state.credentials?.deviceId;
    const api = this.api;
    this.attached = false;
    this.signaling?.disconnect();
    this.signaling = null;
    this.api = null;
    this.update({persistentAuth: false, serverConnected: false});
    void clearSenderRecoveryConfig();
    await secureMic
      .stopSessionExplicit('Access revoked. Enter a new key to connect again.')
      .catch(() => undefined);
    if (api && deviceId) {
      await api.revokePairedReceiver(deviceId).catch(() => undefined);
    }
    await savePairedReceivers([]).catch(() => undefined);
    await clearCredentials().catch(() => undefined);
    this.setCreds(null);
    this.resolveHeadlessWaiters();
  }
}

export const senderController = new SenderController();

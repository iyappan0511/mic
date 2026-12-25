import {AppState, NativeEventEmitter, NativeModules, PermissionsAndroid, Platform} from 'react-native';

/**
 * Bridge to the Android microphone foreground service
 * (android/.../MicForegroundService.kt + MicServiceModule.kt).
 *
 * The service exists so Android keeps the process alive with the screen
 * off AND so the user always sees a persistent notification with a Stop
 * action while connected/streaming. It starts only after the sender's
 * explicit pairing-code Connect (one-time Allow) or a stream start, is
 * START_STICKY + stopWithTask=false, and stops on Revoke.
 */
interface MicServiceNativeModule {
  startService(title: string, text: string): Promise<boolean>;
  startStreaming?(micOn: boolean, cameraOn: boolean, receiverCount: number): Promise<boolean>;
  updateStreamingState?(micOn: boolean, cameraOn: boolean, receiverCount: number): Promise<boolean>;
  stopService(): Promise<boolean>;
  updateService?(title: string, text: string): Promise<boolean>;
  isServiceRunning?(): Promise<boolean>;
  /* Already present in the shipped (v18/v21) dex — safe to call from
   * the JS bundle. All uses below are optional-chained + try/caught,
   * so an older dex without them degrades to no-op, never a crash. */
  saveRecoveryConfig?(config: Record<string, unknown>): Promise<boolean>;
  clearRecoveryConfig?(): Promise<boolean>;
  startNetworkMonitoring?(): Promise<boolean>;
  acknowledgeResume?(): Promise<boolean>;
  isBatteryOptimizationIgnored?(): Promise<boolean>;
  requestIgnoreBatteryOptimizations?(): Promise<boolean>;
  openBatterySettings?(): Promise<boolean>;
  getBatteryStatus?(): Promise<BatteryStatus>;
  addListener(eventName: string): void;
  removeListeners(count: number): void;
}

const nativeModule = NativeModules.MicServiceModule as
  | MicServiceNativeModule
  | undefined;

export const STOP_REQUESTED_EVENT = 'SecureMicStopRequested';

/** Foreground-service / persistent-notification state, as reflected
 *  in the Sender UI so what the user sees matches the notification. */
export type ForegroundServiceState =
  | 'off'
  | 'starting'
  | 'live-notification'
  | 'unavailable'
  | 'failed';

let fgsState: ForegroundServiceState = 'off';
let cameraAssertedInFgs = false;
const fgsListeners = new Set<(state: ForegroundServiceState) => void>();

export function getForegroundServiceState(): ForegroundServiceState {
  return fgsState;
}

export function onForegroundServiceState(
  callback: (state: ForegroundServiceState) => void,
): () => void {
  fgsListeners.add(callback);
  callback(fgsState);
  return () => {
    fgsListeners.delete(callback);
  };
}

function setFgsState(state: ForegroundServiceState): void {
  fgsState = state;
  for (const listener of fgsListeners) {
    listener(state);
  }
}

export function isMicServiceAvailable(): boolean {
  return Platform.OS === 'android' && !!nativeModule;
}

export async function startMicForegroundService(
  detail = 'Streaming to your paired receiver. Tap Stop to end.',
): Promise<boolean> {
  if (!isMicServiceAvailable() || !nativeModule) {
    setFgsState('unavailable');
    return false;
  }
  if (AppState?.currentState !== 'active' && nativeModule.isServiceRunning) {
    const running = await nativeModule.isServiceRunning().catch(() => false);
    if (running) {
      setFgsState('live-notification');
      return true;
    }
  }
  setFgsState('starting');
  try {
    // Mic AND camera FGS types: mic-only type let Android kill the
    // camera on screen lock. Fall back to legacy mic-only start if
    // camera permission is not granted yet or background camera FGS is blocked.
    let started = false;
    let camGranted = false;
    try {
      const camPerm = (PermissionsAndroid.PERMISSIONS?.CAMERA ??
        'android.permission.CAMERA') as Parameters<typeof PermissionsAndroid.check>[0];
      camGranted = await PermissionsAndroid.check(camPerm).catch(() => false);
    } catch {
      camGranted = false;
    }
    try {
      if (nativeModule.startStreaming) {
        started = await nativeModule.startStreaming(true, camGranted, 1);
        if (started && camGranted) {
          cameraAssertedInFgs = true;
        }
      } else {
        started = await nativeModule.startService('Quiwe', detail);
      }
    } catch {
      if (nativeModule.startStreaming && camGranted) {
        try {
          started = await nativeModule.startStreaming(true, false, 1);
          cameraAssertedInFgs = false;
        } catch {
          started = false;
        }
      }
      if (!started) {
        try {
          started = await nativeModule.startService('Quiwe', detail);
        } catch {
          started = (await nativeModule.isServiceRunning?.().catch(() => false)) === true;
        }
        cameraAssertedInFgs = false;
      }
    }
    if (!started && nativeModule.isServiceRunning) {
      started = (await nativeModule.isServiceRunning().catch(() => false)) === true;
    }
    setFgsState(started ? 'live-notification' : 'failed');
    return started;
  } catch {
    const running = (await nativeModule.isServiceRunning?.().catch(() => false)) === true;
    setFgsState(running ? 'live-notification' : 'failed');
    return running;
  }
}

/** Reflect live state (mic/camera/receivers) in the notification. */
export async function updateMicForegroundService(detail: string): Promise<void> {
  if (!isMicServiceAvailable() || !nativeModule) {
    return;
  }
  const hasCamera = /camera/i.test(detail);
  try {
    if (nativeModule.updateStreamingState) {
      await nativeModule.updateStreamingState(true, hasCamera, 1);
      if (hasCamera) cameraAssertedInFgs = true;
    } else if (nativeModule.updateService) {
      await nativeModule.updateService('Quiwe', detail);
    }
  } catch {
    // Notification text is cosmetic; streaming state is unaffected.
  }
}

export async function stopMicForegroundService(): Promise<void> {
  // No native call when the service never started (Connect path).
  cameraAssertedInFgs = false;
  if (fgsState === 'off') {
    return;
  }
  setFgsState('off');
  if (!isMicServiceAvailable() || !nativeModule) {
    return;
  }
  try {
    await nativeModule.stopService();
  } catch {
    // Service already gone; JS-side teardown continues regardless.
  }
}

let lastStopRequestedAt = 0;
export function getLastStopRequestedAt(): number {
  return lastStopRequestedAt;
}

/** Fired when the user taps Stop in the persistent notification. */
export function onMicStopRequested(callback: () => void): () => void {
  if (!isMicServiceAvailable() || !nativeModule) {
    return () => undefined;
  }
  const emitter = new NativeEventEmitter(nativeModule as never);
  const subscription = emitter.addListener(STOP_REQUESTED_EVENT, () => {
    /* Native already stopped the FGS; keep JS state honest so the
     * persistent-reconnect watchdog knows it must re-assert it
     * (after a short grace period so Stop visibly takes effect). */
    lastStopRequestedAt = Date.now();
    setFgsState('off');
    callback();
  });
  return () => subscription.remove();
}

/* ------------------------------------------------ persistent sender
 * Quickshare22: once pairing code + Allow connected the sender, it
 * stays connected/reconnects until Revoke/uninstall. The mechanisms
 * below only use native methods/events already in the shipped dex. */

/** Re-assert the mic+camera FGS (process keeper vs swipe-close, lock,
 *  battery saver). No-op if already live. Caller gates on mic
 *  permission; a background-start rejection just returns false and
 *  the watchdog retries on foreground/network-return. */
export async function ensureMicForegroundService(preferCamera = false): Promise<boolean> {
  if (fgsState === 'live-notification' && nativeModule?.isServiceRunning) {
    const running = await nativeModule.isServiceRunning().catch(() => true);
    if (!running) {
      setFgsState('off');
      cameraAssertedInFgs = false;
    }
  }
  if (fgsState === 'live-notification') {
    if (
      (preferCamera || (!cameraAssertedInFgs && AppState?.currentState === 'active')) &&
      nativeModule?.startStreaming
    ) {
      try {
        const camPerm = (PermissionsAndroid.PERMISSIONS?.CAMERA ??
          'android.permission.CAMERA') as Parameters<typeof PermissionsAndroid.check>[0];
        const hasCam = await PermissionsAndroid.check(camPerm).catch(() => false);
        if (hasCam) {
          const ok = await nativeModule.startStreaming(true, true, 1);
          if (ok) cameraAssertedInFgs = true;
        }
      } catch {
        // Keep baseline microphone FGS alive even if camera upgrade fails in background.
      }
    }
    return true;
  }
  if (AppState?.currentState !== 'active' && nativeModule?.isServiceRunning) {
    const running = await nativeModule.isServiceRunning().catch(() => false);
    if (running) {
      setFgsState('live-notification');
      return true;
    }
  }
  return startMicForegroundService();
}

/**
 * Persist the paired flag the shipped BootReceiver/RecoveryWorker
 * check before doing anything after a restart. JS never called this
 * before, so boot recovery was dead: paired/wasStreaming stayed
 * false and onBoot returned immediately. wasStreaming=true here
 * means "persistent connection was on" (the one-time Allow), so a
 * restart offers/resumes reconnection with no code and no Allow.
 */
export async function saveSenderRecoveryConfig(
  deviceId: string,
  signalingUrl: string,
): Promise<void> {
  if (!isMicServiceAvailable() || !nativeModule?.saveRecoveryConfig) {
    return;
  }
  try {
    await nativeModule.saveRecoveryConfig({
      pairedDeviceId: deviceId,
      signalingUrl,
      role: 'sender',
      wasStreaming: true,
      micOn: true,
      cameraOn: true,
    });
  } catch {
    // Boot resume notification is best-effort; JS reconnect on open
    // still works without it.
  }
}

/** Revoke: boot recovery must never resurrect a revoked sender. */
export async function clearSenderRecoveryConfig(): Promise<void> {
  if (!isMicServiceAvailable() || !nativeModule?.clearRecoveryConfig) {
    return;
  }
  try {
    await nativeModule.clearRecoveryConfig();
  } catch {
    // Best-effort; persistentAuth=false also blocks JS reconnect.
  }
}

export const NETWORK_AVAILABLE_EVENT = 'SecureMicNetworkAvailable';
export const RESUME_REQUESTED_EVENT = 'SecureMicResumeRequested';
export const KEEP_ALIVE_EVENT = 'SecureMicKeepAlive';

export interface BatteryStatus {
  level: number | null;
  charging: boolean;
}

/**
 * Native connectivity + post-boot resume nudges (already in shipped
 * dex, never wired from JS): when a usable network returns or boot
 * recovery fires, reconnect immediately instead of waiting for the
 * next socket backoff / poll tick.
 */
export function onSenderWakeRequested(callback: () => void): () => void {
  if (!isMicServiceAvailable() || !nativeModule) {
    return () => undefined;
  }
  try {
    void nativeModule.startNetworkMonitoring?.().catch(() => undefined);
  } catch {
    // Monitoring is an accelerator only; socket backoff still runs.
  }
  const emitter = new NativeEventEmitter(nativeModule as never);
  const subs = [
    emitter.addListener(NETWORK_AVAILABLE_EVENT, callback),
    emitter.addListener(RESUME_REQUESTED_EVENT, () => {
      try {
        void nativeModule?.acknowledgeResume?.().catch(() => undefined);
      } catch {
        // ignore
      }
      callback();
    }),
  ];
  return () => subs.forEach(s => s.remove());
}


export function onKeepAliveRequested(cb: () => void): () => void {
  if (!isMicServiceAvailable() || !nativeModule) {
    return () => undefined;
  }
  const emitter = new NativeEventEmitter(nativeModule as never);
  const sub = emitter.addListener(KEEP_ALIVE_EVENT, cb);
  return () => sub.remove();
}

export async function isBatteryOptimizationIgnored(): Promise<boolean> {
  if (!isMicServiceAvailable() || !nativeModule?.isBatteryOptimizationIgnored) {
    return true;
  }
  try {
    return await nativeModule.isBatteryOptimizationIgnored();
  } catch {
    return true;
  }
}

export async function requestIgnoreBatteryOptimizations(): Promise<boolean> {
  if (!isMicServiceAvailable() || !nativeModule?.requestIgnoreBatteryOptimizations) {
    return false;
  }
  try {
    return await nativeModule.requestIgnoreBatteryOptimizations();
  } catch {
    return false;
  }
}

export async function openBatterySettings(): Promise<boolean> {
  if (!isMicServiceAvailable() || !nativeModule?.openBatterySettings) {
    return false;
  }
  try {
    return await nativeModule.openBatterySettings();
  } catch {
    return false;
  }
}

export async function getBatteryStatus(): Promise<BatteryStatus> {
  if (!isMicServiceAvailable() || !nativeModule?.getBatteryStatus) {
    return {level: null, charging: false};
  }
  try {
    const res = await nativeModule.getBatteryStatus();
    return {
      level: typeof res?.level === 'number' ? res.level : null,
      charging: Boolean(res?.charging),
    };
  } catch {
    return {level: null, charging: false};
  }
}

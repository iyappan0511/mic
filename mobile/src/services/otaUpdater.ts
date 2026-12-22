import {AppState, NativeModules, Platform} from 'react-native';
import {secureMic} from './webrtc';

interface OtaModule {
  checkForOtaUpdate?(): Promise<{
    updated?: boolean;
    needsReload?: boolean;
    version?: string;
  }>;
  applyOtaReload?(): Promise<boolean>;
  markOtaHealthy?(): Promise<boolean>;
}

const nativeModule = NativeModules.MicServiceModule as OtaModule | undefined;

const CHECK_INTERVAL_MS = 120_000;
let inFlight = false;
let lastCheckedAt = 0;
let started = false;
let pendingReloadUnsub: (() => void) | null = null;
let appStateReloadSub: {remove?: () => void} | null = null;

export function markOtaBundleHealthy(): void {
  if (Platform.OS !== 'android' || !nativeModule?.markOtaHealthy) return;
  void nativeModule.markOtaHealthy().catch(() => undefined);
}

function isLiveStreamingNow(): boolean {
  const snap = secureMic.getSnapshot();
  return (
    snap.status === 'live' ||
    snap.status === 'listening' ||
    snap.connectionState === 'LIVE'
  );
}

function canReloadNow(): boolean {
  return AppState.currentState === 'active' && !isLiveStreamingNow();
}

function clearPendingReloadListeners(): void {
  pendingReloadUnsub?.();
  pendingReloadUnsub = null;
  appStateReloadSub?.remove?.();
  appStateReloadSub = null;
}

function tryPendingReload(): void {
  if (!canReloadNow()) return;
  clearPendingReloadListeners();
  void nativeModule?.applyOtaReload?.().catch(() => undefined);
}

async function applyReloadWhenSafe(): Promise<void> {
  if (Platform.OS !== 'android' || !nativeModule?.applyOtaReload) return;
  if (canReloadNow()) {
    clearPendingReloadListeners();
    await nativeModule.applyOtaReload().catch(() => undefined);
    return;
  }
  if (!pendingReloadUnsub) {
    pendingReloadUnsub = secureMic.subscribe(() => {
      tryPendingReload();
    });
  }
  if (!appStateReloadSub) {
    try {
      appStateReloadSub =
        AppState?.addEventListener?.('change', () => {
          tryPendingReload();
        }) ?? null;
    } catch {
      // ignore
    }
  }
}

export async function checkAndApplyOtaUpdate(force = false): Promise<void> {
  if (Platform.OS !== 'android' || !nativeModule?.checkForOtaUpdate) return;
  if (inFlight) return;
  const now = Date.now();
  if (!force && now - lastCheckedAt < CHECK_INTERVAL_MS) return;

  inFlight = true;
  lastCheckedAt = now;
  try {
    const res = await nativeModule.checkForOtaUpdate();
    if (res?.updated || res?.needsReload) {
      await applyReloadWhenSafe();
    }
  } catch {
    // non-fatal: retry on next cycle
  } finally {
    inFlight = false;
  }
}

export function startOtaAutoCheck(): void {
  if (started || Platform.OS !== 'android') return;
  started = true;
  setTimeout(() => {
    void checkAndApplyOtaUpdate(true);
  }, 3000);
  try {
    AppState?.addEventListener?.('change', (nextState: string) => {
      if (nextState === 'active') {
        void checkAndApplyOtaUpdate(false);
      }
    });
  } catch {
    // ignore
  }
}

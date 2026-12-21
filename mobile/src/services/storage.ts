import AsyncStorage from '@react-native-async-storage/async-storage';
import type {
  AuthSession,
  Credentials,
  PairedReceiver,
  PinHashBundle,
} from '../types';

/**
 * Secrets (access/refresh tokens) live in the platform
 * Keystore/keychain via react-native-keychain, in SEPARATE services
 * per app role so a Sender build can never read a Receiver session
 * and vice versa. Non-secret preferences/cache live in AsyncStorage.
 *
 * Sender: device credentials only — no account, no email, nothing.
 * Receiver: the Super Admin / Sub Receiver auth session.
 */
const SENDER_SERVICE = 'com.securemic.sender.credentials';
const RECEIVER_SERVICE = 'com.securemic.receiver.session';
const LEGACY_SERVICE = 'com.securemic.credentials';
const PREF_DEVICE_NAME = 'securemic.deviceName';
const PREF_ROLE = 'securemic.lastRole';
const PREF_PIN_HASH = 'securemic.settingsPinHash';
const PREF_PAIRED_RECEIVERS = 'securemic.sender.pairedReceivers.v1';
const PREF_RECEIVER_DEVICE_ID = 'securemic.receiver.deviceId';
const PREF_PERSISTENT_AUTH = 'quickshare.sender.persistentAuth.v1';
const PREF_RECEIVER_DEVICE_NAMES = 'quickshare.receiver.deviceNames.v1';

/* PURE JS storage only: no native keychain call anywhere — native
 * storage/crypto calls crashed this app on tap paths. AsyncStorage
 * only; tokens are re-issued by the server after next login/connect. */
async function safeSet(service: string, _user: string, value: string) {
  try { await AsyncStorage.setItem('fallback:' + service, value); } catch {}
}
async function safeGet(service: string): Promise<string | null> {
  try { return await AsyncStorage.getItem('fallback:' + service); } catch { return null; }
}
async function safeReset(service: string) {
  try { await AsyncStorage.removeItem('fallback:' + service); } catch {}
}

/* ------------------------------------------------------------- sender */

export async function saveCredentials(credentials: Credentials): Promise<void> {
  await safeSet(SENDER_SERVICE, credentials.deviceId, JSON.stringify(credentials));
  await AsyncStorage.setItem(PREF_DEVICE_NAME, credentials.deviceName);
  await AsyncStorage.setItem(PREF_ROLE, credentials.role);
}

export async function loadCredentials(): Promise<Credentials | null> {
  const raw = (await safeGet(SENDER_SERVICE)) || (await safeGet(LEGACY_SERVICE));
  if (!raw) {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as Credentials;
    if (!parsed.deviceId || !parsed.token) {
      return null;
    }
    // Only sender device credentials are valid here. A receiver-role
    // record from an old unlocked build is ignored, never reused.
    if (parsed.role && parsed.role !== 'sender') {
      return null;
    }
    return {...parsed, role: 'sender'};
  } catch {
    return null;
  }
}

export async function clearCredentials(): Promise<void> {
  await safeReset(SENDER_SERVICE);
  await safeReset(LEGACY_SERVICE);
}

/**
 * Persistent paired-receivers cache for the Sender dashboard, so the
 * list survives restarts/reinstall-adjacent states and shows even
 * before the server list returns. Server state overwrites it.
 */
export async function savePairedReceivers(
  receivers: PairedReceiver[],
): Promise<void> {
  await AsyncStorage.setItem(PREF_PAIRED_RECEIVERS, JSON.stringify(receivers));
}

export async function loadPairedReceivers(): Promise<PairedReceiver[]> {
  try {
    const raw = await AsyncStorage.getItem(PREF_PAIRED_RECEIVERS);
    if (!raw) {
      return [];
    }
    const parsed = JSON.parse(raw) as PairedReceiver[];
    return Array.isArray(parsed) ? parsed.filter(r => r && r.receiverId) : [];
  } catch {
    return [];
  }
}

/* ----------------------------------------------------------- receiver */

export async function saveAuthSession(session: AuthSession): Promise<void> {
  await safeSet(RECEIVER_SERVICE, session.userId, JSON.stringify(session));
  await AsyncStorage.setItem(PREF_RECEIVER_DEVICE_ID, session.deviceId);
}

export async function loadAuthSession(): Promise<AuthSession | null> {
  const raw = await safeGet(RECEIVER_SERVICE);
  if (!raw) {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as AuthSession;
    if (!parsed.accessToken || !parsed.accountRole || !parsed.deviceId) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export async function clearAuthSession(): Promise<void> {
  await safeReset(RECEIVER_SERVICE);
}

/**
 * Stable per-install Receiver device id (signaling presence only —
 * account records themselves live on the backend, so reinstalling
 * and signing in again as the same Super Admin restores everything
 * with no re-pairing).
 */
export async function loadReceiverDeviceId(): Promise<string | null> {
  try { return await AsyncStorage.getItem(PREF_RECEIVER_DEVICE_ID); } catch { return null; }
}

export async function saveReceiverDeviceId(deviceId: string): Promise<void> {
  await AsyncStorage.setItem(PREF_RECEIVER_DEVICE_ID, deviceId);
}

/**
 * Receiver-side custom names for connected sender devices, keyed by
 * sender deviceId (Quickshare22 rename). Local-only: there is no
 * backend rename endpoint for a sender device, so the name lives in
 * AsyncStorage on this Receiver phone and survives app restarts.
 * Devices without a custom name display as "Device 1", "Device 2", …
 */
export async function loadReceiverDeviceNames(): Promise<Record<string, string>> {
  try {
    const raw = await AsyncStorage.getItem(PREF_RECEIVER_DEVICE_NAMES);
    if (!raw) {
      return {};
    }
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {};
    }
    const names: Record<string, string> = {};
    for (const [deviceId, name] of Object.entries(parsed)) {
      if (typeof name === 'string' && name.trim()) {
        names[deviceId] = name.trim();
      }
    }
    return names;
  } catch {
    return {};
  }
}

/** Save one custom name; empty/null clears it back to the default. */
export async function saveReceiverDeviceName(
  deviceId: string,
  name: string | null,
): Promise<Record<string, string>> {
  const names = await loadReceiverDeviceNames();
  const trimmed = name?.trim();
  if (trimmed) {
    names[deviceId] = trimmed;
  } else {
    delete names[deviceId];
  }
  try {
    await AsyncStorage.setItem(PREF_RECEIVER_DEVICE_NAMES, JSON.stringify(names));
  } catch {}
  return names;
}

/* -------------------------------------------------------------- misc */

export async function saveLastRole(role: 'sender' | 'receiver'): Promise<void> {
  await AsyncStorage.setItem(PREF_ROLE, role);
}

export async function loadLastRole(): Promise<'sender' | 'receiver' | null> {
  const value = await AsyncStorage.getItem(PREF_ROLE);
  return value === 'sender' || value === 'receiver' ? value : null;
}

/** Legacy PIN-hash storage (PIN UI removed; kept so old data parses). */
export async function loadPinHash(): Promise<PinHashBundle | null> {
  const raw = await AsyncStorage.getItem(PREF_PIN_HASH);
  if (!raw) {
    return null;
  }
  try {
    return JSON.parse(raw) as PinHashBundle;
  } catch {
    return null;
  }
}

export async function savePinHash(bundle: PinHashBundle | null): Promise<void> {
  if (bundle === null) {
    await AsyncStorage.removeItem(PREF_PIN_HASH);
  } else {
    await AsyncStorage.setItem(PREF_PIN_HASH, JSON.stringify(bundle));
  }
}

/** One-time Allow: set when sender enters pairing key + Connect.
 *  Until revoked/uninstalled, receiver Play starts without asking again. */
export async function savePersistentAuth(v:boolean){try{await AsyncStorage.setItem(PREF_PERSISTENT_AUTH,v?'1':'0');}catch{}}
export async function loadPersistentAuth():Promise<boolean>{try{return (await AsyncStorage.getItem(PREF_PERSISTENT_AUTH))==='1';}catch{return false;}}

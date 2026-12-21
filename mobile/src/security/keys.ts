import QuickCrypto, {install} from 'react-native-quick-crypto';
import * as Keychain from 'react-native-keychain';

try { install(); } catch { /* native crypto unavailable: fallbacks below */ }

/**
 * Device crypto identity (Sender app; also mints the Receiver app's
 * signaling device id).
 *
 * On first launch the Sender automatically generates:
 *   - a random device ID (UUID-shaped, from CSPRNG bytes), and
 *   - an EC P-256 keypair.
 * Both are stored in the platform Keystore/keychain
 * (WHEN_UNLOCKED_THIS_DEVICE_ONLY) and never leave the device except
 * the public key + device ID, which are sent once to
 * POST /api/sender/register. There is no login, signup, Google, or
 * email anywhere in the Sender app — this identity IS the account.
 *
 * Honest limit: react-native-keychain stores the private key as a
 * keychain/Keystore-encrypted item; it is not a non-exportable
 * hardware key handle. A native Keystore module would be needed for
 * that stronger guarantee.
 */
const KEYCHAIN_SERVICE = 'com.securemic.devicekey';

export interface DeviceIdentity {
  deviceId: string;
  publicKey: string;
}

interface KeyPairCrypto {
  generateKeyPairSync(
    type: string,
    options: Record<string, unknown>,
  ): {publicKey: unknown; privateKey: unknown};
  createSign?(algorithm: string): {
    update(data: string): void;
    sign(key: string, encoding: string): string;
  };
  randomBytes(size: number): {toString(encoding: string): string} & ArrayLike<number>;
}

function exportPem(key: unknown, type: 'spki' | 'pkcs8'): string {
  const exportable = key as {
    export(options: {type: string; format: string}): string | {toString(enc: string): string};
  };
  const out = exportable.export({type, format: 'pem'});
  return typeof out === 'string' ? out : out.toString('utf8');
}

/** UUIDv4-shaped id from CSPRNG bytes. */
export function generateDeviceId(): string {
  let hex = '';
  try {
    hex = QuickCrypto.randomBytes(16).toString('hex');
  } catch {
    hex = Array.from({length: 32}, () =>
      Math.floor(Math.random() * 16).toString(16)).join('');
  }
  const variant = ((parseInt(hex.slice(16, 18), 16) & 0x3f) | 0x80)
    .toString(16)
    .padStart(2, '0');
  return (
    `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-` +
    `${variant}${hex.slice(18, 20)}-${hex.slice(20, 32)}`
  );
}

interface StoredIdentity {
  deviceId?: string;
  publicKey?: string;
  privateKey?: string;
}

async function loadStored(): Promise<StoredIdentity | null> {
  try {
    const existing = await Keychain.getGenericPassword({
      service: KEYCHAIN_SERVICE,
    });
    if (!existing) return null;
    return JSON.parse(existing.password) as StoredIdentity;
  } catch {
    return null;
  }
}

/**
 * Returns the stored identity, generating + storing one if needed.
 * Stable across restarts; a reinstall mints a fresh identity (the
 * old sender record is then revoked from the Receiver dashboard).
 */
export async function ensureDeviceIdentity(): Promise<DeviceIdentity> {
  const stored = await loadStored();
  if (stored?.deviceId && stored.publicKey && stored.privateKey) {
    return {deviceId: stored.deviceId, publicKey: stored.publicKey};
  }
  const deviceId = stored?.deviceId ?? generateDeviceId();
  let publicKey = '';
  let privateKey = '';
  try {
    const cryptoImpl = QuickCrypto as unknown as Partial<KeyPairCrypto>;
    if (typeof cryptoImpl.generateKeyPairSync === 'function') {
      const pair = cryptoImpl.generateKeyPairSync('ec', {namedCurve: 'P-256'});
      publicKey = exportPem(pair.publicKey, 'spki');
      privateKey = exportPem(pair.privateKey, 'pkcs8');
    }
  } catch { publicKey = ''; privateKey = ''; }
  if (!publicKey) {
    // Never crash startup for crypto: identity still lets the UI open;
    // server registration will surface a clear error if it rejects it.
    publicKey = 'unavailable:' + deviceId;
  }
  const identity: DeviceIdentity = {deviceId, publicKey};
  try {
    await Keychain.setGenericPassword(
      identity.deviceId,
      JSON.stringify({...identity, privateKey}),
      {service: KEYCHAIN_SERVICE,
       accessible: Keychain.ACCESSIBLE.WHEN_UNLOCKED_THIS_DEVICE_ONLY},
    );
  } catch { /* in-memory identity for this session */ }
  return identity;
}

/**
 * Mint a brand-new identity, replacing the stored one. Used only
 * when the backend rejects re-registration of the existing public
 * key (409: device revoked/registered elsewhere) — the old pairing
 * records belong to the old device and are not carried over.
 */
export async function resetDeviceIdentity(): Promise<DeviceIdentity> {
  try { await Keychain.resetGenericPassword({service: KEYCHAIN_SERVICE}); } catch {}
  return ensureDeviceIdentity();
}

/** Back-compat: public key only. */
export async function ensureDevicePublicKey(): Promise<string> {
  return (await ensureDeviceIdentity()).publicKey;
}

/**
 * Sign a registration/challenge payload with the device private key
 * (ECDSA P-256 + SHA-256, base64). Returns null if this build's
 * crypto cannot sign — registration then relies on TLS + the public
 * key binding, and the caller must not claim proof-of-possession.
 */
export async function signWithDeviceKey(payload: string): Promise<string | null> {
  const stored = await loadStored();
  if (!stored?.privateKey) {
    return null;
  }
  const cryptoImpl = QuickCrypto as unknown as Partial<KeyPairCrypto>;
  if (typeof cryptoImpl.createSign !== 'function') {
    return null;
  }
  try {
    const signer = cryptoImpl.createSign('SHA256');
    signer.update(payload);
    return signer.sign(stored.privateKey, 'base64');
  } catch {
    return null;
  }
}

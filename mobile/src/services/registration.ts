import {Platform} from 'react-native';
import type {Credentials, TokenPair} from '../types';
import {ApiClient, ApiError} from './api';
import {loadCredentials, saveCredentials} from './storage';

/**
 * Sender identity bootstrap — PURE JS + API ONLY.
 *
 * No quick-crypto / keychain native call anywhere in this path:
 * the synchronous native keypair generation crashed the Sender app
 * on Connect tap (native abort, not catchable from JS) — the same
 * crash previously fixed on the Receiver + path. The backend
 * registers a sender without a client publicKey (server-side key
 * generation) and returns deviceId + token; credentials persist in
 * AsyncStorage. Re-register only if the backend says the stored
 * device is gone/revoked (401/404 on a probe).
 */
export async function ensureSenderIdentity(
  existing: Credentials | null,
  deviceName: string,
  onCredentials?: (credentials: Credentials) => void,
): Promise<{credentials: Credentials; api: ApiClient}> {
  let current: Credentials | null =
    existing && existing.role === 'sender' ? existing : null;
  if (!current) {
    current = await loadCredentials().catch(() => null);
  }

  const persistRotation = async (tokens: TokenPair) => {
    if (!current) return;
    current = {
      ...current,
      token: tokens.accessToken,
      refreshToken: tokens.refreshToken ?? current.refreshToken,
      accessTokenExpiresAt: tokens.accessTokenExpiresAt,
    };
    await saveCredentials(current).catch(() => undefined);
    onCredentials?.(current);
  };

  if (current) {
    const api = new ApiClient(undefined, {
      accessToken: current.token,
      refreshToken: current.refreshToken,
      accessTokenExpiresAt: current.accessTokenExpiresAt,
      onTokensRotated: persistRotation,
    });
    try {
      await api.sessionStatus();
      return {credentials: current, api};
    } catch (error) {
      if (!(error instanceof ApiError) || (error.status !== 401 && error.status !== 404)) {
        return {credentials: current, api};
      }
      // Revoked/unknown device: fall through and re-register fresh.
    }
  }

  const api = new ApiClient(undefined, {onTokensRotated: persistRotation});
  const credentials = await api.registerSender({
    deviceId: '',
    deviceName: deviceName.trim() || 'Sender phone',
    platform: Platform.OS,
  });
  current = credentials;
  await saveCredentials(credentials).catch(() => undefined);
  onCredentials?.(credentials);
  return {credentials, api};
}

export async function ensureCredentials(
  existing: Credentials | null,
  deviceName: string,
  role: 'sender' | 'receiver',
): Promise<{credentials: Credentials; api: ApiClient}> {
  if (role !== 'sender') {
    throw new Error(
      'Receiver app does not register devices. Sign in as Super Admin or Sub Receiver.',
    );
  }
  return ensureSenderIdentity(existing, deviceName);
}

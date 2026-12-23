import {AppState, PermissionsAndroid, Platform} from 'react-native';

/**
 * Runtime permissions. The Sender app asks for mic/camera/notification
 * when it is first opened (with the explanation in each dialog) so
 * connecting is one code entry afterwards; granting permission alone
 * never starts streaming — mic/camera run only after Connect + Allow
 * for a live request, with the LIVE notification + Stop visible.
 * Permissions are never granted remotely.
 *
 * Permission strings are accessed structurally: the real RN types
 * use a `Permission` union, the offline shim declares a subset.
 */
type PermissionName = Parameters<typeof PermissionsAndroid.check>[0];

function permission(name: string): PermissionName {
  const map = PermissionsAndroid.PERMISSIONS as unknown as Record<
    string,
    string
  >;
  return (map[name] ?? `android.permission.${name}`) as PermissionName;
}

async function requestAndroid(
  name: string,
  title: string,
  message: string,
): Promise<boolean> {
  const perm = permission(name);
  const already = await PermissionsAndroid.check(perm).catch(() => false);
  if (already) {
    return true;
  }
  if (AppState?.currentState && AppState.currentState !== 'active') {
    return false;
  }
  try {
    const result = await PermissionsAndroid.request(perm, {
      title,
      message,
      buttonPositive: 'Allow',
      buttonNegative: 'Cancel',
    });
    return result === PermissionsAndroid.RESULTS.GRANTED;
  } catch {
    return false;
  }
}

export async function requestMicrophonePermission(): Promise<boolean> {
  if (Platform.OS !== 'android') {
    return true; // iOS prompts via getUserMedia usage description
  }
  return requestAndroid(
    'RECORD_AUDIO',
    'Microphone permission',
    'SecureMic uses the microphone only after you tap Start or Allow, ' +
      'and only streams to receivers you paired and approved. A ' +
      'persistent notification with a Stop button is shown while live.',
  );
}

export async function requestCameraPermission(): Promise<boolean> {
  if (Platform.OS !== 'android') {
    return true;
  }
  return requestAndroid(
    'CAMERA',
    'Camera permission',
    'SecureMic uses the camera only after you tap Start with video ' +
      'on, or Allow a request with video/camera-switch permission.',
  );
}

/** Android 13+; denial must not block streaming, but the Stop
 *  notification may then be hidden by the OS — surface that. */
export async function requestNotificationPermission(): Promise<boolean> {
  if (Platform.OS !== 'android' || Number(Platform.Version) < 33) {
    return true;
  }
  if (await PermissionsAndroid.check(permission('POST_NOTIFICATIONS'))) return true;
  if (AppState?.currentState && AppState.currentState !== 'active') {
    return false;
  }
  try {
    const result = await PermissionsAndroid.request(
      permission('POST_NOTIFICATIONS'),
    );
    return result === PermissionsAndroid.RESULTS.GRANTED;
  } catch {
    return false;
  }
}

export interface SenderPermissionState {
  microphone: boolean;
  camera: boolean;
  notifications: boolean;
}

/** First-open permission ask for the Sender app: mic, camera, then
 *  notification, each with its own explanation dialog. Returns what
 *  was granted; denial never crashes or blocks the pairing box. */
export async function requestSenderPermissionsOnOpen(): Promise<SenderPermissionState> {
  const microphone = await requestMicrophonePermission().catch(() => false);
  const camera = await requestCameraPermission().catch(() => false);
  const notifications = await requestNotificationPermission().catch(() => false);
  return {microphone, camera, notifications};
}

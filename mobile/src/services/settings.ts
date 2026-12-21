import AsyncStorage from '@react-native-async-storage/async-storage';
import {DEFAULT_VIDEO_QUALITY} from '../config';
import type {
  AudioQuality,
  RemotePermissions,
  Role,
  VideoQuality,
} from '../types';

export interface AppSettings {
  deviceName: string;
  role: Role;
  autoReconnect: boolean;
  localAudioBuffer: boolean;
  notifications: boolean;
  audioQuality: AudioQuality;
  videoQuality: VideoQuality;
  /**
   * Sender only: default remote-access permissions pre-filled on the
   * Allow/Deny screens. The per-request toggles are what actually
   * get granted; these are only the starting position.
   */
  remotePermissions: RemotePermissions;
  /** Legacy single toggle, derived from remotePermissions. */
  remoteCameraAllowed: boolean;
}

export function defaultSettings(role: Role): AppSettings {
  return {
    deviceName: role === 'sender' ? 'Sender phone' : 'Receiver phone',
    role,
    autoReconnect: true,
    localAudioBuffer: false,
    notifications: true,
    audioQuality: 'opus-32',
    videoQuality: DEFAULT_VIDEO_QUALITY,
    // One-time Allow grant: audio+video+cameraSwitch all allowed.
    remotePermissions: {audio: true, video: true, cameraSwitch: true},
    remoteCameraAllowed: true,
  };
}

const KEY = 'securemic.settings.v1';

export async function loadSettings(role: Role): Promise<AppSettings> {
  try {
    const raw = await AsyncStorage.getItem(KEY);
    if (!raw) {
      return defaultSettings(role);
    }
    const parsed = JSON.parse(raw) as Partial<AppSettings>;
    const merged: AppSettings = {...defaultSettings(role), ...parsed, role};
    if (!parsed.remotePermissions && parsed.remoteCameraAllowed) {
      merged.remotePermissions = {audio: true, video: true, cameraSwitch: true};
    }
    merged.remoteCameraAllowed =
      merged.remotePermissions.video || merged.remotePermissions.cameraSwitch;
    return merged;
  } catch {
    return defaultSettings(role);
  }
}

export async function saveSettings(settings: AppSettings): Promise<void> {
  const normalized: AppSettings = {
    ...settings,
    remoteCameraAllowed:
      settings.remotePermissions.video ||
      settings.remotePermissions.cameraSwitch,
  };
  await AsyncStorage.setItem(KEY, JSON.stringify(normalized));
}

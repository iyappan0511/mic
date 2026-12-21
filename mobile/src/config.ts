import {NativeModules} from 'react-native';
import type {AppRole, IceServerConfig, VideoQuality} from './types';

/**
 * Backend endpoints. Replace the host with the real SecureMic server
 * before release. REST base is `<host>/api`; Socket.IO connects to the
 * host root. Plain http:// is only acceptable for local development on
 * a LAN; tokens must travel over TLS in production.
 */
export const API_BASE_URL = 'https://3naq2cty2dtb7iu5c6x5mneyv4.srv.us/api';
export const SOCKET_URL = 'https://3naq2cty2dtb7iu5c6x5mneyv4.srv.us';

/**
 * TWO APPS, ONE CODEBASE — build-time role lock.
 *
 * SecureMic ships as two separate apps built from this shared source:
 *   - "SecureMic Sender"   (APP_ROLE = 'sender')
 *   - "SecureMic Receiver" (APP_ROLE = 'receiver')
 *
 * A locked build opens directly on its role's screen and offers NO
 * role switcher anywhere. The Sender app has no login/signup/Google/
 * email UI at all; the Receiver app is the only one with accounts
 * (Super Admin and Sub Receivers both by ID + password;
 * no third-party sign-in anywhere).
 *
 * How a flavor sets the role (pick one per build pipeline):
 *   1. Native: the Android flavor exposes `NativeModules.AppConfig.appRole`
 *      ('sender' | 'receiver') — e.g. a tiny module returning
 *      BuildConfig.APP_ROLE, set per product flavor. This wins.
 *   2. Source: set BUILD_APP_ROLE below to 'sender' or 'receiver' in
 *      the flavor's build (e.g. patched by CI before bundling).
 *
 * 'unlocked' is for development only: it shows the role chooser.
 * Never ship an unlocked build as either product.
 */
export const BUILD_APP_ROLE: AppRole = 'sender';

function resolveAppRole(): AppRole {
  const native = NativeModules.AppConfig as {appRole?: unknown} | undefined;
  if (native?.appRole === 'sender' || native?.appRole === 'receiver') {
    return native.appRole;
  }
  return BUILD_APP_ROLE;
}

export const APP_ROLE: AppRole = resolveAppRole();

/**
 * Fallback ICE servers. Until the backend issues TURN credentials
 * this STUN list ships. STUN alone fails on many NATs — production
 * needs TURN.
 */
export const FALLBACK_ICE_SERVERS: IceServerConfig[] = [
  {urls: 'stun:stun.l.google.com:19302'},
  {urls: 'stun:stun1.l.google.com:19302'},
  {urls: 'stun:openrelay.metered.ca:80'},
  // Free public TURN (Open Relay Project) — media relay for strict
  // NAT / mobile networks where STUN-only left video black.
  {urls: 'turn:openrelay.metered.ca:80',
   username: 'openrelayproject', credential: 'openrelayproject'},
  {urls: 'turn:openrelay.metered.ca:443',
   username: 'openrelayproject', credential: 'openrelayproject'},
  {urls: 'turn:openrelay.metered.ca:443?transport=tcp',
   username: 'openrelayproject', credential: 'openrelayproject'},
];

/** Pairing codes are exactly 6 digits and live ~2 minutes. */
export const PAIRING_CODE_LENGTH = 6;
export const PAIRING_CODE_TTL_SECONDS = 120;

/** Legacy local-PIN length (PIN UI removed; kept for stored data). */
export const PIN_LENGTH = 6;

/** Exact user-facing message when concurrent front+rear is unsupported. */
export const CAMERA_BOTH_UNSUPPORTED_MESSAGE =
  'Your Sender device does not support simultaneous front and rear camera streaming.';

/** Video quality presets. 480p15 is the default everywhere. */
export const VIDEO_QUALITY_PRESETS: Record<
  VideoQuality,
  {label: string; width: number; height: number; frameRate: number}
> = {
  '480p15': {
    label: '480p · 15 fps (default)',
    width: 854,
    height: 480,
    frameRate: 15,
  },
  '720p': {label: '720p · 30 fps', width: 1280, height: 720, frameRate: 30},
};

export const DEFAULT_VIDEO_QUALITY: VideoQuality = '480p15';

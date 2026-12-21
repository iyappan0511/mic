# SecureMic — mobile

React Native (TypeScript) app that streams one phone's microphone to
another paired phone over WebRTC. Built around one rule: **no secret
microphone**.

- The mic starts only after the sender taps **Start microphone** and
  confirms a dialog. Nothing captures audio on launch, on pairing, on
  reconnect, or on a deep link (there are no deep links).
- While live on Android, a microphone-type foreground service shows a
  **persistent notification with a Stop action**. If that service cannot
  start, the app refuses to capture audio at all.
- The receiver hears nothing until its owner taps **Listen** — the
  sender's offer is queued, not answered, before that tap.
- Signaling loss, session end, notification Stop, or swiping the app
  away all tear the stream down. Reconnection is deliberately off:
  restarting always takes a fresh explicit tap.

## Layout

```
App.tsx                     simple state navigation (no nav library)
index.js                    AppRegistry entry ("SecureMic")
src/
  config.ts                 backend URLs, fallback STUN, PIN length
  navigation/types.ts       Route union
  types/index.ts            shared + wire types
  security/pin.ts           PIN generation + salted iterated SHA-256
  services/
    api.ts                  REST client (devices, pairing salt, ICE)
    signaling.ts            Socket.IO client (session + SDP/ICE relay)
    webrtc.ts               peer connections, explicit start/listen, Opus
    micService.ts           bridge to the Android foreground service
    permissions.ts          RECORD_AUDIO / POST_NOTIFICATIONS (on tap only)
    storage.ts              keychain (token) + AsyncStorage (prefs)
    registration.ts         register-this-device helper
  hooks/                    useSecureMic, useCredentials
  components/               PrimaryButton, StatusPill, PinInput, InfoCard, DeviceRow
  screens/                  Welcome, Pairing, Sender, Receiver, DeviceManagement
android/                    manifest, Kotlin mic service + module + package,
                            MainActivity/MainApplication, minimal Gradle
tools/typecheck-shims.d.ts  offline type-check shims (not app code)
```

## Setup

Prerequisites: Node ≥ 18, JDK 17, Android Studio / SDK 35, a physical
Android device (emulator mics are unreliable for this).

```sh
cd mobile
npm install
# 1. Point src/config.ts at your backend (HTTPS/WSS in production).
# 2. Generate launcher icons (android/app/src/main/res/mipmap-*) —
#    not included; the manifest references @mipmap/ic_launcher.
npx react-native run-android
```

The `android/` folder is a minimal RN 0.76-shaped project (Gradle files,
manifest, Kotlin sources). If the Gradle wrapper / template files are
missing or you prefer a fresh template:

```sh
npx @react-native-community/cli init SecureMic --version 0.76.5
```

then copy over `App.tsx`, `index.js`, `app.json`, `src/`, the `Mic*.kt`
files into `android/app/src/main/java/com/securemic/`, add
`packages.add(MicServicePackage())` in `MainApplication.kt` (marked in
the provided file), and merge the permissions + `<service>` entry from
the provided `AndroidManifest.xml`. Native deps (`react-native-webrtc`,
`react-native-quick-crypto`, `react-native-keychain`,
`react-native-incall-manager`, AsyncStorage) autolink; rebuild after
installing them — a JS reload is not enough.

Type-check:

```sh
npm run typecheck           # after npm install, real library types
npm run typecheck:offline   # no node_modules needed; uses tools/ shims
```

## Backend contract (what the server must implement)

REST (Bearer device token on everything except registration):

| Endpoint | Body / response |
|---|---|
| `POST /devices/register` | `{deviceName, platform}` → `{deviceId, token}` |
| `GET /devices` | → `{devices: [{id, name, platform, lastSeenAt, revoked}]}` |
| `POST /devices/:id/revoke` | → `{}`; token must stop working immediately |
| `DELETE /devices/:id` | → `{}` |
| `GET /pairing/:code/salt` | → `{pinSalt, pinIterations, expiresAt}` |
| `GET /ice-servers` | → `{iceServers: [{urls, username?, credential?}]}` (short-lived TURN) |

Socket.IO (auth handshake: `{token, deviceId, role}`):

| Direction | Event | Payload / ack |
|---|---|---|
| sender → | `session:create` | `{pinAlgorithm, pinIterations, pinSalt, pinHash}` → ack `{ok, sessionId, code, expiresAt}` |
| receiver → | `session:join` | `{code, pinHash}` → ack `{ok, sessionId, senderDeviceId, senderDisplayName}` |
| server → sender | `peer:joined` / `peer:left` | `{deviceId, displayName?}` |
| either → server → peer | `signal:offer` / `signal:answer` | `{sessionId, to, sdp, type}`; server adds `from` |
| either → server → peer | `signal:ice` | `{sessionId, to, candidate \| null}`; server adds `from` |
| either → | `session:leave` | `{sessionId}` |
| server → | `session:ended` | `{sessionId, reason?}` |

Server responsibilities the client cannot enforce: verify the device
token on REST and socket connect; only relay signals between devices in
the same session; expire pairing codes within minutes and make them
single-session; **rate-limit + lock out** `GET /pairing/:code/salt` and
`session:join` per code/IP/device; revoke = kill live sockets too.

## PIN security model

- Sender generates a random 6-digit PIN (rejection-sampled,
  `react-native-quick-crypto` native RNG) and registers only
  `SHA-256 iterated 60,000× over (16-byte random salt, PIN)`
  (`src/security/pin.ts`, native `createHash` — no JS placeholder).
- Receiver fetches the salt, hashes the typed PIN locally, and sends
  only the hash. **The raw PIN never leaves either phone**, and neither
  PIN nor hash is persisted on device.
- Honest limits: a 6-digit PIN is weak if a hash leaks (iteration only
  slows guessing), and sending the hash makes it a bearer value
  (pass-the-hash) for that one short-lived session. That is why TLS,
  minute-scale expiry, single use, and server-side rate limiting /
  lockout are mandatory, not optional. A stronger future step is a PAKE
  (e.g. SPAKE2) so neither PIN nor a reusable hash crosses the wire.
- `react-native-quick-crypto` is pinned `~0.7.17` (JSI, `install()` +
  Node-style API). v1.x moved to Nitro modules and needs
  `react-native-nitro-modules`; re-check `src/security/pin.ts` imports
  if you upgrade.

## Audio / WebRTC notes

- `getUserMedia({audio: {echoCancellation, noiseSuppression,
  autoGainControl}, video: false})` — audio only, always.
- One `RTCPeerConnection` per receiver on the sender; SDP is rewritten
  so Opus is the preferred codec (`preferOpus` in `webrtc.ts`).
- Mute and stop-listening flip `track.enabled`; no renegotiation.
- Receiver audio routing (speaker/earpiece) via
  `react-native-incall-manager`.
- Media is DTLS-SRTP peer-to-peer; the server only relays signaling.
  STUN fallback is included, but real-world NAT traversal needs TURN
  credentials from `GET /ice-servers`.

## Android specifics

Permissions: `RECORD_AUDIO`, `FOREGROUND_SERVICE`,
`FOREGROUND_SERVICE_MICROPHONE`, `POST_NOTIFICATIONS`, `INTERNET`
(+ `ACCESS_NETWORK_STATE`, `MODIFY_AUDIO_SETTINGS`).

- `MicForegroundService` (Kotlin): ongoing notification, Stop action →
  JS teardown event; `START_NOT_STICKY`, `stopWithTask=true`.
- `MicServiceModule`: refuses to start the service unless
  `RECORD_AUDIO` is already granted; start failures reject, and JS then
  refuses to capture.
- Android 14+: microphone FGS must be started while the app is in the
  foreground with the permission granted — the Start tap satisfies this;
  starting from background will (correctly) fail.
- If the user denies notifications (Android 13+), streaming still works
  but the Stop notification may be hidden; the sender screen warns
  about this and the in-app Stop remains.

## Limitations / not done

- **iOS is not implemented** (no `ios/` project). It needs
  `NSMicrophoneUsageDescription`, an audio background mode /
  `AVAudioSession` handling, and ideally CallKit-style UI so listening
  is equally explicit; the JS already gates start/listen the same way.
- No launcher icons, no release signing config, no Play Store assets.
- Gradle files are minimal/reference-grade and were not built here (no
  Android SDK in the authoring environment); expect template-level
  fixes on first build. TypeScript was verified offline
  (`tsconfig.check.json`); re-run `npm run typecheck` after install —
  library type versions may surface small mismatches.
- One sender session supports multiple receivers; a receiver joins one
  session at a time. No recording, no chat, no video — by design.
- Pairing code entry is manual; QR pairing is a natural next step but
  must still require the explicit Start/Listen taps.

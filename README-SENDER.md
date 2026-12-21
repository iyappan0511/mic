# Quickshare 2.0 — Sender App Code

Sender app code only. The Receiver runs on the web:
https://3naq2cty2dtb7iu5c6x5mneyv4.srv.us/receiver

This matches Quickshare33Sender.apk (21 Dec 2026).

## Role lock

`mobile/src/config.ts` has `BUILD_APP_ROLE = 'sender'`.
The app opens directly on the clean Sender screen
(logo + Quickshare 2.0 + pairing key box + Connect).
No role chooser, no Receiver options in the Sender app.

Note: Sender and Receiver share one mobile codebase, so shared
source files (including receiver screens) are kept in `mobile/src`
to avoid breaking the build. The role lock means they are not
reachable in this Sender build. The Android `sender` flavor is in
`mobile/android/app/src/sender/`.

## Server

Server URL is set in `mobile/src/config.ts`:
- API: https://3naq2cty2dtb7iu5c6x5mneyv4.srv.us/api
- Socket: https://3naq2cty2dtb7iu5c6x5mneyv4.srv.us

Backend / web Receiver code is not in this zip.

## Behaviour

- Pairing: Receiver (web) gives a 6-digit code, Sender enters it
  and taps Connect. One-time Allow; pairing persists across phone
  and server restart until uninstall / Revoke.
- Play Audio (Receiver): mic only, camera does not start.
- Play Video (Receiver): rear camera by default + audio.
  Front only when Front is tapped on the Receiver.
- While live, the LIVE notification with Stop stays visible,
  and Android's camera/mic indicator stays visible.
  Connected / LIVE / Stop / Revoke are shown in the app.

## Build note

- `npm install` inside `mobile/` first (node_modules not included).
- A full Gradle / native rebuild is needed to compile the native
  Kotlin modules (e.g. battery percentage reporting). The shipped
  APKs were JS-bundle updates on the existing native base, so
  battery % does not show yet.
- No signing keystore is included. Use your own keystore to sign
  release builds; a different key means uninstall before install.

## Not included

node_modules, APKs, build cache, keystore/signing keys,
tunnel key, .env / secrets, backend server code, web Receiver code.

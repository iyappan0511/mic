/**
 * Offline-typecheck-only augmentations (tsconfig.check.json).
 * Excluded from tsconfig.json, where the real library types apply.
 * Declares the react-native-webrtc surface the offline shim in
 * tools/ does not cover yet.
 */
declare module 'react-native-webrtc' {
  import React = require('react');
  export const RTCView: (props: Record<string, unknown>) => React.JSX.Element;
}

/**
 * Minimal ambient declarations for OFFLINE type-checking only
 * (tsconfig.check.json), so `tsc` can validate this codebase without
 * downloading React Native + native modules. They declare only the
 * third-party surface actually used, with the real API shapes.
 * After `npm install`, tsconfig.json uses the libraries' own types and
 * this file is excluded — do not import it from app code.
 */

declare namespace React {
  type ReactNode = unknown;
  interface JSXElement {
    type: unknown;
    props: unknown;
  }
  namespace JSX {
    type Element = JSXElement;
    interface IntrinsicElements {
      [elemName: string]: Record<string, unknown>;
    }
  }
  function createElement(
    type: unknown,
    props?: Record<string, unknown> | null,
    ...children: unknown[]
  ): JSXElement;
  function useState<T>(
    initial: T | (() => T),
  ): [T, (value: T | ((prev: T) => T)) => void];
  function useEffect(
    effect: () => void | (() => void),
    deps?: unknown[],
  ): void;
  function useCallback<T extends (...args: never[]) => unknown>(
    callback: T,
    deps: unknown[],
  ): T;
  function useRef<T>(initial: T): {current: T};
  function useMemo<T>(factory: () => T, deps: unknown[]): T;
}

declare module 'react' {
  export = React;
}

declare module 'react-native' {
  import React = require('react');
  type Component = (props: Record<string, unknown>) => React.JSX.Element;
  export const View: Component;
  export const Image: Component;
  export const Text: Component;
  export const ScrollView: Component;
  export const SafeAreaView: Component;
  export const Pressable: Component;
  export const TextInput: Component;
  export const ActivityIndicator: Component;
  export const FlatList: Component;
  export const StatusBar: Component;
  export const StyleSheet: {
    create<T extends Record<string, Record<string, unknown>>>(styles: T): T;
    hairlineWidth: number;
  };
  export const Platform: {OS: string; Version: number | string};
  export const Alert: {
    alert(
      title: string,
      message?: string,
      buttons?: Array<{
        text: string;
        style?: 'default' | 'cancel' | 'destructive';
        onPress?: () => void;
      }>,
    ): void;
  };
  export const PermissionsAndroid: {
    PERMISSIONS: {RECORD_AUDIO: string; CAMERA: string; POST_NOTIFICATIONS: string};
    RESULTS: {GRANTED: string; DENIED: string; NEVER_ASK_AGAIN: string};
    check(permission: string): Promise<boolean>;
    request(
      permission: string,
      rationale?: {
        title: string;
        message: string;
        buttonPositive: string;
        buttonNegative: string;
      },
    ): Promise<string>;
  };
  export const NativeModules: Record<string, unknown>;
  export const AppState: {
    currentState: string;
    addEventListener(
      type: 'change',
      listener: (state: string) => void,
    ): {remove(): void};
  };
  export const AppRegistry: {
    registerComponent(appName: string, componentProvider: () => unknown): void;
    registerHeadlessTask(taskKey: string, taskProvider: () => (data: unknown) => Promise<void>): void;
  };
  export class NativeEventEmitter {
    constructor(nativeModule?: unknown);
    addListener(
      eventName: string,
      callback: () => void,
    ): {remove(): void};
  }
}

declare module '@react-native-async-storage/async-storage' {
  const AsyncStorage: {
    getItem(key: string): Promise<string | null>;
    setItem(key: string, value: string): Promise<void>;
    removeItem(key: string): Promise<void>;
  };
  export default AsyncStorage;
}

declare module 'react-native-keychain' {
  export const ACCESSIBLE: {WHEN_UNLOCKED_THIS_DEVICE_ONLY: string};
  export function setGenericPassword(
    username: string,
    password: string,
    options?: {service?: string; accessible?: string},
  ): Promise<unknown>;
  export function getGenericPassword(options?: {
    service?: string;
  }): Promise<false | {username: string; password: string}>;
  export function resetGenericPassword(options?: {
    service?: string;
  }): Promise<boolean>;
}

declare module 'react-native-quick-crypto' {
  interface Hash {
    update(data: string, encoding: string): Hash;
    digest(encoding: string): string;
  }
  interface QuickCrypto {
    createHash(algorithm: string): Hash;
    randomBytes(size: number): {toString(encoding: string): string} & ArrayLike<number>;
  }
  const QuickCrypto: QuickCrypto;
  export function install(): void;
  export default QuickCrypto;
}

declare module 'socket.io-client' {
  export interface Socket {
    connected: boolean;
    on(event: string, callback: (...args: never[]) => void): void;
    emit(event: string, payload: unknown, ack?: (ack: unknown) => void): void;
    removeAllListeners(): void;
    disconnect(): void;
  }
  export function io(
    url: string,
    options?: Record<string, unknown>,
  ): Socket;
}

declare module 'react-native-webrtc' {
  export class MediaStreamTrack {
    id: string;
    kind: string;
    enabled: boolean;
    stop(): void;
  }
  export class MediaStream {
    getTracks(): MediaStreamTrack[];
    getAudioTracks(): MediaStreamTrack[];
    toURL(): string;
  }
  export class RTCSessionDescription {
    constructor(init: {type: string; sdp: string});
    type: string;
    sdp: string;
  }
  export class RTCIceCandidate {
    constructor(init: {
      candidate: string;
      sdpMid: string | null;
      sdpMLineIndex: number | null;
    });
    candidate: string;
    sdpMid: string | null;
    sdpMLineIndex: number | null;
  }
  export interface RTCIceCandidateEvent {
    candidate: RTCIceCandidate | null;
  }
  export interface RTCTrackEvent {
    streams: MediaStream[];
    track: MediaStreamTrack;
  }
  export class RTCPeerConnection {
    constructor(configuration?: {
      iceServers?: Array<{
        urls: string | string[];
        username?: string;
        credential?: string;
      }>;
    });
    connectionState: string;
    onicecandidate: ((event: RTCIceCandidateEvent) => void) | null;
    ontrack: ((event: RTCTrackEvent) => void) | null;
    onconnectionstatechange: (() => void) | null;
    addTrack(track: MediaStreamTrack, stream: MediaStream): void;
    createOffer(options?: {
      offerToReceiveAudio?: boolean;
    }): Promise<{type: string; sdp?: string}>;
    createAnswer(): Promise<{type: string; sdp?: string}>;
    setLocalDescription(description: RTCSessionDescription): Promise<void>;
    setRemoteDescription(description: RTCSessionDescription): Promise<void>;
    addIceCandidate(candidate: RTCIceCandidate): Promise<void>;
    close(): void;
  }
  export const mediaDevices: {
    getUserMedia(constraints: {
      audio: boolean | Record<string, boolean>;
      video: boolean;
    }): Promise<MediaStream>;
  };
}

declare module 'react-native-incall-manager' {
  const InCallManager: {
    start(options: {media: string}): void;
    stop(): void;
    setForceSpeakerphoneOn(force: boolean): void;
  };
  export default InCallManager;
}

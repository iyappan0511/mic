import {NativeModules} from 'react-native';

/**
 * Bridge stub for simultaneous front+rear camera streaming.
 *
 * react-native-webrtc getUserMedia can only open ONE camera at a time,
 * so CAMERA_BOTH needs a native module (Camera2 concurrent-camera APIs
 * feeding two WebRTC tracks). That native module is NOT part of this
 * JS codebase yet. Until a real `ConcurrentCameraModule` is registered
 * by the Android app and reports support, CAMERA_BOTH is unsupported
 * and the sender replies with CAMERA_BOTH_UNSUPPORTED_MESSAGE — it
 * never fakes a second feed.
 */
export interface ConcurrentCameraNativeModule {
  /** True only if the hardware + Camera2 HAL support concurrent streams. */
  isConcurrentCameraSupported(): Promise<boolean>;
  /**
   * Starts concurrent front+rear capture and resolves with the ids of
   * the two native video tracks the WebRTC layer should publish.
   * Implementations must reject rather than substitute a single feed.
   */
  startConcurrentCameras?(constraints: {
    width: number;
    height: number;
    frameRate: number;
  }): Promise<{frontTrackId: string; rearTrackId: string}>;
  stopConcurrentCameras?(): Promise<void>;
}

function nativeModule(): ConcurrentCameraNativeModule | undefined {
  return NativeModules.ConcurrentCameraModule as
    | ConcurrentCameraNativeModule
    | undefined;
}

export async function isConcurrentCameraSupported(): Promise<boolean> {
  const mod = nativeModule();
  if (!mod || typeof mod.isConcurrentCameraSupported !== 'function') {
    return false;
  }
  if (typeof mod.startConcurrentCameras !== 'function') {
    // Capability claimed but no way to actually produce both feeds:
    // treat as unsupported rather than faking the second feed.
    return false;
  }
  try {
    return (await mod.isConcurrentCameraSupported()) === true;
  } catch {
    return false;
  }
}

export async function stopConcurrentCameras(): Promise<void> {
  try {
    await nativeModule()?.stopConcurrentCameras?.();
  } catch {
    // already stopped
  }
}

package com.securemic

import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.ReadableMap

/**
 * Legacy bridge name kept for existing JS (mobile/src/services/micService.ts);
 * implementation is [SecureMicBridge]. Do not rename.
 * Events: SecureMicStopRequested, SecureMicResumeRequested,
 * SecureMicNetworkAvailable, SecureMicNetworkLost.
 */
class MicServiceModule(reactContext: ReactApplicationContext) :
    ReactContextBaseJavaModule(reactContext) {

    init { SecureMicBridge.register(reactContext) }

    override fun getName(): String = "MicServiceModule"

    @ReactMethod
    fun startService(title: String, text: String, promise: Promise) =
        SecureMicBridge.startService(reactApplicationContext, title, text, promise)

    @ReactMethod
    fun startStreaming(micOn: Boolean, cameraOn: Boolean, receiverCount: Int, promise: Promise) =
        SecureMicBridge.startStreaming(reactApplicationContext, micOn, cameraOn, receiverCount, promise)

    @ReactMethod
    fun updateStreamingState(micOn: Boolean, cameraOn: Boolean, receiverCount: Int, promise: Promise) =
        SecureMicBridge.updateStreamingState(reactApplicationContext, micOn, cameraOn, receiverCount, promise)

    @ReactMethod
    fun stopService(promise: Promise) =
        SecureMicBridge.stopService(reactApplicationContext, promise)

    @ReactMethod
    fun isServiceRunning(promise: Promise) =
        SecureMicBridge.isServiceRunning(promise)

    @ReactMethod
    fun isBatteryOptimizationIgnored(promise: Promise) =
        SecureMicBridge.isBatteryOptimizationIgnored(reactApplicationContext, promise)

    @ReactMethod
    fun requestIgnoreBatteryOptimizations(promise: Promise) =
        SecureMicBridge.requestIgnoreBatteryOptimizations(reactApplicationContext, promise)

    @ReactMethod
    fun openBatterySettings(promise: Promise) =
        SecureMicBridge.openBatterySettings(reactApplicationContext, promise)

    @ReactMethod
    fun getBatteryStatus(promise: Promise) =
        SecureMicBridge.getBatteryStatus(reactApplicationContext, promise)

    /** Resolves Boolean: true only if a front+back concurrent set exists. */
    @ReactMethod
    fun isConcurrentCameraSupported(promise: Promise) =
        SecureMicBridge.isConcurrentCameraSupported(reactApplicationContext, promise)

    @ReactMethod
    fun getCameraCapabilities(promise: Promise) =
        SecureMicBridge.getCameraCapabilities(reactApplicationContext, promise)

    @ReactMethod
    fun getCameraIdForFacing(facing: String, promise: Promise) =
        SecureMicBridge.getCameraIdForFacing(reactApplicationContext, facing, promise)

    @ReactMethod
    fun switchCameraFacing(currentFacing: String, promise: Promise) =
        SecureMicBridge.switchCameraFacing(reactApplicationContext, currentFacing, promise)

    @ReactMethod
    fun saveRecoveryConfig(config: ReadableMap, promise: Promise) =
        SecureMicBridge.saveRecoveryConfig(reactApplicationContext, config, promise)

    @ReactMethod
    fun clearRecoveryConfig(promise: Promise) =
        SecureMicBridge.clearRecoveryConfig(reactApplicationContext, promise)

    @ReactMethod
    fun getPendingResume(promise: Promise) =
        SecureMicBridge.getPendingResume(reactApplicationContext, promise)

    @ReactMethod
    fun acknowledgeResume(promise: Promise) =
        SecureMicBridge.acknowledgeResume(reactApplicationContext, promise)

    @ReactMethod
    fun startNetworkMonitoring(promise: Promise) =
        SecureMicBridge.startNetworkMonitoring(reactApplicationContext, promise)

    @ReactMethod
    fun stopNetworkMonitoring(promise: Promise) =
        SecureMicBridge.stopNetworkMonitoring(reactApplicationContext, promise)

    @ReactMethod
    fun startCallMonitoring(promise: Promise) =
        SecureMicBridge.startCallMonitoring(reactApplicationContext, promise)

    @ReactMethod
    fun stopCallMonitoring(promise: Promise) =
        SecureMicBridge.stopCallMonitoring(reactApplicationContext, promise)

    @ReactMethod
    fun setSelfAudioActive(active: Boolean, promise: Promise) =
        SecureMicBridge.setSelfAudioActive(active, promise)

    @ReactMethod
    fun getCallState(promise: Promise) =
        SecureMicBridge.getCallState(reactApplicationContext, promise)

    /** "sender" or "receiver" (Gradle product flavor). */
    @ReactMethod
    fun getAppRole(promise: Promise) = SecureMicBridge.getAppRole(promise)

    @ReactMethod
    fun checkForOtaUpdate(promise: Promise) =
        SecureMicBridge.checkForOtaUpdate(reactApplicationContext, promise)

    @ReactMethod
    fun applyOtaReload(promise: Promise) =
        SecureMicBridge.applyOtaReload(reactApplicationContext, promise)

    @ReactMethod
    fun markOtaHealthy(promise: Promise) =
        SecureMicBridge.markOtaHealthy(reactApplicationContext, promise)

    @ReactMethod
    fun addListener(eventName: String) { /* DeviceEventManagerModule emits */ }

    @ReactMethod
    fun removeListeners(count: Int) { /* no-op */ }
}

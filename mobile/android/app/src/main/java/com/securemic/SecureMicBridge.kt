package com.securemic

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.net.Uri
import android.os.BatteryManager
import android.os.Build
import android.os.PowerManager
import android.provider.Settings
import androidx.core.content.ContextCompat
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReadableMap
import com.facebook.react.modules.core.DeviceEventManagerModule
import java.lang.ref.WeakReference

/**
 * Shared implementation behind the RN bridge modules
 * ([MicServiceModule] legacy name kept for existing JS, and
 * [SecureMicModule]). All capture starts are explicit-user-start only
 * and permission-checked here, so JS cannot sneak mic/camera past the
 * runtime permissions or the foreground-service rules.
 */
object SecureMicBridge {

    const val STOP_REQUESTED_EVENT = "SecureMicStopRequested"
    const val RESUME_REQUESTED_EVENT = "SecureMicResumeRequested"
    const val NETWORK_AVAILABLE_EVENT = "SecureMicNetworkAvailable"
    const val NETWORK_LOST_EVENT = "SecureMicNetworkLost"
    const val KEEP_ALIVE_EVENT = "SecureMicKeepAlive"
    const val CALL_STATE_CHANGED_EVENT = "SecureMicCallStateChanged"
    const val CAMERA_AVAILABLE_EVENT = "SecureMicCameraAvailable"

    private var contextRef: WeakReference<ReactApplicationContext>? = null

    fun register(context: ReactApplicationContext) {
        contextRef = WeakReference(context)
    }

    fun hasActiveReactInstance(): Boolean =
        contextRef?.get()?.hasActiveReactInstance() == true

    private fun emit(event: String, params: com.facebook.react.bridge.WritableMap?) {
        val context = contextRef?.get() ?: return
        if (!context.hasActiveReactInstance()) return
        context.getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
            .emit(event, params)
    }

    fun emitStopRequested() = emit(STOP_REQUESTED_EVENT, null)

    fun emitResumeRequested() {
        val params = Arguments.createMap().apply {
            putBoolean("pendingResume", true)
            putBoolean("micCameraAutoStarted", false)
        }
        emit(RESUME_REQUESTED_EVENT, params)
    }

    fun emitNetworkEvent(available: Boolean) {
        emit(
            if (available) NETWORK_AVAILABLE_EVENT else NETWORK_LOST_EVENT,
            Arguments.createMap().apply { putBoolean("online", available) },
        )
    }

    fun emitKeepAlive() = emit(KEEP_ALIVE_EVENT, null)

    fun emitCallStateChanged(inCall: Boolean, mode: String, reason: String) {
        emit(
            CALL_STATE_CHANGED_EVENT,
            Arguments.createMap().apply {
                putBoolean("inCall", inCall)
                putString("mode", mode)
                putString("reason", reason)
            },
        )
    }

    fun emitCameraAvailable(cameraId: String) {
        emit(
            CAMERA_AVAILABLE_EVENT,
            Arguments.createMap().apply { putString("cameraId", cameraId) },
        )
    }

    private fun granted(context: ReactApplicationContext, permission: String) =
        ContextCompat.checkSelfPermission(context, permission) ==
            PackageManager.PERMISSION_GRANTED

    /** Legacy start helper: assert camera FGS too whenever CAMERA is already granted. */
    fun startService(
        context: ReactApplicationContext,
        @Suppress("UNUSED_PARAMETER") title: String,
        @Suppress("UNUSED_PARAMETER") text: String,
        promise: Promise,
    ) = startStreaming(
        context,
        micOn = true,
        cameraOn = granted(context, Manifest.permission.CAMERA),
        receiverCount = 1,
        promise,
    )

    fun startStreaming(
        context: ReactApplicationContext,
        micOn: Boolean,
        cameraOn: Boolean,
        receiverCount: Int,
        promise: Promise,
    ) {
        if (micOn && !granted(context, Manifest.permission.RECORD_AUDIO)) {
            promise.reject(
                "MIC_PERMISSION_DENIED",
                "RECORD_AUDIO must be granted before starting the microphone service.")
            return
        }
        if (cameraOn && !granted(context, Manifest.permission.CAMERA)) {
            promise.reject(
                "CAMERA_PERMISSION_DENIED",
                "CAMERA must be granted before starting the camera service.")
            return
        }
        try {
            SecureMicForegroundService.start(context, micOn, cameraOn, receiverCount)
            promise.resolve(true)
        } catch (error: Exception) {
            // e.g. ForegroundServiceStartNotAllowedException (Android 12+)
            // if the app is not foreground — JS must treat as "do not capture".
            promise.reject("STREAMING_SERVICE_START_FAILED", error.message, error)
        }
    }

    fun updateStreamingState(
        context: ReactApplicationContext,
        micOn: Boolean,
        cameraOn: Boolean,
        receiverCount: Int,
        promise: Promise,
    ) {
        if (cameraOn && !granted(context, Manifest.permission.CAMERA)) {
            promise.reject("CAMERA_PERMISSION_DENIED",
                "CAMERA must be granted before enabling the camera.")
            return
        }
        if (micOn && !granted(context, Manifest.permission.RECORD_AUDIO)) {
            promise.reject("MIC_PERMISSION_DENIED",
                "RECORD_AUDIO must be granted before enabling the microphone.")
            return
        }
        try {
            SecureMicForegroundService.update(context, micOn, cameraOn, receiverCount)
            promise.resolve(true)
        } catch (_: Exception) {
            promise.resolve(false)
        }
    }

    fun stopService(context: ReactApplicationContext, promise: Promise) {
        SecureMicForegroundService.stop(context)
        promise.resolve(true)
    }

    fun isServiceRunning(promise: Promise) {
        promise.resolve(SecureMicForegroundService.isServiceRunning)
    }

    fun isBatteryOptimizationIgnored(context: ReactApplicationContext, promise: Promise) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) {
            promise.resolve(true)
            return
        }
        try {
            val pm = context.getSystemService(Context.POWER_SERVICE) as PowerManager
            promise.resolve(pm.isIgnoringBatteryOptimizations(context.packageName))
        } catch (_: Exception) {
            promise.resolve(true)
        }
    }

    @SuppressLint("BatteryLife")
    fun requestIgnoreBatteryOptimizations(context: ReactApplicationContext, promise: Promise) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) {
            promise.resolve(true)
            return
        }
        try {
            val pm = context.getSystemService(Context.POWER_SERVICE) as PowerManager
            if (pm.isIgnoringBatteryOptimizations(context.packageName)) {
                promise.resolve(true)
                return
            }
            val intent = Intent(
                Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
                Uri.parse("package:${context.packageName}"),
            )
            val activity = context.currentActivity
            if (activity != null) {
                activity.startActivity(intent)
            } else {
                intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                context.startActivity(intent)
            }
            promise.resolve(true)
        } catch (_: Exception) {
            openBatterySettings(context, promise)
        }
    }

    fun openBatterySettings(context: ReactApplicationContext, promise: Promise) {
        try {
            val intent = Intent(
                Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                Uri.parse("package:${context.packageName}"),
            )
            val activity = context.currentActivity
            if (activity != null) {
                activity.startActivity(intent)
            } else {
                intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                context.startActivity(intent)
            }
            promise.resolve(true)
        } catch (_: Exception) {
            promise.resolve(false)
        }
    }

    fun getBatteryStatus(context: ReactApplicationContext, promise: Promise) {
        try {
            val intent = context.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
            val level = intent?.getIntExtra(BatteryManager.EXTRA_LEVEL, -1) ?: -1
            val scale = intent?.getIntExtra(BatteryManager.EXTRA_SCALE, 100) ?: 100
            val status = intent?.getIntExtra(BatteryManager.EXTRA_STATUS, -1) ?: -1
            var pct = if (level >= 0 && scale > 0) ((level * 100f) / scale).toInt().coerceIn(0, 100) else -1
            if (pct < 0 && Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
                val bm = context.getSystemService(Context.BATTERY_SERVICE) as BatteryManager
                val cap = bm.getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY)
                if (cap in 0..100) pct = cap
            }
            val charging = status == BatteryManager.BATTERY_STATUS_CHARGING ||
                status == BatteryManager.BATTERY_STATUS_FULL
            val map = Arguments.createMap().apply {
                if (pct >= 0) putInt("level", pct) else putNull("level")
                putBoolean("charging", charging)
            }
            promise.resolve(map)
        } catch (_: Exception) {
            promise.resolve(Arguments.createMap().apply {
                putNull("level")
                putBoolean("charging", false)
            })
        }
    }

    fun isConcurrentCameraSupported(context: ReactApplicationContext, promise: Promise) {
        promise.resolve(CameraCapability.isConcurrentCameraSupported(context))
    }

    fun getCameraCapabilities(context: ReactApplicationContext, promise: Promise) {
        val caps = CameraCapability.capabilities(context)
        val map = Arguments.createMap().apply {
            putBoolean("concurrentCameraSupported", caps.supported)
            putString("frontCameraId", caps.frontCameraId)
            putString("backCameraId", caps.backCameraId)
            val sets = Arguments.createArray()
            caps.concurrentSets.forEach { set ->
                val arr = Arguments.createArray()
                set.forEach { arr.pushString(it) }
                sets.pushArray(arr)
            }
            putArray("concurrentCameraIdSets", sets)
        }
        promise.resolve(map)
    }

    fun getCameraIdForFacing(
        context: ReactApplicationContext, facing: String, promise: Promise,
    ) {
        promise.resolve(CameraCapability.cameraIdForFacing(context, facing))
    }

    fun switchCameraFacing(
        context: ReactApplicationContext, currentFacing: String, promise: Promise,
    ) {
        val (nextFacing, cameraId) =
            CameraCapability.switchTarget(context, currentFacing)
        promise.resolve(Arguments.createMap().apply {
            putString("facing", nextFacing)
            putString("cameraId", cameraId)
            putBoolean("available", cameraId != null)
        })
    }

    fun saveRecoveryConfig(
        context: ReactApplicationContext, config: ReadableMap, promise: Promise,
    ) {
        try {
            StreamingRecoveryManager.saveConfig(
                context,
                StreamingRecoveryManager.RecoveryConfig(
                    pairedDeviceId = config.getString("pairedDeviceId") ?: "",
                    signalingUrl = config.getString("signalingUrl") ?: "",
                    role = config.getString("role") ?: BuildConfig.APP_ROLE,
                    wasStreaming = config.hasKey("wasStreaming") &&
                        config.getBoolean("wasStreaming"),
                    micOn = !config.hasKey("micOn") || config.getBoolean("micOn"),
                    cameraOn = config.hasKey("cameraOn") &&
                        config.getBoolean("cameraOn"),
                ))
            promise.resolve(true)
        } catch (error: Exception) {
            promise.reject("RECOVERY_CONFIG_SAVE_FAILED", error.message, error)
        }
    }

    fun clearRecoveryConfig(context: ReactApplicationContext, promise: Promise) {
        StreamingRecoveryManager.clearConfig(context)
        promise.resolve(true)
    }

    fun getPendingResume(context: ReactApplicationContext, promise: Promise) {
        val config = StreamingRecoveryManager.loadConfig(context)
        promise.resolve(Arguments.createMap().apply {
            putBoolean("pendingResume",
                StreamingRecoveryManager.isPendingResume(context))
            putBoolean("deviceLocked",
                StreamingRecoveryManager.isDeviceLocked(context))
            putBoolean("paired", !config?.pairedDeviceId.isNullOrEmpty())
            putString("pairedDeviceId", config?.pairedDeviceId)
            putString("signalingUrl", config?.signalingUrl)
            putBoolean("wasStreaming", config?.wasStreaming ?: false)
            putBoolean("micOn", config?.micOn ?: true)
            putBoolean("cameraOn", config?.cameraOn ?: false)
            // Always false by design; JS must require a Resume tap.
            putBoolean("micCameraAutoStarted", false)
        })
    }

    fun acknowledgeResume(context: ReactApplicationContext, promise: Promise) {
        StreamingRecoveryManager.acknowledgeResume(context)
        promise.resolve(true)
    }

    fun startNetworkMonitoring(context: ReactApplicationContext, promise: Promise) {
        NetworkReconnectMonitor.start(context)
        promise.resolve(NetworkReconnectMonitor.isOnline)
    }

    fun stopNetworkMonitoring(context: ReactApplicationContext, promise: Promise) {
        NetworkReconnectMonitor.stop(context)
        promise.resolve(true)
    }

    fun startCallMonitoring(context: ReactApplicationContext, promise: Promise) {
        CallStateMonitor.start(context)
        promise.resolve(CallStateMonitor.currentStateMap())
    }

    fun stopCallMonitoring(context: ReactApplicationContext, promise: Promise) {
        CallStateMonitor.stop(context)
        promise.resolve(true)
    }

    fun setSelfAudioActive(active: Boolean, promise: Promise) {
        CallStateMonitor.setSelfAudioActive(active)
        promise.resolve(true)
    }

    fun getCallState(context: ReactApplicationContext, promise: Promise) {
        CallStateMonitor.start(context)
        promise.resolve(CallStateMonitor.currentStateMap())
    }

    fun getAppRole(promise: Promise) {
        promise.resolve(BuildConfig.APP_ROLE)
    }

    fun checkForOtaUpdate(context: ReactApplicationContext, promise: Promise) {
        OtaUpdater.checkAndDownloadAsync(context) { result ->
            promise.resolve(result)
        }
    }

    fun applyOtaReload(context: ReactApplicationContext, promise: Promise) {
        OtaUpdater.reloadReactHost(context)
        promise.resolve(true)
    }

    fun markOtaHealthy(context: ReactApplicationContext, promise: Promise) {
        OtaUpdater.markHealthy(context)
        promise.resolve(true)
    }
}

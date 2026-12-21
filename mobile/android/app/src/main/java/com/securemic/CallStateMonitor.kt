package com.securemic

import android.content.Context
import android.hardware.camera2.CameraManager
import android.media.AudioManager
import android.media.AudioRecordingConfiguration
import android.media.MediaRecorder
import android.os.Build
import android.os.Handler
import android.os.Looper
import androidx.annotation.RequiresApi
import androidx.core.content.ContextCompat
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.WritableMap
import java.util.Collections

/**
 * Monitors Android phone calls (MODE_RINGTONE, MODE_IN_CALL) and active
 * VoIP communications (MODE_IN_COMMUNICATION + AudioRecordingCallback) without
 * requesting READ_PHONE_STATE or holding AudioFocus, plus Camera2 hardware
 * release availability (AvailabilityCallback).
 *
 * Emits:
 *  - SecureMicCallStateChanged({ inCall, mode, reason })
 *  - SecureMicCameraAvailable({ cameraId })
 */
object CallStateMonitor {

    private const val POLL_INTERVAL_MS = 1500L
    private const val SELF_STOP_SETTLE_MS = 1500L
    private const val RESUME_SETTLE_MS = 900L
    private const val VOIP_MIN_PAUSE_MS = 4000L
    private const val VOIP_EMPTY_CLEAR_MS = 2500L
    private const val CAMERA_AVAIL_DEBOUNCE_MS = 350L

    private val handler = Handler(Looper.getMainLooper())
    private var appContext: Context? = null
    private var monitoring = false

    @Volatile var inCall: Boolean = false
        private set
    @Volatile var currentModeName: String = "normal"
        private set
    @Volatile var pauseReason: String = "idle"
        private set

    @Volatile private var selfAudioActive: Boolean = false
    private var selfAudioChangedAtMs: Long = 0L
    private var pausedAtMs: Long = 0L
    private var externalClearSinceMs: Long = 0L

    private var recordingCallback: AudioManager.AudioRecordingCallback? = null
    private var modeChangedListener: Any? = null
    private var cameraCallback: CameraManager.AvailabilityCallback? = null
    private val unavailableCameras: MutableSet<String> =
        Collections.synchronizedSet(mutableSetOf())

    private var pendingResumeRunnable: Runnable? = null
    private var cameraDebounceRunnable: Runnable? = null
    private val pollRunnable = object : Runnable {
        override fun run() {
            if (!monitoring) return
            evaluate(null)
            if (inCall || selfAudioActive || Build.VERSION.SDK_INT < Build.VERSION_CODES.S) {
                handler.postDelayed(this, POLL_INTERVAL_MS)
            }
        }
    }

    fun start(context: Context) {
        val ctx = context.applicationContext
        appContext = ctx
        if (monitoring) {
            evaluate(null)
            return
        }
        monitoring = true
        val am = ctx.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
        if (am != null) {
            val recCb = object : AudioManager.AudioRecordingCallback() {
                override fun onRecordingConfigChanged(configs: MutableList<AudioRecordingConfiguration>) {
                    handler.post { evaluate(configs) }
                }
            }
            recordingCallback = recCb
            try {
                am.registerAudioRecordingCallback(recCb, handler)
            } catch (_: Exception) {
                recordingCallback = null
            }

            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                registerModeListenerApi31(ctx, am)
            }
        }

        val cm = ctx.getSystemService(Context.CAMERA_SERVICE) as? CameraManager
        if (cm != null) {
            val camCb = object : CameraManager.AvailabilityCallback() {
                override fun onCameraUnavailable(cameraId: String) {
                    unavailableCameras.add(cameraId)
                }

                override fun onCameraAvailable(cameraId: String) {
                    if (unavailableCameras.remove(cameraId) && monitoring && !inCall) {
                        scheduleCameraAvailable(cameraId)
                    }
                }
            }
            cameraCallback = camCb
            try {
                cm.registerAvailabilityCallback(camCb, handler)
            } catch (_: Exception) {
                cameraCallback = null
            }
        }

        evaluate(null)
        handler.removeCallbacks(pollRunnable)
        handler.postDelayed(pollRunnable, POLL_INTERVAL_MS)
    }

    fun stop(context: Context) {
        monitoring = false
        cancelPendingResume()
        cameraDebounceRunnable?.let { handler.removeCallbacks(it) }
        cameraDebounceRunnable = null
        handler.removeCallbacks(pollRunnable)
        unavailableCameras.clear()

        val ctx = context.applicationContext
        val am = ctx.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
        if (am != null) {
            recordingCallback?.let {
                try { am.unregisterAudioRecordingCallback(it) } catch (_: Exception) {}
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                unregisterModeListenerApi31(am)
            }
        }
        recordingCallback = null
        modeChangedListener = null

        val cm = ctx.getSystemService(Context.CAMERA_SERVICE) as? CameraManager
        if (cm != null) {
            cameraCallback?.let {
                try { cm.unregisterAvailabilityCallback(it) } catch (_: Exception) {}
            }
        }
        cameraCallback = null
        inCall = false
        pauseReason = "idle"
        selfAudioActive = false
    }

    fun setSelfAudioActive(active: Boolean) {
        selfAudioActive = active
        selfAudioChangedAtMs = System.currentTimeMillis()
        if (monitoring) {
            handler.post {
                evaluate(null)
                handler.removeCallbacks(pollRunnable)
                handler.postDelayed(pollRunnable, POLL_INTERVAL_MS)
            }
        }
    }

    fun currentStateMap(): WritableMap {
        val ctx = appContext
        if (ctx != null && !monitoring) {
            val am = ctx.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
            if (am != null) {
                val m = am.mode
                val callActive = isTelephonyCallMode(m) ||
                    (!selfAudioActive && m == AudioManager.MODE_IN_COMMUNICATION)
                return Arguments.createMap().apply {
                    putBoolean("inCall", callActive)
                    putString("mode", modeLabel(m))
                    putString("reason", if (isTelephonyCallMode(m)) "telephony" else if (callActive) "voip" else "idle")
                }
            }
        }
        return Arguments.createMap().apply {
            putBoolean("inCall", inCall)
            putString("mode", currentModeName)
            putString("reason", pauseReason)
        }
    }

    @RequiresApi(Build.VERSION_CODES.S)
    private fun registerModeListenerApi31(ctx: Context, am: AudioManager) {
        val listener = AudioManager.OnModeChangedListener {
            handler.post { evaluate(null) }
        }
        modeChangedListener = listener
        try {
            am.addOnModeChangedListener(ContextCompat.getMainExecutor(ctx), listener)
        } catch (_: Exception) {
            modeChangedListener = null
        }
    }

    @RequiresApi(Build.VERSION_CODES.S)
    private fun unregisterModeListenerApi31(am: AudioManager) {
        val listener = modeChangedListener as? AudioManager.OnModeChangedListener ?: return
        try {
            am.removeOnModeChangedListener(listener)
        } catch (_: Exception) {}
    }

    private fun scheduleCameraAvailable(cameraId: String) {
        cameraDebounceRunnable?.let { handler.removeCallbacks(it) }
        val r = Runnable {
            cameraDebounceRunnable = null
            if (monitoring && !inCall) {
                SecureMicBridge.emitCameraAvailable(cameraId)
            }
        }
        cameraDebounceRunnable = r
        handler.postDelayed(r, CAMERA_AVAIL_DEBOUNCE_MS)
    }

    private fun evaluate(providedConfigs: List<AudioRecordingConfiguration>?) {
        val ctx = appContext ?: return
        val am = ctx.getSystemService(Context.AUDIO_SERVICE) as? AudioManager ?: return
        val mode = try { am.mode } catch (_: Exception) { AudioManager.MODE_NORMAL }
        currentModeName = modeLabel(mode)

        val configs = providedConfigs ?: try {
            am.activeRecordingConfigurations
        } catch (_: Exception) {
            emptyList()
        }

        val now = System.currentTimeMillis()
        val telephony = isTelephonyCallMode(mode)
        val silencedSelf = Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q &&
            configs.any { it.isClientSilenced }
        val commRecorderPresent = configs.any { isCallAudioSource(it.clientAudioSource) }
        val settledAfterStop = (now - selfAudioChangedAtMs) >= SELF_STOP_SETTLE_MS

        if (telephony) {
            cancelPendingResume()
            externalClearSinceMs = 0L
            setInCallState(true, currentModeName, "telephony")
            return
        }

        if (!inCall) {
            val voipConflict =
                (selfAudioActive && (silencedSelf || configs.size > 1)) ||
                (!selfAudioActive && settledAfterStop &&
                    (mode == AudioManager.MODE_IN_COMMUNICATION || commRecorderPresent))
            if (voipConflict) {
                cancelPendingResume()
                pausedAtMs = now
                externalClearSinceMs = 0L
                setInCallState(true, currentModeName, "voip")
            }
            return
        }

        // Currently paused: decide whether the external call has cleanly ended.
        val callStillActive = if (pauseReason == "telephony") {
            telephony || (mode == AudioManager.MODE_IN_COMMUNICATION && commRecorderPresent)
        } else {
            val quietByConfigs = configs.isEmpty()
            if (mode == AudioManager.MODE_IN_COMMUNICATION && quietByConfigs) {
                if (externalClearSinceMs == 0L) externalClearSinceMs = now
                val stuckModeCleared = (now - pausedAtMs) >= VOIP_MIN_PAUSE_MS &&
                    (now - externalClearSinceMs) >= VOIP_EMPTY_CLEAR_MS
                !stuckModeCleared
            } else {
                externalClearSinceMs = 0L
                mode == AudioManager.MODE_IN_COMMUNICATION || !quietByConfigs
            }
        }

        if (callStillActive) {
            cancelPendingResume()
        } else {
            scheduleResume()
        }
    }

    private fun scheduleResume() {
        if (pendingResumeRunnable != null) return
        val r = Runnable {
            pendingResumeRunnable = null
            val ctx = appContext ?: return@Runnable
            val am = ctx.getSystemService(Context.AUDIO_SERVICE) as? AudioManager ?: return@Runnable
            val mode = try { am.mode } catch (_: Exception) { AudioManager.MODE_NORMAL }
            val configs = try { am.activeRecordingConfigurations } catch (_: Exception) { emptyList() }
            if (isTelephonyCallMode(mode) || configs.isNotEmpty()) {
                evaluate(configs)
                return@Runnable
            }
            externalClearSinceMs = 0L
            setInCallState(false, modeLabel(mode), "idle")
        }
        pendingResumeRunnable = r
        handler.postDelayed(r, RESUME_SETTLE_MS)
    }

    private fun cancelPendingResume() {
        pendingResumeRunnable?.let { handler.removeCallbacks(it) }
        pendingResumeRunnable = null
    }

    private fun setInCallState(nextInCall: Boolean, modeName: String, reason: String) {
        val changed = (inCall != nextInCall) || (nextInCall && pauseReason != reason)
        inCall = nextInCall
        currentModeName = modeName
        pauseReason = if (nextInCall) reason else "idle"
        if (changed && monitoring) {
            SecureMicBridge.emitCallStateChanged(inCall, modeName, pauseReason)
        }
        if (nextInCall) {
            handler.removeCallbacks(pollRunnable)
            handler.postDelayed(pollRunnable, POLL_INTERVAL_MS)
        }
    }

    private fun isTelephonyCallMode(mode: Int): Boolean =
        mode == AudioManager.MODE_IN_CALL || mode == AudioManager.MODE_RINGTONE

    private fun isCallAudioSource(source: Int): Boolean =
        source == MediaRecorder.AudioSource.VOICE_COMMUNICATION ||
            source == MediaRecorder.AudioSource.VOICE_CALL ||
            source == MediaRecorder.AudioSource.VOICE_UPLINK ||
            source == MediaRecorder.AudioSource.VOICE_DOWNLINK

    private fun modeLabel(mode: Int): String = when (mode) {
        AudioManager.MODE_RINGTONE -> "ringtone"
        AudioManager.MODE_IN_CALL -> "in_call"
        AudioManager.MODE_IN_COMMUNICATION -> "in_communication"
        else -> "normal"
    }
}

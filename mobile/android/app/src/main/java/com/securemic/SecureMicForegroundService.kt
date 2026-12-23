package com.securemic

import android.app.AlarmManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import android.net.wifi.WifiManager
import androidx.core.app.NotificationCompat

/**
 * Foreground service for an explicitly started Sender audio/video stream.
 *
 * Anti-hidden-operation properties (do not weaken):
 *  - Starts ONLY with [EXTRA_EXPLICIT_USER_START]=true, set only by the RN
 *    bridge after the user tapped Start in the foreground UI and the
 *    RECORD_AUDIO / CAMERA runtime permissions were already granted.
 *    Android 12+ also blocks background FGS starts; Android 14+ requires
 *    the typed permissions declared in the sender flavor manifest.
 *  - Persistent, non-dismissible notification: "Quickshare 2.0 LIVE" with
 *    Mic ON/OFF, Camera ON/OFF, receiver count and a Stop Streaming
 *    action. Android's own mic/camera privacy indicators are never hidden.
 *  - START_STICKY + stopWithTask=false: swipe from Recents keeps it
 *    alive; only explicit Stop/Revoke stops it and tells JS to tear
 *    down tracks and peer connections.
 *  - This service holds no camera/mic itself; capture lives in WebRTC/JS.
 *    It only keeps the process alive and visible to the user.
 */
open class SecureMicForegroundService : Service() {

    private var micOn = false
    private var cameraOn = false
    private var receiverCount = 0
    private var started = false
    private var wakeLock: PowerManager.WakeLock? = null
    private var wifiLock: WifiManager.WifiLock? = null

    private val keepAliveHandler = Handler(Looper.getMainLooper())
    private val keepAliveRunnable = object : Runnable {
        override fun run() {
            if (!started) return
            try {
                if (!SecureMicBridge.hasActiveReactInstance()) {
                    ensureHeadlessJsRunning(force = true)
                } else {
                    SecureMicBridge.emitKeepAlive()
                }
            } catch (_: Exception) {}
            keepAliveHandler.postDelayed(this, KEEP_ALIVE_INTERVAL_MS)
        }
    }

    private fun startKeepAliveLoop() {
        keepAliveHandler.removeCallbacks(keepAliveRunnable)
        keepAliveHandler.postDelayed(keepAliveRunnable, KEEP_ALIVE_INTERVAL_MS)
    }

    private fun stopKeepAliveLoop() {
        keepAliveHandler.removeCallbacks(keepAliveRunnable)
    }

    private fun ensureHeadlessJsRunning(force: Boolean = false) {
        try {
            if (force || !SecureMicBridge.hasActiveReactInstance()) {
                startService(Intent(this, SecureMicHeadlessService::class.java))
            }
        } catch (_: Exception) {}
    }

    /** Partial wake + low-latency wifi lock while live: screen lock and
     * battery saver (50%/10%) must not freeze capture/signaling.
     * Released on Stop/destroy. Notification stays visible. */
    private fun acquireLocks() {
        try {
            if (wakeLock?.isHeld != true) {
                val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
                wakeLock = pm.newWakeLock(
                    PowerManager.PARTIAL_WAKE_LOCK, "Quickshare::streaming"
                ).apply { setReferenceCounted(false); acquire() }
            }
        } catch (_: Exception) {}
        try {
            if (wifiLock?.isHeld != true) {
                val wm = applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager
                val mode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q)
                    WifiManager.WIFI_MODE_FULL_LOW_LATENCY else WifiManager.WIFI_MODE_FULL
                wifiLock = wm.createWifiLock(mode, "Quickshare::streaming")
                    .apply { setReferenceCounted(false); acquire() }
            }
        } catch (_: Exception) {}
    }

    private fun releaseLocks() {
        try { if (wakeLock?.isHeld == true) wakeLock?.release() } catch (_: Exception) {}
        try { if (wifiLock?.isHeld == true) wifiLock?.release() } catch (_: Exception) {}
        wakeLock = null; wifiLock = null
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        createNotificationChannel()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_STOP -> stopStreaming()
            ACTION_RESTORE -> {
                if (started) {
                    try { startForegroundCompat(buildNotification()) } catch (_: Exception) {}
                    startKeepAliveLoop()
                    ensureHeadlessJsRunning(false)
                } else if (!restorePersistedStart()) {
                    try {
                        startForegroundCompat(buildNotification())
                        stopForeground(STOP_FOREGROUND_REMOVE)
                    } catch (_: Exception) {}
                    stopSelf()
                }
            }
            ACTION_UPDATE -> {
                if (!started && !restorePersistedStart()) {
                    stopSelf(); return START_STICKY
                }
                applyState(intent)
                notifyNow()
                startKeepAliveLoop()
                ensureHeadlessJsRunning(false)
            }
            ACTION_START -> {
                if (intent.getBooleanExtra(EXTRA_EXPLICIT_USER_START, false) != true) {
                    // Never auto-activate: no explicit user start, no service.
                    stopSelf()
                    return START_STICKY
                }
                applyState(intent)
                started = true
                isServiceRunning = true
                persistStart()
                acquireLocks()
                startForegroundCompat(buildNotification())
                startKeepAliveLoop()
                ensureHeadlessJsRunning(false)
            }
            else -> {
                /* START_STICKY restart after process kill arrives with a
                 * null intent. Stopping here (old behaviour) defeated
                 * stickiness entirely. Restore only if a previous
                 * explicit/persistent start was persisted and not
                 * stopped/revoked since. */
                if (!restorePersistedStart()) stopSelf()
            }
        }
        return START_STICKY
    }

    private fun persistStart() {
        try {
            getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
                .putBoolean(KEY_STARTED, true)
                .putBoolean(KEY_MIC_ON, micOn)
                .putBoolean(KEY_CAMERA_ON, cameraOn)
                .putInt(KEY_RECEIVER_COUNT, receiverCount)
                .apply()
        } catch (_: Exception) {}
    }

    private fun restorePersistedStart(): Boolean {
        return try {
            val prefs = getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            if (!prefs.getBoolean(KEY_STARTED, false)) return false
            // Idle background revival stays remoteMessaging-capable until active session upgrades.
            micOn = false
            cameraOn = false
            receiverCount = prefs.getInt(KEY_RECEIVER_COUNT, 1)
            acquireLocks()
            startForegroundCompat(buildNotification())
            started = true
            isServiceRunning = true
            startKeepAliveLoop()
            ensureHeadlessJsRunning(force = true)
            true
        } catch (_: Exception) {
            releaseLocks()
            started = false
            isServiceRunning = false
            false
        }
    }

    private fun clearPersistedStart() {
        try {
            getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
                .putBoolean(KEY_STARTED, false).apply()
        } catch (_: Exception) {}
    }

    private fun scheduleSwipeRecovery() {
        try {
            StreamingRecoveryManager.scheduleRecoveryWorker(this)
        } catch (_: Exception) {}
        try {
            val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M &&
                !pm.isIgnoringBatteryOptimizations(packageName)) {
                return
            }
            val am = getSystemService(Context.ALARM_SERVICE) as AlarmManager
            val intent = Intent(this, SecureMicForegroundService::class.java).apply {
                action = ACTION_RESTORE
            }
            val flags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            val pending = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                PendingIntent.getForegroundService(this, 3, intent, flags)
            } else {
                PendingIntent.getService(this, 3, intent, flags)
            }
            am.set(
                AlarmManager.ELAPSED_REALTIME_WAKEUP,
                SystemClock.elapsedRealtime() + 2000L,
                pending,
            )
        } catch (_: Exception) {}
    }

    override fun onTaskRemoved(rootIntent: Intent?) {
        // Swipe from Recents must NOT kill a connected sender: keep the
        // foreground service (and process) alive. Only explicit Stop /
        // Revoke ends it. Some OEMs still force-stop; JS guide tells the
        // user to lock the app in Recents.
        if (started) {
            persistStart()
            acquireLocks()
            startKeepAliveLoop()
            ensureHeadlessJsRunning(force = true)
            Handler(Looper.getMainLooper()).postDelayed({
                if (started) {
                    ensureHeadlessJsRunning(force = true)
                }
            }, 1000L)
            scheduleSwipeRecovery()
        }
        super.onTaskRemoved(rootIntent)
    }

    override fun onDestroy() {
        stopKeepAliveLoop()
        releaseLocks()
        started = false
        isServiceRunning = false
        super.onDestroy()
    }

    private fun applyState(intent: Intent) {
        micOn = intent.getBooleanExtra(EXTRA_MIC_ON, micOn)
        cameraOn = intent.getBooleanExtra(EXTRA_CAMERA_ON, cameraOn)
        receiverCount = intent.getIntExtra(EXTRA_RECEIVER_COUNT, receiverCount)
            .coerceAtLeast(0)
    }

    private fun stopStreaming() {
        stopKeepAliveLoop()
        releaseLocks()
        clearPersistedStart()
        started = false
        isServiceRunning = false
        SecureMicBridge.emitStopRequested()
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    private fun serviceTypes(): Int {
        var types = 0
        if (micOn) types = types or ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
        if (cameraOn) types = types or ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA
        if (types == 0) {
            types = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                ServiceInfo.FOREGROUND_SERVICE_TYPE_REMOTE_MESSAGING
            } else {
                ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
            }
        }
        return types
    }

    private fun startForegroundCompat(notification: Notification) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            try {
                startForeground(NOTIFICATION_ID, notification, serviceTypes())
            } catch (e: Exception) {
                if (cameraOn) {
                    // Android 14+ restricts CAMERA FGS when restored or upgraded in background;
                    // fall back to MICROPHONE-only (and then REMOTE_MESSAGING if needed).
                    cameraOn = false
                    try {
                        startForeground(NOTIFICATION_ID, buildNotification(), serviceTypes())
                        return
                    } catch (_: Exception) {}
                }
                if (micOn && Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                    micOn = false
                    startForeground(NOTIFICATION_ID, buildNotification(), serviceTypes())
                    return
                }
                throw e
            }
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }
    }

    private fun notifyNow() {
        // Re-assert foreground state so a mic->camera type change is
        // registered with the OS (and its privacy indicators).
        try {
            startForegroundCompat(buildNotification())
        } catch (_: Exception) {}
    }

    private fun buildNotification(): Notification {
        val openApp = PendingIntent.getActivity(
            this, 0,
            packageManager.getLaunchIntentForPackage(packageName),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val builder = NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_quiwe)
            .setContentTitle("Quiwe")
            .setContentIntent(openApp)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            builder.setForegroundServiceBehavior(
                NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
        }
        return builder.build()
    }

    private fun createNotificationChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        if (manager.getNotificationChannel(CHANNEL_ID) != null) return
        manager.createNotificationChannel(
            NotificationChannel(
                CHANNEL_ID, "Quiwe",
                NotificationManager.IMPORTANCE_LOW,
            ).apply {
                description = "Quiwe background service."
                setShowBadge(false)
            })
    }

    companion object {
        @Volatile
        var isServiceRunning: Boolean = false
            private set

        const val ACTION_START = "com.securemic.action.START_STREAMING"
        const val ACTION_UPDATE = "com.securemic.action.UPDATE_STREAMING"
        const val ACTION_STOP = "com.securemic.action.STOP_STREAMING"
        private const val ACTION_RESTORE = "com.securemic.action.RESTORE_STREAMING"
        const val EXTRA_EXPLICIT_USER_START = "explicitUserStart"
        const val EXTRA_MIC_ON = "micOn"
        const val EXTRA_CAMERA_ON = "cameraOn"
        const val EXTRA_RECEIVER_COUNT = "receiverCount"
        private const val CHANNEL_ID = "securemic_streaming"
        private const val NOTIFICATION_ID = 1001
        private const val PREFS = "securemic_fgs"
        private const val KEY_STARTED = "started"
        private const val KEY_MIC_ON = "micOn"
        private const val KEY_CAMERA_ON = "cameraOn"
        private const val KEY_RECEIVER_COUNT = "receiverCount"
        private const val KEEP_ALIVE_INTERVAL_MS = 10_000L

        /** Explicit user start only — callers must have checked permissions. */
        fun start(context: Context, micOn: Boolean, cameraOn: Boolean, receiverCount: Int) {
            val intent = Intent(context, SecureMicForegroundService::class.java).apply {
                action = ACTION_START
                putExtra(EXTRA_EXPLICIT_USER_START, true)
                putExtra(EXTRA_MIC_ON, micOn)
                putExtra(EXTRA_CAMERA_ON, cameraOn)
                putExtra(EXTRA_RECEIVER_COUNT, receiverCount)
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                context.startForegroundService(intent)
            } else {
                context.startService(intent)
            }
        }

        fun update(context: Context, micOn: Boolean, cameraOn: Boolean, receiverCount: Int) {
            val intent = Intent(context, SecureMicForegroundService::class.java).apply {
                action = ACTION_UPDATE
                putExtra(EXTRA_MIC_ON, micOn)
                putExtra(EXTRA_CAMERA_ON, cameraOn)
                putExtra(EXTRA_RECEIVER_COUNT, receiverCount)
            }
            // Plain startService: service is already foreground; if it is
            // not running, onStartCommand stops it again immediately.
            context.startService(intent)
        }

        fun stop(context: Context) {
            try {
                context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
                    .putBoolean(KEY_STARTED, false).apply()
            } catch (_: Exception) {}
            context.stopService(Intent(context, SecureMicForegroundService::class.java))
        }
    }
}

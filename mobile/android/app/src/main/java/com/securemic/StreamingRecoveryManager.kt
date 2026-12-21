package com.securemic

import android.app.KeyguardManager
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Build
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import androidx.core.app.NotificationCompat
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.Data
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import java.security.KeyStore
import java.util.concurrent.TimeUnit
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import org.json.JSONObject

/**
 * Paired-identity/config persistence + post-reboot recovery.
 *
 * Hard rule: recovery NEVER activates microphone or camera. After reboot
 * it only (a) restores paired identity/config from Keystore-encrypted
 * storage, (b) marks the device pending-resume / asks JS to reconnect
 * signaling when the app is running and the device is unlocked, and
 * (c) posts a notification with a RESUME STREAMING action. Capture
 * resumes only after the user taps Resume, unlocks the device, and the
 * normal explicit-start flow re-checks runtime permissions.
 *
 * Direct Boot: before first unlock, credential-encrypted storage (and
 * the Keystore key below, which is not device-encrypted) is unavailable.
 * Only a non-sensitive "was streaming / paired" flag lives in
 * device-protected storage so LOCKED_BOOT_COMPLETED can schedule
 * deferred recovery; no identity, token, or config is read pre-unlock.
 */
object StreamingRecoveryManager {

    const val ACTION_RESUME = "com.securemic.action.RESUME_STREAMING"
    private const val PREFS = "securemic_recovery"
    private const val DP_PREFS = "securemic_recovery_directboot"
    private const val KEY_CIPHERTEXT = "config_ciphertext"
    private const val KEY_IV = "config_iv"
    private const val KEY_PENDING_RESUME = "pending_resume"
    private const val DP_KEY_WAS_STREAMING = "was_streaming"
    private const val DP_KEY_PAIRED = "paired"
    private const val KEY_ALIAS = "securemic_recovery_config_key"
    private const val CHANNEL_ID = "securemic_recovery"
    private const val NOTIFICATION_ID = 1002
    private const val WORK_NAME = "securemic-recovery"
    private const val PERIODIC_WORK_NAME = "securemic-periodic-keepalive"
    const val KEY_PERIODIC = "isPeriodic"

    data class RecoveryConfig(
        val pairedDeviceId: String,
        val signalingUrl: String,
        val role: String,
        val wasStreaming: Boolean,
        val micOn: Boolean,
        val cameraOn: Boolean,
    )

    // ---- encrypted config (credential-encrypted storage + Keystore) ----

    fun saveConfig(context: Context, config: RecoveryConfig) {
        val json = JSONObject()
            .put("pairedDeviceId", config.pairedDeviceId)
            .put("signalingUrl", config.signalingUrl)
            .put("role", config.role)
            .put("wasStreaming", config.wasStreaming)
            .put("micOn", config.micOn)
            .put("cameraOn", config.cameraOn)
            .toString()
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, getOrCreateKey())
        val ciphertext = cipher.doFinal(json.toByteArray(Charsets.UTF_8))
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
            .putString(KEY_CIPHERTEXT, Base64.encodeToString(ciphertext, Base64.NO_WRAP))
            .putString(KEY_IV, Base64.encodeToString(cipher.iv, Base64.NO_WRAP))
            .apply()
        // Non-sensitive Direct Boot flags only.
        deviceProtectedPrefs(context).edit()
            .putBoolean(DP_KEY_PAIRED, config.pairedDeviceId.isNotEmpty())
            .putBoolean(DP_KEY_WAS_STREAMING, config.wasStreaming)
            .apply()
        if (config.pairedDeviceId.isNotEmpty() && config.wasStreaming) {
            schedulePeriodicKeepAlive(context)
        }
    }

    /** Null before first unlock, when unpaired, or if decryption fails. */
    fun loadConfig(context: Context): RecoveryConfig? {
        if (!isUserUnlocked(context)) return null
        val prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        val ciphertext = prefs.getString(KEY_CIPHERTEXT, null) ?: return null
        val iv = prefs.getString(KEY_IV, null) ?: return null
        return try {
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(
                Cipher.DECRYPT_MODE, getOrCreateKey(),
                GCMParameterSpec(128, Base64.decode(iv, Base64.NO_WRAP)),
            )
            val json = JSONObject(
                String(cipher.doFinal(Base64.decode(ciphertext, Base64.NO_WRAP)),
                    Charsets.UTF_8))
            RecoveryConfig(
                pairedDeviceId = json.optString("pairedDeviceId"),
                signalingUrl = json.optString("signalingUrl"),
                role = json.optString("role", "sender"),
                wasStreaming = json.optBoolean("wasStreaming"),
                micOn = json.optBoolean("micOn", true),
                cameraOn = json.optBoolean("cameraOn", false),
            )
        } catch (e: Exception) {
            null
        }
    }

    /** Direct-Boot-safe paired flag (set by JS saveRecoveryConfig on
     *  Connect, cleared on Revoke). BootReceiver must gate FGS/app
     *  launch on this: never resurrect a never-paired/revoked sender. */
    fun isPaired(context: Context): Boolean =
        deviceProtectedPrefs(context).getBoolean(DP_KEY_PAIRED, false)

    fun clearConfig(context: Context) {
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().clear().apply()
        deviceProtectedPrefs(context).edit().clear().apply()
        WorkManager.getInstance(context).cancelUniqueWork(WORK_NAME)
        WorkManager.getInstance(context).cancelUniqueWork(PERIODIC_WORK_NAME)
    }

    private fun getOrCreateKey(): SecretKey {
        val keyStore = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (keyStore.getEntry(KEY_ALIAS, null) as? KeyStore.SecretKeyEntry)?.let {
            return it.secretKey
        }
        val generator = KeyGenerator.getInstance(
            KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
        generator.init(
            KeyGenParameterSpec.Builder(
                KEY_ALIAS,
                KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
            )
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                // Not setUserAuthenticationRequired: config must be readable
                // after unlock without a biometric prompt; it holds no
                // private identity key (that stays in its own Keystore entry).
                .build())
        return generator.generateKey()
    }

    // ---- boot / recovery ----

    fun isUserUnlocked(context: Context): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.N) return true
        val userManager = context.getSystemService(Context.USER_SERVICE)
            as android.os.UserManager
        return userManager.isUserUnlocked
    }

    fun isDeviceLocked(context: Context): Boolean {
        val keyguard = context.getSystemService(Context.KEYGUARD_SERVICE)
            as KeyguardManager
        return keyguard.isKeyguardLocked
    }

    /**
     * Called from BootReceiver for BOOT_COMPLETED / LOCKED_BOOT_COMPLETED.
     * Schedules deferred recovery and, when permitted, posts the Resume
     * notification. Never starts the foreground service or capture.
     */
    fun onBoot(context: Context, lockedBoot: Boolean) {
        val dp = deviceProtectedPrefs(context)
        val paired = dp.getBoolean(DP_KEY_PAIRED, false)
        val wasStreaming = dp.getBoolean(DP_KEY_WAS_STREAMING, false)
        if (!paired || !wasStreaming) return

        // Deferred, network-constrained retry — not continuous streaming.
        scheduleRecoveryWorker(context)

        if (lockedBoot || !isUserUnlocked(context)) {
            // Direct Boot: credential-encrypted config is unavailable.
            // The worker runs after unlock; nothing is captured meanwhile.
            return
        }
        val config = loadConfig(context) ?: return
        if (config.pairedDeviceId.isEmpty()) return
        markPendingResume(context)
        postResumeNotification(context)
        // If JS is already running, ask it to reconnect signaling / mark
        // online. Capture still waits for the user's Resume tap.
        SecureMicBridge.emitResumeRequested()
    }

    /** Worker entry point: revives signaling FGS + Headless JS if OEM killed it. */
    fun runDeferredRecovery(context: Context, isPeriodic: Boolean = false): Boolean {
        if (!isPaired(context)) return true
        if (!SecureMicForegroundService.isServiceRunning) {
            try {
                // Start signaling-only FGS (remoteMessaging) which launches Headless JS.
                SecureMicForegroundService.start(
                    context, micOn = false, cameraOn = false, receiverCount = 0)
            } catch (_: Exception) {
                // Background start restricted on this OEM; falls through to resume prompt.
            }
        } else {
            SecureMicBridge.emitKeepAlive()
        }
        if (isPeriodic) {
            return true
        }
        if (!isUserUnlocked(context)) return false // retry later
        val config = loadConfig(context) ?: return true // nothing to recover
        if (!config.wasStreaming || config.pairedDeviceId.isEmpty()) return true
        markPendingResume(context)
        postResumeNotification(context)
        SecureMicBridge.emitResumeRequested()
        return true
    }

    fun scheduleRecoveryWorker(context: Context) {
        val request = OneTimeWorkRequestBuilder<RecoveryWorker>()
            .setConstraints(
                Constraints.Builder()
                    .setRequiredNetworkType(NetworkType.CONNECTED)
                    .build())
            .setInputData(Data.Builder().putBoolean(KEY_PERIODIC, false).build())
            .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS)
            .addTag(WORK_NAME)
            .build()
        WorkManager.getInstance(context).enqueueUniqueWork(
            WORK_NAME, ExistingWorkPolicy.KEEP, request)
    }

    fun schedulePeriodicKeepAlive(context: Context) {
        val request = PeriodicWorkRequestBuilder<RecoveryWorker>(15, TimeUnit.MINUTES)
            .setConstraints(
                Constraints.Builder()
                    .setRequiredNetworkType(NetworkType.CONNECTED)
                    .build())
            .setInputData(Data.Builder().putBoolean(KEY_PERIODIC, true).build())
            .addTag(PERIODIC_WORK_NAME)
            .build()
        WorkManager.getInstance(context).enqueueUniquePeriodicWork(
            PERIODIC_WORK_NAME, ExistingPeriodicWorkPolicy.KEEP, request)
    }

    fun markPendingResume(context: Context) {
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
            .putBoolean(KEY_PENDING_RESUME, true).apply()
    }

    fun isPendingResume(context: Context): Boolean =
        isUserUnlocked(context) &&
            context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
                .getBoolean(KEY_PENDING_RESUME, false)

    fun acknowledgeResume(context: Context) {
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
            .putBoolean(KEY_PENDING_RESUME, false).apply()
        val manager = context.getSystemService(Context.NOTIFICATION_SERVICE)
            as NotificationManager
        manager.cancel(NOTIFICATION_ID)
    }

    fun postResumeNotification(context: Context) {
        createChannel(context)
        val resumeIntent = Intent(context, MainActivity::class.java).apply {
            action = ACTION_RESUME
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP
            putExtra("resumeStreaming", true)
        }
        // No showWhenLocked / turnScreenOn anywhere: tapping this on a
        // locked device goes through the normal unlock first.
        val pending = PendingIntent.getActivity(
            context, 2, resumeIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        val notification = NotificationCompat.Builder(context, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.ic_btn_speak_now)
            .setContentTitle("Quiwe")
            .setContentText(
                "Streaming was on before restart. Mic and camera are OFF. " +
                    "Tap RESUME STREAMING to start again.")
            .setStyle(NotificationCompat.BigTextStyle().bigText(
                "Streaming was on before restart. Mic and camera are OFF " +
                    "and stay off until you tap RESUME STREAMING and unlock."))
            .setContentIntent(pending)
            .setAutoCancel(true)
            .setCategory(NotificationCompat.CATEGORY_REMINDER)
            .setPriority(NotificationCompat.PRIORITY_DEFAULT)
            .addAction(android.R.drawable.ic_media_play, "RESUME STREAMING", pending)
            .build()
        val manager = context.getSystemService(Context.NOTIFICATION_SERVICE)
            as NotificationManager
        manager.notify(NOTIFICATION_ID, notification)
    }

    private fun createChannel(context: Context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val manager = context.getSystemService(Context.NOTIFICATION_SERVICE)
            as NotificationManager
        if (manager.getNotificationChannel(CHANNEL_ID) != null) return
        manager.createNotificationChannel(
            NotificationChannel(
                CHANNEL_ID, "Quiwe recovery",
                NotificationManager.IMPORTANCE_DEFAULT,
            ).apply {
                description = "After a restart, offers RESUME STREAMING. " +
                    "Mic/camera never restart on their own."
                setShowBadge(false)
            })
    }

    private fun deviceProtectedPrefs(context: Context) =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            context.createDeviceProtectedStorageContext()
                .getSharedPreferences(DP_PREFS, Context.MODE_PRIVATE)
        } else {
            context.getSharedPreferences(DP_PREFS, Context.MODE_PRIVATE)
        }
}

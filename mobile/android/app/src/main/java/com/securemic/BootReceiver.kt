package com.securemic

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/**
 * Sender flavor only. After phone restart / app update: start the
 * mic+camera foreground service (BOOT_COMPLETED is an Android FGS
 * background-start exemption), post the resume notification and try
 * to open the app so JS auto-reconnects with the saved pairing —
 * no code, no Allow again. Android may still block the activity
 * launch / require unlock + notification tap before mic/camera
 * actually capture; that is the platform maximum. The persistent
 * LIVE notification + Stop remain visible whenever it runs.
 */
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent?) {
        when (intent?.action) {
            Intent.ACTION_BOOT_COMPLETED,
            Intent.ACTION_MY_PACKAGE_REPLACED -> {
                // Only a sender that completed code+Allow (and has not
                // revoked) may auto-resume. Without this gate a revoked
                // or never-paired install would start the LIVE FGS and
                // open the app on every boot/update.
                if (!StreamingRecoveryManager.isPaired(context)) return
                StreamingRecoveryManager.onBoot(context, lockedBoot = false)
                try {
                    SecureMicForegroundService.start(
                        context, micOn = false, cameraOn = false, receiverCount = 1)
                } catch (_: Exception) {}
                try {
                    val launch = context.packageManager
                        .getLaunchIntentForPackage(context.packageName)
                    launch?.addFlags(
                        Intent.FLAG_ACTIVITY_NEW_TASK or
                            Intent.FLAG_ACTIVITY_CLEAR_TOP)
                    if (launch != null) context.startActivity(launch)
                } catch (_: Exception) {}
            }
            Intent.ACTION_LOCKED_BOOT_COMPLETED ->
                StreamingRecoveryManager.onBoot(context, lockedBoot = true)
        }
    }
}

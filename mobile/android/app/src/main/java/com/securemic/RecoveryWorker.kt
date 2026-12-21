package com.securemic

import android.content.Context
import androidx.work.Worker
import androidx.work.WorkerParameters

/**
 * Deferred post-boot / post-update recovery (WorkManager, network
 * constrained, exponential backoff). It only restores config, marks
 * pending-resume, posts the RESUME STREAMING notification, and nudges
 * JS to reconnect signaling if it is running.
 *
 * It is NOT a streaming mechanism: WorkManager cannot (and must not)
 * keep mic/camera capture alive. Continuous streaming exists only via
 * [SecureMicForegroundService] after an explicit user start.
 */
class RecoveryWorker(context: Context, params: WorkerParameters) :
    Worker(context, params) {

    override fun doWork(): Result {
        val isPeriodic = inputData.getBoolean(StreamingRecoveryManager.KEY_PERIODIC, false)
        return try {
            if (StreamingRecoveryManager.runDeferredRecovery(applicationContext, isPeriodic)) {
                Result.success()
            } else {
                // Device still locked (Direct Boot) — retry after unlock.
                Result.retry()
            }
        } catch (e: Exception) {
            Result.retry()
        }
    }
}

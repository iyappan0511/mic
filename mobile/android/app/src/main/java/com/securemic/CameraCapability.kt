package com.securemic

import android.content.Context
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CameraManager
import android.os.Build

/**
 * Camera2 capability helpers: front/back identification, switch targets,
 * and concurrent (front+back simultaneously) support.
 *
 * Concurrent camera is hardware/HAL dependent: Android 11+ exposes
 * [CameraManager.getConcurrentCameraIds], but many devices return no
 * usable front+back pair. Callers must treat `supported=false` as
 * "single camera, switch front/back" — never assume dual streaming.
 */
object CameraCapability {

    data class Capabilities(
        val supported: Boolean,
        val frontCameraId: String?,
        val backCameraId: String?,
        val concurrentSets: List<Set<String>>,
    )

    fun capabilities(context: Context): Capabilities {
        val manager = context.getSystemService(Context.CAMERA_SERVICE) as CameraManager
        var front: String? = null
        var back: String? = null
        for (id in manager.cameraIdList) {
            val facing = try {
                manager.getCameraCharacteristics(id)
                    .get(CameraCharacteristics.LENS_FACING)
            } catch (e: Exception) {
                null
            }
            when (facing) {
                CameraCharacteristics.LENS_FACING_FRONT -> if (front == null) front = id
                CameraCharacteristics.LENS_FACING_BACK -> if (back == null) back = id
            }
        }
        val sets: List<Set<String>> =
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                try {
                    manager.concurrentCameraIds.toList()
                } catch (e: Exception) {
                    emptyList()
                }
            } else {
                emptyList()
            }
        // Supported only if a concurrent set actually contains both a
        // front and a back camera we can address.
        val supported = front != null && back != null &&
            sets.any { it.contains(front) && it.contains(back) }
        return Capabilities(supported, front, back, sets)
    }

    fun isConcurrentCameraSupported(context: Context): Boolean =
        capabilities(context).supported

    /** Camera2 id for "front" / "back", or null if the device lacks it. */
    fun cameraIdForFacing(context: Context, facing: String): String? {
        val caps = capabilities(context)
        return when (facing.lowercase()) {
            "front", "user" -> caps.frontCameraId
            "back", "environment" -> caps.backCameraId
            else -> null
        }
    }

    /**
     * Switch helper: given the current facing, return the other facing
     * and its Camera2 id (null id = that camera does not exist; JS must
     * keep the current track instead of failing the stream).
     */
    fun switchTarget(context: Context, currentFacing: String): Pair<String, String?> {
        val next = if (currentFacing.lowercase() in listOf("front", "user")) {
            "back"
        } else {
            "front"
        }
        return next to cameraIdForFacing(context, next)
    }
}

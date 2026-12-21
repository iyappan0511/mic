package com.securemic

import android.Manifest
import android.content.pm.PackageManager
import android.media.AudioAttributes
import android.media.MediaPlayer
import android.media.MediaRecorder
import android.os.Build
import android.util.Base64
import androidx.core.content.ContextCompat
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import java.io.File
import java.io.FileOutputStream

/**
 * Local audio buffering during disconnect gaps (Sender) + playback (Receiver).
 *
 * - Sender records compact 32 kbps AAC-LC (.m4a) into app-private filesDir/audio_buffer
 *   only when RECORD_AUDIO is granted and the WebRTC peer connection drops.
 * - Buffered clips are transferred peer-to-peer over the encrypted WebRTC DataChannel
 *   after reconnect and deleted immediately after delivery or Stop/Revoke.
 * - Receiver replays received .m4a clips via MediaPlayer with no extra permissions.
 */
class AudioBufferModule(reactContext: ReactApplicationContext) :
    ReactContextBaseJavaModule(reactContext) {

    private var recorder: MediaRecorder? = null
    private var currentFile: File? = null
    private var startedAtMs: Long = 0L
    private var player: MediaPlayer? = null
    private var replayFile: File? = null

    override fun getName(): String = "AudioBufferModule"

    private fun bufferDir(): File {
        val dir = File(reactApplicationContext.filesDir, "audio_buffer")
        if (!dir.exists()) dir.mkdirs()
        return dir
    }

    private fun trimOldestIfNeeded() {
        val files = bufferDir().listFiles()?.sortedBy { it.lastModified() } ?: return
        if (files.size >= MAX_FILES) {
            files.take(files.size - MAX_FILES + 1).forEach { it.delete() }
        }
    }

    @ReactMethod
    fun startBuffering(promise: Promise) {
        if (recorder != null) {
            promise.resolve(true)
            return
        }
        val granted = ContextCompat.checkSelfPermission(
            reactApplicationContext,
            Manifest.permission.RECORD_AUDIO,
        ) == PackageManager.PERMISSION_GRANTED
        if (!granted) {
            promise.reject("MIC_PERMISSION_DENIED", "RECORD_AUDIO permission required for audio buffering.")
            return
        }
        try {
            trimOldestIfNeeded()
            val out = File(bufferDir(), "buf-${System.currentTimeMillis()}.m4a")
            val mr = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                MediaRecorder(reactApplicationContext)
            } else {
                @Suppress("DEPRECATION")
                MediaRecorder()
            }
            mr.setAudioSource(MediaRecorder.AudioSource.MIC)
            mr.setOutputFormat(MediaRecorder.OutputFormat.MPEG_4)
            mr.setAudioEncoder(MediaRecorder.AudioEncoder.AAC)
            mr.setAudioChannels(1)
            mr.setAudioSamplingRate(16000)
            mr.setAudioEncodingBitRate(32000)
            mr.setMaxDuration(MAX_SEGMENT_MS)
            mr.setOutputFile(out.absolutePath)
            mr.prepare()
            mr.start()
            recorder = mr
            currentFile = out
            startedAtMs = System.currentTimeMillis()
            promise.resolve(true)
        } catch (e: Exception) {
            releaseRecorder()
            currentFile?.delete()
            currentFile = null
            promise.reject("BUFFER_START_FAILED", e.message, e)
        }
    }

    @ReactMethod
    fun stopBuffering(promise: Promise) {
        val mr = recorder
        val file = currentFile
        val started = startedAtMs
        recorder = null
        currentFile = null
        startedAtMs = 0L
        if (mr == null || file == null) {
            promise.resolve(null)
            return
        }
        try {
            mr.stop()
        } catch (_: Exception) {
            // Very short (<500ms) clips may throw on stop(); discard invalid file.
            try { mr.release() } catch (_: Exception) {}
            file.delete()
            promise.resolve(null)
            return
        }
        try { mr.release() } catch (_: Exception) {}
        val durationMs = (System.currentTimeMillis() - started).coerceAtLeast(0L)
        if (!file.exists() || file.length() < 256L || file.length() > MAX_FILE_BYTES) {
            file.delete()
            promise.resolve(null)
            return
        }
        try {
            val bytes = file.readBytes()
            val map = Arguments.createMap().apply {
                putString("fileName", file.name)
                putString("base64", Base64.encodeToString(bytes, Base64.NO_WRAP))
                putDouble("durationMs", durationMs.toDouble())
                putDouble("createdAt", started.toDouble())
                putDouble("sizeBytes", bytes.size.toDouble())
            }
            promise.resolve(map)
        } catch (e: Exception) {
            promise.reject("BUFFER_READ_FAILED", e.message, e)
        }
    }

    @ReactMethod
    fun listBufferedSegments(promise: Promise) {
        try {
            val arr = Arguments.createArray()
            val files = bufferDir().listFiles()?.sortedBy { it.lastModified() } ?: emptyList()
            for (file in files) {
                if (file == currentFile) continue
                if (!file.isFile || file.length() < 256L || file.length() > MAX_FILE_BYTES) {
                    file.delete()
                    continue
                }
                val bytes = file.readBytes()
                val map = Arguments.createMap().apply {
                    putString("fileName", file.name)
                    putString("base64", Base64.encodeToString(bytes, Base64.NO_WRAP))
                    putDouble("createdAt", file.lastModified().toDouble())
                    putDouble("sizeBytes", bytes.size.toDouble())
                }
                arr.pushMap(map)
            }
            promise.resolve(arr)
        } catch (e: Exception) {
            promise.reject("BUFFER_LIST_FAILED", e.message, e)
        }
    }

    @ReactMethod
    fun deleteBufferedSegment(fileName: String, promise: Promise) {
        try {
            val safe = File(fileName).name
            File(bufferDir(), safe).delete()
            promise.resolve(true)
        } catch (_: Exception) {
            promise.resolve(false)
        }
    }

    @ReactMethod
    fun clearBufferedSegments(promise: Promise) {
        releaseRecorder()
        currentFile = null
        startedAtMs = 0L
        try {
            bufferDir().listFiles()?.forEach { it.delete() }
            promise.resolve(true)
        } catch (_: Exception) {
            promise.resolve(false)
        }
    }

    @ReactMethod
    fun playBufferedBase64(base64: String, promise: Promise) {
        try {
            stopPlayer()
            val bytes = Base64.decode(base64, Base64.DEFAULT)
            val tmp = File(reactApplicationContext.cacheDir, "replay-${System.currentTimeMillis()}.m4a")
            FileOutputStream(tmp).use { it.write(bytes) }
            replayFile = tmp
            val mp = MediaPlayer().apply {
                setAudioAttributes(
                    AudioAttributes.Builder()
                        .setUsage(AudioAttributes.USAGE_MEDIA)
                        .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                        .build(),
                )
                setDataSource(tmp.absolutePath)
                setOnCompletionListener {
                    stopPlayer()
                }
                setOnErrorListener { _, _, _ ->
                    stopPlayer()
                    true
                }
                prepare()
                start()
            }
            player = mp
            promise.resolve(true)
        } catch (e: Exception) {
            stopPlayer()
            promise.reject("BUFFER_PLAY_FAILED", e.message, e)
        }
    }

    @ReactMethod
    fun stopBufferedPlayback(promise: Promise) {
        stopPlayer()
        promise.resolve(true)
    }

    private fun releaseRecorder() {
        try { recorder?.stop() } catch (_: Exception) {}
        try { recorder?.release() } catch (_: Exception) {}
        recorder = null
    }

    private fun stopPlayer() {
        try { player?.stop() } catch (_: Exception) {}
        try { player?.release() } catch (_: Exception) {}
        player = null
        replayFile?.delete()
        replayFile = null
    }

    override fun invalidate() {
        releaseRecorder()
        stopPlayer()
        try {
            bufferDir().listFiles()?.forEach { it.delete() }
            reactApplicationContext.cacheDir.listFiles()?.forEach {
                if (it.name.startsWith("replay-")) it.delete()
            }
        } catch (_: Exception) {}
        super.invalidate()
    }

    companion object {
        private const val MAX_FILES = 10
        private const val MAX_SEGMENT_MS = 120_000
        private const val MAX_FILE_BYTES = 2 * 1024 * 1024L
    }
}

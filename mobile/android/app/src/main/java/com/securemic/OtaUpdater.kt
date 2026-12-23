package com.securemic

import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import com.facebook.react.ReactApplication
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.WritableMap
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

object OtaUpdater {
    private const val MANIFEST_URL =
        "https://github.com/iyappan0511/mic/releases/download/ota-latest/ota-manifest.json"
    private const val PREFS = "quiwe_ota"
    private const val KEY_APK_STAMP = "apk_stamp"
    private const val KEY_ACTIVE_VERSION = "active_version"
    private const val KEY_PENDING_VERIFY = "pending_verify"
    private const val KEY_PENDING_VERSION = "pending_version"
    private const val KEY_FAILED_VERSION = "failed_version"
    private const val KEY_STAGED_RELOAD = "staged_reload"

    private val executor = Executors.newSingleThreadExecutor()
    private val checking = AtomicBoolean(false)

    private fun otaDir(context: Context): File =
        File(context.filesDir, "ota").apply { if (!exists()) mkdirs() }

    private fun bundleFile(context: Context): File =
        File(otaDir(context), "index.android.bundle")

    private fun apkStamp(context: Context): String {
        val pkgInfo = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            context.packageManager.getPackageInfo(
                context.packageName,
                PackageManager.PackageInfoFlags.of(0),
            )
        } else {
            @Suppress("DEPRECATION")
            context.packageManager.getPackageInfo(context.packageName, 0)
        }
        val code = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            pkgInfo.longVersionCode
        } else {
            @Suppress("DEPRECATION")
            pkgInfo.versionCode.toLong()
        }
        return "$code:${pkgInfo.lastUpdateTime}"
    }

    private fun copyBundledAsset(context: Context, target: File): Boolean {
        return try {
            val tmp = File(otaDir(context), "index.android.bundle.asset.tmp")
            context.assets.open("index.android.bundle").use { input ->
                FileOutputStream(tmp).use { output ->
                    input.copyTo(output)
                }
            }
            if (target.exists()) target.delete()
            if (!tmp.renameTo(target)) {
                tmp.copyTo(target, overwrite = true)
                tmp.delete()
            }
            target.exists() && target.length() > 0L
        } catch (_: Exception) {
            false
        }
    }

    @Synchronized
    fun ensureInitialBundle(context: Context): String? {
        if (BuildConfig.DEBUG) return null
        val file = bundleFile(context)
        val prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        val currentStamp = apkStamp(context)
        val savedStamp = prefs.getString(KEY_APK_STAMP, null)

        if (savedStamp != currentStamp || !file.exists() || file.length() == 0L) {
            if (copyBundledAsset(context, file)) {
                prefs.edit()
                    .putString(KEY_APK_STAMP, currentStamp)
                    .putString(KEY_ACTIVE_VERSION, BuildConfig.BUNDLED_JS_VERSION)
                    .putBoolean(KEY_PENDING_VERIFY, false)
                    .remove(KEY_PENDING_VERSION)
                    .remove(KEY_FAILED_VERSION)
                    .putBoolean(KEY_STAGED_RELOAD, false)
                    .apply()
            }
        } else if (prefs.getBoolean(KEY_PENDING_VERIFY, false)) {
            val failed = prefs.getString(KEY_PENDING_VERSION, null)
            copyBundledAsset(context, file)
            prefs.edit()
                .putString(KEY_ACTIVE_VERSION, BuildConfig.BUNDLED_JS_VERSION)
                .putBoolean(KEY_PENDING_VERIFY, false)
                .remove(KEY_PENDING_VERSION)
                .putString(KEY_FAILED_VERSION, failed)
                .putBoolean(KEY_STAGED_RELOAD, false)
                .apply()
        }
        return if (file.exists() && file.length() > 0L) file.absolutePath else null
    }

    fun markHealthy(context: Context) {
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
            .putBoolean(KEY_PENDING_VERIFY, false)
            .remove(KEY_PENDING_VERSION)
            .putBoolean(KEY_STAGED_RELOAD, false)
            .apply()
    }

    private fun openWithRedirects(initialUrl: String): HttpURLConnection {
        var urlStr = initialUrl
        var redirects = 0
        while (true) {
            val conn = (URL(urlStr).openConnection() as HttpURLConnection).apply {
                instanceFollowRedirects = false
                useCaches = false
                connectTimeout = 10_000
                readTimeout = 20_000
                setRequestProperty("Cache-Control", "no-cache, no-store")
                setRequestProperty("Pragma", "no-cache")
            }
            val code = conn.responseCode
            if (code in listOf(301, 302, 303, 307, 308)) {
                val loc = conn.getHeaderField("Location")
                conn.disconnect()
                if (loc.isNullOrBlank() || redirects >= 5) {
                    throw IllegalStateException("Too many redirects ($code)")
                }
                urlStr = URL(URL(urlStr), loc).toString()
                redirects++
                continue
            }
            return conn
        }
    }

    fun checkAndDownloadAsync(
        context: Context,
        onComplete: (WritableMap) -> Unit,
    ) {
        if (!checking.compareAndSet(false, true)) {
            onComplete(Arguments.createMap().apply {
                putBoolean("updated", false)
                putBoolean("needsReload", false)
            })
            return
        }
        val appCtx = context.applicationContext
        executor.execute {
            try {
                val result = checkAndDownloadSync(appCtx)
                onComplete(result)
            } catch (_: Exception) {
                onComplete(Arguments.createMap().apply {
                    putBoolean("updated", false)
                    putBoolean("needsReload", false)
                })
            } finally {
                checking.set(false)
            }
        }
    }

    private fun checkAndDownloadSync(context: Context): WritableMap {
        val prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        val activeVersion = prefs.getString(KEY_ACTIVE_VERSION, BuildConfig.BUNDLED_JS_VERSION)
            ?: BuildConfig.BUNDLED_JS_VERSION
        val staged = prefs.getBoolean(KEY_STAGED_RELOAD, false)

        if (BuildConfig.DEBUG) {
            return Arguments.createMap().apply {
                putBoolean("updated", false)
                putBoolean("needsReload", false)
                putString("version", activeVersion)
            }
        }

        val manifestConn = openWithRedirects("$MANIFEST_URL?t=${System.currentTimeMillis()}")
        val manifestBody = try {
            if (manifestConn.responseCode != 200) {
                return Arguments.createMap().apply {
                    putBoolean("updated", false)
                    putBoolean("needsReload", staged)
                    putString("version", activeVersion)
                }
            }
            manifestConn.inputStream.bufferedReader().use { it.readText() }
        } finally {
            manifestConn.disconnect()
        }

        val json = JSONObject(manifestBody)
        val version = json.optString("version", "")
        val nativeVersion = json.optString("nativeVersion", "")
        val expectedSha = json.optString("sha256", "").lowercase()
        val bundleUrl = json.optString("bundleUrl", "")
        val failedVersion = prefs.getString(KEY_FAILED_VERSION, null)

        if (version.isBlank() ||
            expectedSha.isBlank() ||
            !bundleUrl.startsWith("https://") ||
            nativeVersion != BuildConfig.VERSION_NAME ||
            version == activeVersion ||
            version == failedVersion
        ) {
            return Arguments.createMap().apply {
                putBoolean("updated", false)
                putBoolean("needsReload", staged)
                putString("version", activeVersion)
            }
        }

        val tmp = File(otaDir(context), "index.android.bundle.tmp")
        val digest = MessageDigest.getInstance("SHA-256")
        val bundleConn = openWithRedirects("$bundleUrl?v=$version")
        try {
            if (bundleConn.responseCode != 200) {
                return Arguments.createMap().apply {
                    putBoolean("updated", false)
                    putBoolean("needsReload", staged)
                    putString("version", activeVersion)
                }
            }
            bundleConn.inputStream.use { input ->
                FileOutputStream(tmp).use { output ->
                    val buf = ByteArray(16 * 1024)
                    while (true) {
                        val read = input.read(buf)
                        if (read <= 0) break
                        digest.update(buf, 0, read)
                        output.write(buf, 0, read)
                    }
                    output.flush()
                }
            }
        } finally {
            bundleConn.disconnect()
        }

        val actualSha = digest.digest().joinToString("") { "%02x".format(it) }
        if (actualSha != expectedSha || tmp.length() <= 0L) {
            tmp.delete()
            return Arguments.createMap().apply {
                putBoolean("updated", false)
                putBoolean("needsReload", staged)
                putString("version", activeVersion)
            }
        }

        val target = bundleFile(context)
        if (target.exists()) target.delete()
        if (!tmp.renameTo(target)) {
            tmp.copyTo(target, overwrite = true)
            tmp.delete()
        }

        prefs.edit()
            .putString(KEY_ACTIVE_VERSION, version)
            .putBoolean(KEY_PENDING_VERIFY, true)
            .putString(KEY_PENDING_VERSION, version)
            .putBoolean(KEY_STAGED_RELOAD, true)
            .apply()

        return Arguments.createMap().apply {
            putBoolean("updated", true)
            putBoolean("needsReload", true)
            putString("version", version)
        }
    }

    fun reloadReactHost(context: ReactApplicationContext) {
        val appCtx = context.applicationContext
        val wasInBackground = context.currentActivity == null
        Handler(Looper.getMainLooper()).post {
            try {
                appCtx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
                    .putBoolean(KEY_STAGED_RELOAD, false)
                    .apply()
                val app = appCtx as? ReactApplication ?: return@post
                app.reactHost?.reload("OTA update")
                if (SecureMicForegroundService.isServiceRunning) {
                    Handler(Looper.getMainLooper()).postDelayed({
                        if (SecureMicForegroundService.isServiceRunning &&
                            (wasInBackground || !SecureMicBridge.hasActiveReactInstance())
                        ) {
                            try {
                                appCtx.startService(
                                    Intent(appCtx, SecureMicHeadlessService::class.java),
                                )
                            } catch (_: Exception) {}
                        }
                    }, 1500L)
                }
            } catch (_: Exception) {}
        }
    }
}

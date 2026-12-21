package com.securemic

import android.app.Application
import java.io.File
import com.facebook.react.PackageList
import com.facebook.react.ReactApplication
import com.facebook.react.ReactHost
import com.facebook.react.ReactNativeHost
import com.facebook.react.ReactPackage
import com.facebook.react.defaults.DefaultReactHost
import com.facebook.react.defaults.DefaultReactNativeHost
import com.facebook.react.soloader.OpenSourceMergedSoMapping
import com.facebook.soloader.SoLoader

/**
 * RN 0.76 template MainApplication with ONE integration change:
 * MicServicePackage() is added to the package list (marked below).
 * If you regenerate the android/ folder from the RN template, re-apply
 * that single line plus the manifest permissions/service and copy the
 * Mic*.kt files into java/com/securemic/.
 */
class MainApplication : Application(), ReactApplication {

    override val reactNativeHost: ReactNativeHost =
        object : DefaultReactNativeHost(this) {
            override fun getPackages(): List<ReactPackage> {
                val packages = PackageList(this).packages
                // SecureMic: microphone foreground-service bridge.
                packages.add(MicServicePackage())
                return packages
            }

            override fun getJSMainModuleName(): String = "index"

            override fun getUseDeveloperSupport(): Boolean = BuildConfig.DEBUG

            override val isNewArchEnabled: Boolean =
                BuildConfig.IS_NEW_ARCHITECTURE_ENABLED

            override val isHermesEnabled: Boolean = BuildConfig.IS_HERMES_ENABLED

            override fun getJSBundleFile(): String? {
                if (BuildConfig.DEBUG) return super.getJSBundleFile()
                return OtaUpdater.ensureInitialBundle(applicationContext)
                    ?: super.getJSBundleFile()
            }
        }

    override val reactHost: ReactHost
        get() = DefaultReactHost.getDefaultReactHost(
            applicationContext,
            reactNativeHost,
        )

    override fun onCreate() {
        super.onCreate()
        try {
            clearDirContents(cacheDir)
            clearDirContents(File(filesDir, "audio_buffer"))
        } catch (_: Exception) {}
        try {
            OtaUpdater.ensureInitialBundle(applicationContext)
        } catch (_: Exception) {}
        SoLoader.init(this, OpenSourceMergedSoMapping)
    }

    private fun clearDirContents(dir: File?) {
        if (dir == null || !dir.exists()) return
        dir.listFiles()?.forEach { child ->
            if (child.isDirectory) {
                clearDirContents(child)
            }
            child.delete()
        }
    }
}

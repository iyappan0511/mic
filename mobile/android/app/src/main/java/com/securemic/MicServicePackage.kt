package com.securemic

import com.facebook.react.ReactPackage
import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.uimanager.ViewManager

/**
 * Registers the SecureMic bridge under both its legacy name
 * (MicServiceModule, used by existing JS) and canonical name
 * (SecureMicModule). Added to MainApplication's package list.
 */
class MicServicePackage : ReactPackage {
    override fun createNativeModules(
        reactContext: ReactApplicationContext,
    ): List<NativeModule> = listOf(
        MicServiceModule(reactContext),
        SecureMicModule(reactContext),
        QuickshareRecordModule(reactContext),
        AudioBufferModule(reactContext),
    )

    override fun createViewManagers(
        reactContext: ReactApplicationContext,
    ): List<ViewManager<*, *>> = emptyList()
}

package com.securemic

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.os.Build

/**
 * ConnectivityManager callback for reconnection. Emits JS events so the
 * signaling/WebRTC layer can reconnect (with its own backoff) when a
 * usable network returns, instead of polling. It does not start
 * capture or the foreground service — reconnecting signaling for an
 * already user-started session, or marking presence, is JS's call.
 */
object NetworkReconnectMonitor {

    private var callback: ConnectivityManager.NetworkCallback? = null
    @Volatile var isOnline: Boolean = false
        private set

    fun start(context: Context) {
        if (callback != null) return
        val manager = context.getSystemService(Context.CONNECTIVITY_SERVICE)
            as ConnectivityManager
        isOnline = currentOnline(manager)
        val cb = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) {
                isOnline = true
                SecureMicBridge.emitNetworkEvent(available = true)
            }

            override fun onLost(network: Network) {
                isOnline = currentOnline(manager)
                if (!isOnline) SecureMicBridge.emitNetworkEvent(available = false)
            }

            override fun onCapabilitiesChanged(
                network: Network,
                capabilities: NetworkCapabilities,
            ) {
                val validated = capabilities.hasCapability(
                    NetworkCapabilities.NET_CAPABILITY_VALIDATED)
                if (validated && !isOnline) {
                    isOnline = true
                    SecureMicBridge.emitNetworkEvent(available = true)
                }
            }
        }
        callback = cb
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                manager.registerDefaultNetworkCallback(cb)
            } else {
                val request = NetworkRequest.Builder()
                    .addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
                    .build()
                manager.registerNetworkCallback(request, cb)
            }
        } catch (e: Exception) {
            callback = null
        }
    }

    fun stop(context: Context) {
        val cb = callback ?: return
        callback = null
        try {
            val manager = context.getSystemService(Context.CONNECTIVITY_SERVICE)
                as ConnectivityManager
            manager.unregisterNetworkCallback(cb)
        } catch (e: Exception) {
            // Already unregistered.
        }
    }

    private fun currentOnline(manager: ConnectivityManager): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) {
            @Suppress("DEPRECATION")
            return manager.activeNetworkInfo?.isConnected == true
        }
        val network = manager.activeNetwork ?: return false
        val caps = manager.getNetworkCapabilities(network) ?: return false
        return caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
    }
}

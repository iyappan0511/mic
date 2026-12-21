package com.securemic

import android.content.Intent
import android.os.Bundle
import com.facebook.react.ReactActivity
import com.facebook.react.ReactActivityDelegate
import com.facebook.react.defaults.DefaultNewArchitectureEntryPoint.fabricEnabled
import com.facebook.react.defaults.DefaultReactActivityDelegate

class MainActivity : ReactActivity() {

    override fun getMainComponentName(): String = "SecureMic"

    override fun createReactActivityDelegate(): ReactActivityDelegate =
        DefaultReactActivityDelegate(this, mainComponentName, fabricEnabled)

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        handleResumeIntent(intent)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleResumeIntent(intent)
    }

    /**
     * RESUME STREAMING notification tap. This activity has no
     * showWhenLocked/turnScreenOn, so a locked device requires unlock
     * before the UI is usable. We only mark pending-resume and notify
     * JS; mic/camera start only from the explicit in-app Resume/Start
     * tap after permission checks — never from this intent alone.
     */
    private fun handleResumeIntent(intent: Intent?) {
        if (intent?.action == StreamingRecoveryManager.ACTION_RESUME ||
            intent?.getBooleanExtra("resumeStreaming", false) == true
        ) {
            StreamingRecoveryManager.markPendingResume(this)
            SecureMicBridge.emitResumeRequested()
        }
    }
}

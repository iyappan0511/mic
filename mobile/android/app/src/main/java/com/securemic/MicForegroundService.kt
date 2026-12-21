package com.securemic

/**
 * @deprecated Renamed to [SecureMicForegroundService] (mic + camera).
 * Kept only so old references compile; it is NOT declared in any
 * manifest and must not be started. The sender flavor manifest declares
 * SecureMicForegroundService with microphone|camera types.
 */
@Deprecated("Use SecureMicForegroundService", ReplaceWith("SecureMicForegroundService"))
class MicForegroundService : SecureMicForegroundService()

package com.srivani.booking.service

/** What a foreground-service timeout (Android 14+/15) does to the run. Pure, so it is unit tested. */
object TimeoutPolicy {
    enum class Decision {
        /** Nothing is running: just stop the service. */
        STOP_SERVICE,

        /** A run is waiting and no booking POST was sent: stop it like the Stop button. */
        STOP_RUN,

        /** The booking POST was sent (or is in flight, or payment is in hand-off): never cancel the engine. */
        KEEP_RUN_DETACHED,
    }

    fun decide(running: Boolean, bookingPostSent: Boolean): Decision = when {
        !running -> Decision.STOP_SERVICE
        bookingPostSent -> Decision.KEEP_RUN_DETACHED
        else -> Decision.STOP_RUN
    }

    const val MSG_STOPPED = "Stopped: Android's 6-hour limit for background data sync was reached. Start again closer to the release time."
    const val MSG_DETACHED = "Android's 6-hour background limit was reached. The booking was already sent; finish payment in the app."
    const val MSG_BUDGET = "Android's daily limit for background data sync is used up. Keep the app open on screen until the release."
    const val MSG_SESSION_EXPIRED = "TTD session expired; the app will log in again at the scheduled start."
    const val MSG_MISSED = "Scheduled start was missed (device restarted). Open the app to start now."
}

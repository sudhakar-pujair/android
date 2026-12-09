package com.srivani.booking.domain

/**
 * Which username this app currently holds a reservation (Apps Script lock) on.
 *
 * The lock survives across screens (Save, Start, finish) and is released on the run-finish
 * signal, so it lives in one holder. One active lock at a time matches the single-run model.
 * Port of dashboard lockState.js.
 */
class LockState {
    @Volatile
    private var username: String? = null

    fun get(): String? = username

    fun set(value: String) {
        username = value
    }

    fun clear() {
        username = null
    }

    /** Atomically take the current value and clear it (so exactly one caller acts on it). */
    @Synchronized
    fun takeAndClear(): String? {
        val v = username
        username = null
        return v
    }
}

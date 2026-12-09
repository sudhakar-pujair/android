package com.srivani.booking.data

import android.content.Context
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey

/**
 * Where the saved TTD session (token + cookies, as the engine's JSON) lives.
 *
 * The Python adapter calls these three methods in place of the engine's session-file functions,
 * so the token never reaches a plain file. Method names are part of the Python contract.
 */
interface SessionStorage {
    fun readSession(): String?
    fun writeSession(json: String)
    fun clearSession(): Boolean
}

/** Keystore-backed storage (EncryptedSharedPreferences). The only place the TTD token is persisted. */
class SecureStore(context: Context) : SessionStorage {
    private val prefs = EncryptedSharedPreferences.create(
        context.applicationContext,
        FILE,
        MasterKey.Builder(context.applicationContext).setKeyScheme(MasterKey.KeyScheme.AES256_GCM).build(),
        EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
        EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM,
    )

    @Synchronized
    override fun readSession(): String? = prefs.getString(KEY_SESSION, null)

    @Synchronized
    override fun writeSession(json: String) {
        prefs.edit().putString(KEY_SESSION, json).apply()
    }

    @Synchronized
    override fun clearSession(): Boolean = prefs.edit().remove(KEY_SESSION).commit()

    private companion object {
        const val FILE = "ttd_secure"
        const val KEY_SESSION = "session"
    }
}

/** Test/fake storage; never used in the app. */
class InMemorySessionStorage(initial: String? = null) : SessionStorage {
    @Volatile
    private var value: String? = initial

    override fun readSession(): String? = value
    override fun writeSession(json: String) {
        value = json
    }

    override fun clearSession(): Boolean {
        value = null
        return true
    }
}

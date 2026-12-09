package com.srivani.booking.data

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

data class LoginDetailsRow(
    val hostname: String = "",
    val username: String = "",
    val password: String = "",
    val tickets: Int = 0,
    val date: String = "",
) {
    // The password must never reach a log through toString().
    override fun toString(): String = "LoginDetailsRow(hostname=$hostname, username=$username, tickets=$tickets)"
}

data class AppendResult(val ok: Boolean, val error: String? = null)

/**
 * Appends one row to the "Login Details" sheet through its Apps Script web app
 * (port of dashboard loginDetailsSheet.js). The password travels only as an encoded URL
 * parameter; failure messages never contain it.
 */
interface LoginDetails {
    suspend fun append(webapp: String, row: LoginDetailsRow, timeoutSeconds: Int = 15): AppendResult
}

class LoginDetailsClient : LoginDetails {
    override suspend fun append(webapp: String, row: LoginDetailsRow, timeoutSeconds: Int): AppendResult {
        val url = RemoteJson.buildUrl(
            webapp,
            listOf(
                "hostname" to row.hostname,
                "username" to row.username,
                "password" to row.password,
                "tickets" to row.tickets,
                "date" to row.date,
            ),
        )
        val data = withContext(Dispatchers.IO) { RemoteJson.get(url, timeoutSeconds, "login details", null) }
        if (data.optBoolean("ok", false)) return AppendResult(true)
        return AppendResult(false, data.optString("error", "").ifEmpty { "append failed" })
    }
}

package com.srivani.booking.data

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

data class AppsScriptUser(val username: String, val attempts: Int?, val bookedCount: Int)

data class LockResult(val ok: Boolean, val error: String? = null)

/**
 * Usernames reservation contract of the deployed Apps Script web app
 * (port of dashboard appsScript.js):
 *
 *   action=list                        -> {ok, usernames:[{username,password,attempts,bookedCount}]}
 *   action=lock&username=X             -> {ok:true} | {ok:false, error:'already_locked'}
 *   action=unlock&username=X           -> {ok:true}
 *   action=booked&username=X&tickets=N -> {ok:true} (clears the lock)
 *
 * `list` returns passwords; they are dropped here. Errors carry no username or password.
 */
interface AppsScript {
    suspend fun list(webapp: String, timeoutSeconds: Int = 15): List<AppsScriptUser>
    suspend fun lock(webapp: String, username: String, timeoutSeconds: Int = 15): LockResult
    suspend fun unlock(webapp: String, username: String, timeoutSeconds: Int = 15): Boolean
    suspend fun booked(webapp: String, username: String, tickets: Int = 0, timeoutSeconds: Int = 15): Boolean
}

class AppsScriptClient : AppsScript {
    private suspend fun getJson(webapp: String, action: String, params: List<Pair<String, Any?>>, timeout: Int) =
        withContext(Dispatchers.IO) {
            RemoteJson.get(
                RemoteJson.buildUrl(webapp, listOf<Pair<String, Any?>>("action" to action) + params),
                timeout,
                "apps script",
                action,
            )
        }

    override suspend fun list(webapp: String, timeoutSeconds: Int): List<AppsScriptUser> {
        val data = getJson(webapp, "list", emptyList(), timeoutSeconds)
        val rows = data.optJSONArray("usernames") ?: return emptyList()
        return (0 until rows.length()).mapNotNull { i ->
            val r = rows.optJSONObject(i) ?: return@mapNotNull null
            val name = r.optString("username", "")
            if (name.isEmpty()) return@mapNotNull null
            AppsScriptUser(
                username = name,
                attempts = if (r.has("attempts") && !r.isNull("attempts")) r.optInt("attempts") else null,
                bookedCount = if (r.opt("bookedCount") is Number) r.optInt("bookedCount") else 0,
            )
        }
    }

    override suspend fun lock(webapp: String, username: String, timeoutSeconds: Int): LockResult {
        val data = getJson(webapp, "lock", listOf("username" to username), timeoutSeconds)
        if (data.optBoolean("ok", false)) return LockResult(true)
        return LockResult(false, data.optString("error", "").ifEmpty { "lock failed" })
    }

    override suspend fun unlock(webapp: String, username: String, timeoutSeconds: Int): Boolean =
        getJson(webapp, "unlock", listOf("username" to username), timeoutSeconds).optBoolean("ok", false)

    override suspend fun booked(webapp: String, username: String, tickets: Int, timeoutSeconds: Int): Boolean =
        getJson(webapp, "booked", listOf("username" to username, "tickets" to tickets), timeoutSeconds)
            .optBoolean("ok", false)
}

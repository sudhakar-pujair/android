package com.srivani.booking.data

import org.json.JSONObject
import java.time.Instant
import java.time.OffsetDateTime

/**
 * Non-secret fields of the saved TTD session (port of dashboard session.js `readSession`).
 * The token itself is never exposed here.
 */
data class SessionMeta(
    val username: String,
    val userId: String,
    val createdAt: String?,
    val lastActiveAt: String?,
) {
    /** True when the session belongs to `other` (case-insensitive, trimmed). */
    fun matches(other: String?): Boolean = other != null && username.lowercase() == other.trim().lowercase()

    /** Epoch millis of the last activity, or null when it is missing or unparsable. */
    fun lastActiveMillis(): Long? = parseIsoMillis(lastActiveAt ?: createdAt)

    companion object {
        fun parse(json: String?): SessionMeta? {
            if (json.isNullOrBlank()) return null
            return try {
                val o = JSONObject(json)
                val username = o.optStringOrEmpty("username").trim()
                val userId = if (o.isNull("userId") || !o.has("userId")) "" else o.get("userId").toString().trim()
                val token = o.optStringOrEmpty("token").trim()
                if (username.isEmpty() || userId.isEmpty() || token.isEmpty()) return null
                val created = o.optStringOrEmpty("createdAt").ifEmpty { null }
                val last = o.optStringOrEmpty("lastActiveAt").ifEmpty { null } ?: created
                SessionMeta(username, userId, created, last)
            } catch (_: Exception) {
                null
            }
        }

        fun read(storage: SessionStorage): SessionMeta? = parse(storage.readSession())

        private fun JSONObject.optStringOrEmpty(key: String): String =
            if (isNull(key) || !has(key)) "" else (get(key) as? String) ?: ""

        internal fun parseIsoMillis(text: String?): Long? {
            if (text.isNullOrBlank()) return null
            return try {
                OffsetDateTime.parse(text).toInstant().toEpochMilli()
            } catch (_: Exception) {
                try {
                    Instant.parse(text).toEpochMilli()
                } catch (_: Exception) {
                    null
                }
            }
        }
    }
}

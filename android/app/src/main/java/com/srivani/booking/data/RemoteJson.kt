package com.srivani.booking.data

import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder

/** Error from a Google Apps Script call. The message never carries a username or password. */
class RemoteException(message: String) : Exception(message)

internal object RemoteJson {
    /** Append `params` to `base` as a query string, URL-encoded (null values are skipped). */
    fun buildUrl(base: String, params: List<Pair<String, Any?>>): String {
        val query = params.filter { it.second != null }
            .joinToString("&") { (k, v) -> "${enc(k)}=${enc(v.toString())}" }
        if (query.isEmpty()) return base
        return base + (if (base.contains('?')) "&" else "?") + query
    }

    private fun enc(s: String) = URLEncoder.encode(s, "UTF-8")

    /**
     * GET `url` and parse a JSON object. `timeoutSeconds` bounds connect and read.
     * Failure messages use only [what] (for example `apps script`) and [action], never request values.
     */
    fun get(url: String, timeoutSeconds: Int, what: String, action: String?): JSONObject {
        val suffix = if (action != null) " (action=$action)" else ""
        val conn = try {
            (URL(url).openConnection() as HttpURLConnection).apply {
                requestMethod = "GET"
                instanceFollowRedirects = true
                connectTimeout = maxOf(0, timeoutSeconds) * 1000
                readTimeout = maxOf(0, timeoutSeconds) * 1000
            }
        } catch (_: Exception) {
            throw RemoteException("$what request failed$suffix")
        }
        try {
            val status = try {
                conn.responseCode
            } catch (_: Exception) {
                throw RemoteException("$what request failed$suffix")
            }
            if (status !in 200..299) throw RemoteException("$what responded $status$suffix")
            val text = try {
                conn.inputStream.bufferedReader(Charsets.UTF_8).use { it.readText() }
            } catch (_: Exception) {
                throw RemoteException("$what request failed$suffix")
            }
            return try {
                JSONObject(text)
            } catch (_: Exception) {
                throw RemoteException("$what returned a non-JSON body$suffix")
            }
        } finally {
            conn.disconnect()
        }
    }
}

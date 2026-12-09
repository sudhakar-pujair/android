package com.srivani.booking.checkout

import org.json.JSONObject
import java.net.URI

/**
 * Trust gate for payment evidence reported by the checkout page hooks.
 *
 * Accepts a raw event only when it comes from an origin that may produce it:
 * - `paytm`: the Paytm status poll, from [PAYTM_ORIGIN] (plus [mockOrigin] in debug builds, else null);
 * - `callback` / `ack`: the TTD form post and the acknowledgement redirect, from [ttdOrigin] only.
 * Oversized or malformed events are dropped. The engine's `PaymentCompletion` validates the content again.
 * Nothing here logs event content.
 */
class EvidenceFilter(private val ttdOrigin: String, private val mockOrigin: String?) {
    /** True when [json] is a well-formed event from a trusted origin. */
    fun accept(json: String?): Boolean {
        if (json == null || json.length > MAX_EVENT) return false
        val o = try {
            JSONObject(json)
        } catch (_: Exception) {
            return false
        }
        return when (o.optString("kind")) {
            "paytm" -> {
                val url = o.optString("url")
                o.optInt("status") == 200 &&
                    bodyOk(o) &&
                    pathOf(url) == STATUS_PATH &&
                    originOf(url).let { it != null && (it == PAYTM_ORIGIN || it == mockOrigin?.let(::originOf)) }
            }
            "callback" -> {
                val url = o.optString("url")
                bodyOk(o) && pathOf(url) == CALLBACK_PATH && originOf(url) == originOf(ttdOrigin)
            }
            "ack" -> {
                val location = o.optString("location")
                isAcknowledgement(location) && originOf(location) == originOf(ttdOrigin)
            }
            else -> false
        }
    }

    private fun bodyOk(o: JSONObject): Boolean {
        val body = o.opt("body")
        return body is String && body.length <= MAX_BODY
    }

    companion object {
        const val PAYTM_ORIGIN = "https://securegw.paytm.in"
        const val STATUS_PATH = "/theia/v1/transactionStatus"
        const val CALLBACK_PATH = "/wlpgpayment/getPaymentResponsePaytm"
        const val ACK_MARKER = "#/acknowledgement_Srivani_currentday/"
        const val MAX_BODY = 65_536
        const val MAX_EVENT = 200_000

        fun isAcknowledgement(url: String?): Boolean = url != null && url.length <= 16_384 && url.contains(ACK_MARKER)

        /** `scheme://host[:port]` of an absolute http(s) URL, lower-cased, default ports dropped; null otherwise. */
        fun originOf(url: String?): String? {
            if (url.isNullOrEmpty() || url.any { it.code <= 32 || it == '\\' }) return null
            val u = try {
                URI(url)
            } catch (_: Exception) {
                return null
            }
            val scheme = u.scheme?.lowercase() ?: return null
            val host = u.host?.lowercase() ?: return null
            if (scheme != "http" && scheme != "https") return null
            val default = if (scheme == "https") 443 else 80
            return if (u.port == -1 || u.port == default) "$scheme://$host" else "$scheme://$host:${u.port}"
        }

        private fun pathOf(url: String?): String? = try {
            if (originOf(url) == null) null else URI(url).path
        } catch (_: Exception) {
            null
        }
    }
}

package com.srivani.booking.checkout

import java.util.concurrent.CompletableFuture

data class CheckoutCookie(val name: String, val value: String, val secure: Boolean)

/**
 * One checkout screen request. Token and nonce live in memory only; `toString` hides them.
 * [done] completes with the Razorpay result JSON, or an empty string when the screen closed
 * without a result (WLPG always completes with an empty string).
 */
class CheckoutRequest private constructor(
    val razorpay: Boolean,
    val url: String?,
    val token: String?,
    val nonce: String?,
    val cookies: List<CheckoutCookie>,
    val html: String?,
    val baseUrl: String?,
    val events: ((String) -> Unit)? = null,
) {
    val done = CompletableFuture<String>()

    override fun toString(): String = "CheckoutRequest(razorpay=$razorpay)"

    companion object {
        fun wlpg(
            url: String,
            token: String,
            nonce: String,
            cookies: List<CheckoutCookie>,
            events: ((String) -> Unit)? = null,
        ) = CheckoutRequest(false, url, token, nonce, cookies, null, null, events)

        fun razorpay(html: String, baseUrl: String) = CheckoutRequest(true, null, null, null, emptyList(), html, baseUrl)
    }
}

/** The request the checkout screen shows. At most one at a time. */
object CheckoutSession {
    @Volatile
    var current: CheckoutRequest? = null
        private set

    @Synchronized
    fun begin(request: CheckoutRequest) {
        current?.done?.complete("")
        current = request
    }

    @Synchronized
    fun end(request: CheckoutRequest) {
        if (current === request) current = null
    }

    @Synchronized
    fun closeCurrent() {
        current?.done?.complete("")
    }
}

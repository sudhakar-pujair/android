package com.srivani.booking.data

/**
 * Called by the Python checkout adapter (`srivani_android.checkout`) to show a payment page in a
 * WebView screen. All methods block the calling (Python worker) thread. Method names are part of the
 * Python contract. The WebView implementation is added with the checkout screen.
 */
interface CheckoutBridge {
    /** Load the TTD WLPG checkout URL with the auth headers on the first request; return when the user leaves. */
    fun openWlpg(url: String, token: String, nonce: String, cookiesJson: String)

    /**
     * Show the Razorpay checkout page. Returns the handler result JSON
     * (`{razorpay_payment_id, razorpay_order_id, razorpay_signature}` or `{"dismissed":true}`),
     * or an empty string when the screen closed without a result.
     */
    fun openRazorpay(html: String, baseUrl: String): String

    /** Close the checkout screen. Idempotent. */
    fun close()
}

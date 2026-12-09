package com.srivani.booking.data

import com.chaquo.python.PyObject

/**
 * Called by the Python checkout adapter (`srivani_android.checkout`) to show a payment page in a
 * WebView screen. All methods block the calling (Python worker) thread. Method names are part of the
 * Python contract. The WebView implementation is added with the checkout screen.
 */
interface CheckoutBridge {
    /**
     * Load the TTD WLPG checkout URL with the auth headers on the first request; return when the user leaves.
     * [events] is a Python object with a `post(json_text)` method that receives the payment evidence
     * (Paytm status poll, TTD callback, acknowledgement redirect) seen by the WebView; null disables it.
     */
    fun openWlpg(url: String, token: String, nonce: String, cookiesJson: String, events: PyObject?)

    /**
     * Show the Razorpay checkout page. Returns the handler result JSON
     * (`{razorpay_payment_id, razorpay_order_id, razorpay_signature}` or `{"dismissed":true}`),
     * or an empty string when the screen closed without a result.
     */
    fun openRazorpay(html: String, baseUrl: String): String

    /** Close the checkout screen. Idempotent. */
    fun close()
}

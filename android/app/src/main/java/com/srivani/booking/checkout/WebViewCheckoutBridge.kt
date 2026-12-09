package com.srivani.booking.checkout

import android.Manifest
import android.app.Notification
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.app.NotificationManagerCompat
import com.chaquo.python.PyObject
import com.srivani.booking.App
import com.srivani.booking.data.CheckoutBridge
import org.json.JSONArray

/**
 * WebView implementation of [CheckoutBridge]. Each call publishes a [CheckoutRequest], opens
 * [CheckoutActivity] and blocks the calling Python worker thread until the screen finishes.
 */
class WebViewCheckoutBridge(context: Context) : CheckoutBridge {
    private val appContext = context.applicationContext

    override fun openWlpg(url: String, token: String, nonce: String, cookiesJson: String, events: PyObject?) {
        val sink: ((String) -> Unit)? = events?.let { e -> { json -> runCatching { e.callAttr("post", json) } } }
        val request = CheckoutRequest.wlpg(url, token, nonce, parseCookies(cookiesJson), sink)
        show(request)
    }

    override fun openRazorpay(html: String, baseUrl: String): String =
        show(CheckoutRequest.razorpay(html, baseUrl))

    override fun close() = CheckoutSession.closeCurrent()

    private fun show(request: CheckoutRequest): String {
        CheckoutSession.begin(request)
        try {
            val intent = Intent(appContext, CheckoutActivity::class.java)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
            try {
                appContext.startActivity(intent)
            } catch (_: Exception) {
                // Background launch can be refused; the notification below lets the user open it.
            }
            notifyReady(intent)
            return request.done.get()
        } finally {
            CheckoutSession.end(request)
        }
    }

    private fun notifyReady(intent: Intent) {
        if (Build.VERSION.SDK_INT >= 33 &&
            appContext.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            return
        }
        val pending = PendingIntent.getActivity(
            appContext, 1, intent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val n = Notification.Builder(appContext, App.CHANNEL_CHECKOUT)
            .setSmallIcon(android.R.drawable.ic_dialog_info)
            .setContentTitle("Payment page is ready")
            .setContentText("Tap to open the checkout screen")
            .setContentIntent(pending)
            .setAutoCancel(true)
            .build()
        try {
            NotificationManagerCompat.from(appContext).notify(NOTIFY_ID, n)
        } catch (_: SecurityException) {
            // permission revoked meanwhile
        }
    }

    companion object {
        const val NOTIFY_ID = 42

        fun parseCookies(json: String): List<CheckoutCookie> = try {
            val arr = JSONArray(json)
            (0 until arr.length()).mapNotNull { i ->
                val o = arr.optJSONObject(i) ?: return@mapNotNull null
                val name = o.optString("name")
                if (name.isEmpty()) null else CheckoutCookie(name, o.optString("value"), o.optBoolean("secure", false))
            }
        } catch (_: Exception) {
            emptyList()
        }
    }
}

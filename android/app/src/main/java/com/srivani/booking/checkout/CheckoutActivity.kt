package com.srivani.booking.checkout

import android.annotation.SuppressLint
import android.app.Activity
import android.content.Intent
import android.graphics.Bitmap
import android.net.Uri
import android.net.http.SslError
import android.os.Bundle
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.SslErrorHandler
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.LinearLayout
import com.srivani.booking.BuildConfig

/**
 * Shows the TTD payment page for the request in [CheckoutSession].
 *
 * WLPG: the first request carries `ttd-auth-token` and `x-payment-nonce`; later requests carry
 * none. Razorpay: the engine's checkout HTML is loaded with a shim that forwards
 * `window.__ttdRazorpayResult(obj)` to a JavaScript interface.
 * Nothing here logs the token, nonce or cookies.
 */
class CheckoutActivity : Activity() {
    private var webView: WebView? = null
    private var request: CheckoutRequest? = null

    @SuppressLint("SetJavaScriptEnabled", "AddJavascriptInterface")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val req = CheckoutSession.current
        if (req == null || req.done.isDone) {
            finish()
            return
        }
        request = req
        req.done.whenComplete { _, _ -> runOnUiThread { if (!isFinishing) finish() } }

        val root = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        val close = Button(this).apply {
            text = "Close checkout"
            contentDescription = "Close checkout"
            setOnClickListener { req.done.complete("") }
        }
        root.addView(close, ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT)
        val wv = WebView(this)
        webView = wv
        root.addView(wv, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f))
        setContentView(root)

        wv.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = false
            allowContentAccess = false
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
        }
        WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG)
        CookieManager.getInstance().setAcceptThirdPartyCookies(wv, true)
        wv.webViewClient = object : WebViewClient() {
            override fun onReceivedSslError(view: WebView, handler: SslErrorHandler, error: SslError) {
                handler.cancel()
            }

            override fun shouldOverrideUrlLoading(view: WebView, r: WebResourceRequest): Boolean {
                val scheme = r.url.scheme?.lowercase()
                if (scheme == "http" || scheme == "https") return false
                // UPI / app deep links from the payment page.
                try {
                    startActivity(Intent(Intent.ACTION_VIEW, r.url).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                } catch (_: Exception) {
                    // no app can handle it
                }
                return true
            }

            override fun onPageStarted(view: WebView, url: String?, favicon: Bitmap?) = Unit
        }

        if (req.razorpay) {
            wv.addJavascriptInterface(RazorpayResult(req), JS_INTERFACE)
            wv.loadDataWithBaseURL(req.baseUrl, SHIM + req.html.orEmpty(), "text/html", "UTF-8", null)
        } else {
            val url = req.url.orEmpty()
            val origin = Uri.parse(url).let { "${it.scheme}://${it.authority}" }
            val cm = CookieManager.getInstance()
            for (c in req.cookies) {
                val secure = if (c.secure && origin.startsWith("https")) "; Secure" else ""
                cm.setCookie(origin, "${c.name}=${c.value}; Path=/$secure")
            }
            cm.flush()
            wv.loadUrl(url, mapOf("ttd-auth-token" to req.token.orEmpty(), "x-payment-nonce" to req.nonce.orEmpty()))
        }
    }

    override fun onDestroy() {
        webView?.let {
            (it.parent as? ViewGroup)?.removeView(it)
            it.destroy()
        }
        webView = null
        if (isFinishing) request?.done?.complete("")
        super.onDestroy()
    }

    private class RazorpayResult(private val req: CheckoutRequest) {
        @JavascriptInterface
        fun post(json: String?) {
            req.done.complete(json.orEmpty())
        }
    }

    private companion object {
        const val JS_INTERFACE = "AndroidCheckout"
        const val SHIM = "<script>window.__ttdRazorpayResult=function(o){try{" +
            "$JS_INTERFACE.post(JSON.stringify(o||{}));}catch(e){}};</script>"
    }
}

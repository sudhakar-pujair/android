package com.srivani.booking.checkout

import android.annotation.SuppressLint
import android.app.Activity
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.Typeface
import android.view.Gravity
import android.view.View
import android.widget.TextView
import com.srivani.booking.App
import android.net.Uri
import android.net.http.SslError
import android.os.Bundle
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.SslErrorHandler
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.LinearLayout
import com.srivani.booking.BuildConfig
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.io.File

/**
 * Shows the TTD payment page for the request in [CheckoutSession].
 *
 * WLPG: the first request carries `ttd-auth-token` and `x-payment-nonce`; later requests carry
 * none. Razorpay: the engine's checkout HTML is loaded with a shim that forwards
 * `window.__ttdRazorpayResult(obj)` to a JavaScript interface.
 * WLPG payment evidence: a hook script (see [HOOK]) reports the Paytm status poll and the TTD callback form
 * to [EvidenceFilter]; acknowledgement redirects are seen by the WebViewClient. Accepted events go to the
 * request's `events` sink (Python replays them into the engine's PaymentCompletion).
 * Nothing here logs the token, nonce, cookies or evidence.
 */
class CheckoutActivity : Activity() {
    private var webView: WebView? = null
    private var request: CheckoutRequest? = null
    private var evidence: ((String) -> Unit)? = null
    private var lastAck: String? = null
    private var offlineOrigin: String? = null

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
        root.setBackgroundColor(Color.parseColor("#FAFAF7"))
        val dp = resources.displayMetrics.density
        fun px(v: Int) = (v * dp).toInt()
        // Header: close, title, secure mark (design 07).
        val header = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(px(8), px(6), px(14), px(6))
        }
        val close = Button(this).apply {
            text = "\u2715"
            contentDescription = "Close checkout"
            setOnClickListener { req.done.complete("") }
        }
        header.addView(close, LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        val summary = (application as? App)?.graph?.controller?.state?.value?.summary
        val bank = summary?.bank?.name
        header.addView(TextView(this).apply {
            text = "Payment" + (if (bank != null) " \u00b7 $bank" else "")
            setTextColor(Color.parseColor("#1A1A17"))
            textSize = 16f
            setTypeface(typeface, Typeface.BOLD)
        }, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
        header.addView(TextView(this).apply {
            text = "secure"
            setTextColor(Color.parseColor("#2E7D32"))
            textSize = 11f
        })
        root.addView(header, ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT)
        // Booked banner: the order id is shown only when the run printed it.
        val order = summary?.orderId?.takeIf { it.isNotBlank() } ?: "unavailable"
        root.addView(TextView(this).apply {
            text = "\u2713 Booked \u00b7 order $order \u00b7 pay within 15 min"
            setTextColor(Color.parseColor("#2E7D32"))
            setBackgroundColor(Color.parseColor("#E8F5E9"))
            textSize = 12f
            setPadding(px(14), px(8), px(14), px(8))
        }, ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT)
        val wv = WebView(this)
        webView = wv
        root.addView(wv, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f))
        val watching = TextView(this).apply {
            text = "\uD83D\uDD0E Watching for payment \u00b7 pending"
            setTextColor(Color.parseColor("#6B6B63"))
            setBackgroundColor(Color.WHITE)
            textSize = 12f
            setPadding(px(14), px(10), px(14), px(10))
            visibility = View.GONE
        }
        root.addView(watching, ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT)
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
        // Debug builds pointed at a mock (mock-origin.txt) never reach the real internet from this WebView.
        val mockOrigin = if (BuildConfig.DEBUG) {
            File(noBackupFilesDir, "mock-origin.txt").takeIf { it.isFile }?.readText()?.trim()?.ifEmpty { null }
        } else {
            null
        }
        offlineOrigin = EvidenceFilter.originOf(mockOrigin)
        val sink = req.events
        val ttdOrigin = EvidenceFilter.originOf(req.url)
        if (!req.razorpay && sink != null && ttdOrigin != null) {
            val filter = EvidenceFilter(ttdOrigin, mockOrigin)
            val accept: (String) -> Unit = { json -> if (filter.accept(json)) sink(json) }
            evidence = accept
            wv.addJavascriptInterface(EvidenceEvents(accept), EVENTS_INTERFACE)
            watching.visibility = View.VISIBLE
        }
        wv.webViewClient = object : WebViewClient() {
            override fun onReceivedSslError(view: WebView, handler: SslErrorHandler, error: SslError) {
                handler.cancel()
            }

            override fun shouldInterceptRequest(view: WebView, r: WebResourceRequest): WebResourceResponse? {
                val allowed = offlineOrigin ?: return null
                val origin = EvidenceFilter.originOf(r.url.toString()) ?: return null
                if (origin == allowed) return null
                return WebResourceResponse("text/plain", "UTF-8", 403, "Blocked", emptyMap(), ByteArrayInputStream(ByteArray(0)))
            }

            override fun shouldOverrideUrlLoading(view: WebView, r: WebResourceRequest): Boolean {
                reportAck(r.url.toString())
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

            override fun onPageStarted(view: WebView, url: String?, favicon: Bitmap?) {
                reportAck(url)
                injectHook(view)
            }

            override fun onPageCommitVisible(view: WebView, url: String?) = injectHook(view)

            override fun onPageFinished(view: WebView, url: String?) = injectHook(view)

            override fun doUpdateVisitedHistory(view: WebView, url: String?, isReload: Boolean) = reportAck(url)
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

    private fun injectHook(view: WebView) {
        if (evidence != null) view.evaluateJavascript(HOOK, null)
    }

    /** The redirect to the TTD acknowledgement page is the second half of the Paytm callback evidence. */
    private fun reportAck(url: String?) {
        val sink = evidence ?: return
        if (url == null || !EvidenceFilter.isAcknowledgement(url) || url == lastAck) return
        lastAck = url
        sink(JSONObject().put("kind", "ack").put("location", url).toString())
    }

    private class EvidenceEvents(private val accept: (String) -> Unit) {
        @JavascriptInterface
        fun post(json: String?) {
            if (json != null) accept(json)
        }
    }

    private class RazorpayResult(private val req: CheckoutRequest) {
        @JavascriptInterface
        fun post(json: String?) {
            req.done.complete(json.orEmpty())
        }
    }

    private companion object {
        const val JS_INTERFACE = "AndroidCheckout"
        const val EVENTS_INTERFACE = "AndroidCheckoutEvents"
        /**
         * Reports (idempotent via `window.__srivaniHook`): the 200 response body of POST
         * /theia/v1/transactionStatus (XHR and fetch) as `paytm`, and POST form submits to
         * /wlpgpayment/getPaymentResponsePaytm as `callback`. Everything is wrapped so the page never breaks.
         */
        const val HOOK = "(function(){if(window.__srivaniHook)return;window.__srivaniHook=true;" +
            "var B=window.$EVENTS_INTERFACE;if(!B)return;" +
            "function send(o){try{B.post(JSON.stringify(o));}catch(e){}}" +
            "function abs(u){try{return new URL(u,location.href).href;}catch(e){return '';}}" +
            "function path(u){try{return new URL(u,location.href).pathname;}catch(e){return '';}}" +
            "function poll(u,s,t){if(typeof t==='string'&&t.length<=65536)send({kind:'paytm',url:abs(u),status:s,body:t});}" +
            "var xo=XMLHttpRequest.prototype.open,xs=XMLHttpRequest.prototype.send;" +
            "XMLHttpRequest.prototype.open=function(m,u){this.__sm=String(m||'').toUpperCase();this.__su=u;" +
            "return xo.apply(this,arguments);};" +
            "XMLHttpRequest.prototype.send=function(){var x=this;" +
            "try{if(x.__sm==='POST'&&path(x.__su)==='/theia/v1/transactionStatus'){" +
            "x.addEventListener('load',function(){try{if(x.status===200&&(x.responseType===''||x.responseType==='text'))" +
            "poll(x.__su,200,x.responseText);}catch(e){}});}}catch(e){}" +
            "return xs.apply(this,arguments);};" +
            "var f=window.fetch;if(f){window.fetch=function(i,n){var p=f.apply(this,arguments);" +
            "try{var u=typeof i==='string'?i:(i&&i.url);var m=String((n&&n.method)||(i&&i.method)||'GET').toUpperCase();" +
            "if(m==='POST'&&path(u)==='/theia/v1/transactionStatus'){p.then(function(r){if(r.status===200)" +
            "r.clone().text().then(function(t){poll(u,200,t);}).catch(function(){});}).catch(function(){});}}catch(e){}" +
            "return p;};}" +
            "function body(F){var o=[];try{var E=F.elements;for(var k=0;k<E.length;k++){var e=E[k];" +
            "if(!e.name||e.disabled)continue;if((e.type==='checkbox'||e.type==='radio')&&!e.checked)continue;" +
            "o.push(encodeURIComponent(e.name)+'='+encodeURIComponent(e.value));}}catch(x){}return o.join('&');}" +
            "function form(F){try{var a=F.getAttribute('action')||'';" +
            "if(String(F.getAttribute('method')||'').toLowerCase()==='post'&&path(a)==='/wlpgpayment/getPaymentResponsePaytm')" +
            "send({kind:'callback',url:abs(a),body:body(F)});}catch(e){}}" +
            "var fs=HTMLFormElement.prototype.submit;HTMLFormElement.prototype.submit=function(){form(this);" +
            "return fs.apply(this,arguments);};" +
            "document.addEventListener('submit',function(e){form(e.target);},true);})();"
        const val SHIM = "<script>window.__ttdRazorpayResult=function(o){try{" +
            "$JS_INTERFACE.post(JSON.stringify(o||{}));}catch(e){}};</script>"
    }
}

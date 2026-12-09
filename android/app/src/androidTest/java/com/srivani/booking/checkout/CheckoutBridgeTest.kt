package com.srivani.booking.checkout

import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/** Drives the real CheckoutActivity WebView with an offline Razorpay-style page. */
class CheckoutBridgeTest {
    private val bridge = WebViewCheckoutBridge(InstrumentationRegistry.getInstrumentation().targetContext)

    @Test
    fun razorpayResultReachesTheBridge() {
        val html = "<html><body><script>window.__ttdRazorpayResult({razorpay_payment_id:'pay_1'," +
            "razorpay_order_id:'order_1',razorpay_signature:'sig_1'});</script></body></html>"
        val pool = Executors.newSingleThreadExecutor()
        val future = pool.submit<String> { bridge.openRazorpay(html, "https://checkout.razorpay.com/") }
        val result = future.get(120, TimeUnit.SECONDS)
        pool.shutdownNow()
        assertTrue(result, result.contains("\"razorpay_payment_id\":\"pay_1\""))
        assertTrue(result.contains("\"razorpay_signature\":\"sig_1\""))
    }

    @Test
    fun closeEndsAnOpenCheckoutWithoutResult() {
        val pool = Executors.newSingleThreadExecutor()
        val future = pool.submit<String> { bridge.openRazorpay("<html><body>waiting</body></html>", "https://checkout.razorpay.com/") }
        Thread.sleep(5000)
        bridge.close()
        assertEquals("", future.get(120, TimeUnit.SECONDS))
        pool.shutdownNow()
    }

    @Test
    fun parsesCookies() {
        val c = WebViewCheckoutBridge.parseCookies("""[{"name":"a","value":"b","secure":true},{"value":"x"}]""")
        assertEquals(listOf(CheckoutCookie("a", "b", true)), c)
    }
}

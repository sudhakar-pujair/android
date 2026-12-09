package com.srivani.booking.e2e

import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import com.srivani.booking.checkout.CheckoutSession
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Payment completion detection against the mock: the WebView reports the Paytm status poll and the
 * TTD callback evidence, Python replays it into the engine's PaymentCompletion, and the app records
 * "booked" only for a completed payment. The HDFC test completes the Razorpay checkout request
 * directly (the real checkout.js cannot load offline); the finalize POST and the marker are real.
 */
@OptIn(ExperimentalTestApi::class)
class PaymentE2ETest : E2EBase() {
    @Test
    fun wlpgPaymentSuccessIsDetectedAndBookedIsRecorded() {
        post("/__mock/config", """{"mode":"open","paymentOutcome":"success"}""")
        loginThroughTheUi()
        post("/__mock/config", """{"releaseInSeconds":25}""")
        val before = startRunThroughTheUi()
        waitForMock(240_000, "checkout page request") { it.getInt("checkoutHits") >= 1 }
        // The page polls, posts the callback form and is redirected to the acknowledgement page.
        waitForMock(60_000, "acknowledgement page") { it.getJSONObject("counts").optInt("GET /index.html") >= 1 }
        Thread.sleep(2_000) // time for the evidence to reach the engine
        var s = mock()
        assertTrue("status poll reached the mock", s.getInt("statusPolls") >= 1)
        assertEquals("one callback post", 1, s.getInt("callbackPosts"))
        // The engine reports completion when the checkout screen is closed, like the desktop flow.
        graph.checkoutBridge.close()
        waitForLine(60_000, "Payment completion observed.")
        waitForMock(30_000, "booked recorded") { it.getJSONArray("bookedCalls").length() >= 1 }
        s = mock()
        assertEquals("booked recorded once", listOf(USER), strings(s, "bookedCalls"))
        assertNull("lock cleared", graph.controller.lockState.get())
        assertEquals("exactly one booking POST", 1, s.getInt("bookingPosts"))
        waitForRunEnd(before)
        rule.waitUntil(30_000) { rule.onAllNodesWithText("Finished (exit 0)").fetchSemanticsNodes().isNotEmpty() }
        waitForMock(30_000, "Login Details row") { it.getJSONArray("loginDetails").length() >= 1 }
        Thread.sleep(2_000)
        s = mock()
        assertEquals(1, s.getJSONArray("loginDetails").length())
        assertEquals("no extra booked call", listOf(USER), strings(s, "bookedCalls"))
        assertTrue("no unlock after booking", strings(s, "unlockCalls").isEmpty())
        assertEquals(1, s.getInt("bookingPosts"))
        assertEquals(1, s.getInt("callbackPosts"))
        assertTranscriptSaved("Payment completion observed.")
        assertNoSecretsOnDisk()
    }

    @Test
    fun wlpgPaymentFailureIsNotRecorded() {
        post("/__mock/config", """{"mode":"open","paymentOutcome":"failure"}""")
        loginThroughTheUi()
        post("/__mock/config", """{"releaseInSeconds":25}""")
        val before = startRunThroughTheUi()
        waitForMock(240_000, "checkout page request") { it.getInt("checkoutHits") >= 1 }
        waitForMock(60_000, "status poll and callback post") {
            it.getInt("statusPolls") >= 1 && it.getInt("callbackPosts") == 1
        }
        Thread.sleep(3_000) // time for any (wrong) evidence to reach the engine
        assertFalse(graph.controller.state.value.lines.any { it.contains("Payment completion observed.") })
        graph.checkoutBridge.close()
        waitForRunEnd(before)
        waitForRunEndHooks()
        val s = mock()
        assertTrue(graph.controller.state.value.lines.any { it.startsWith("Payment completion was not observed.") })
        assertFalse(graph.controller.state.value.lines.any { it.contains("Payment completion observed.") })
        assertTrue("booked never recorded", strings(s, "bookedCalls").isEmpty())
        assertEquals("username released", listOf(USER), strings(s, "unlockCalls"))
        assertEquals(1, s.getInt("bookingPosts"))
        assertTranscriptSaved("Payment completion was not observed.")
        assertNoSecretsOnDisk()
    }

    @Test
    fun hdfcRazorpayCompletionIsRecorded() {
        post("/__mock/config", """{"mode":"open","gateway":"HDFC"}""")
        loginThroughTheUi()
        post("/__mock/config", """{"releaseInSeconds":25}""")
        rule.onAllNodesWithText("UNION").onFirst().performClick() // bank picker
        rule.onNodeWithText("HDFC").performClick()
        val before = startRunThroughTheUi()
        waitForMock(240_000, "Razorpay order details") { it.getInt("razorpayDetailsPosts") >= 1 }
        val deadline = System.currentTimeMillis() + 120_000
        while (CheckoutSession.current?.razorpay != true) {
            check(System.currentTimeMillis() < deadline) { "Razorpay checkout request never appeared" }
            Thread.sleep(250)
        }
        // What the Razorpay handler would deliver after a payment.
        CheckoutSession.current?.done?.complete(
            """{"razorpay_payment_id":"pay_E2E","razorpay_order_id":"order_E2E","razorpay_signature":"sig_E2E"}""",
        )
        waitForLine(60_000, "Payment completion observed.")
        waitForMock(30_000, "booked recorded") { it.getJSONArray("bookedCalls").length() >= 1 }
        waitForRunEnd(before)
        rule.waitUntil(30_000) { rule.onAllNodesWithText("Finished (exit 0)").fetchSemanticsNodes().isNotEmpty() }
        waitForMock(30_000, "Login Details row") { it.getJSONArray("loginDetails").length() >= 1 }
        Thread.sleep(2_000)
        val s = mock()
        assertEquals(listOf(USER), strings(s, "bookedCalls"))
        assertTrue(strings(s, "unlockCalls").isEmpty())
        assertEquals(1, s.getInt("bookingPosts"))
        assertEquals(1, s.getInt("razorpayDetailsPosts"))
        assertEquals("finalize POSTed once", 1, s.getInt("razorpayFinalizePosts"))
        assertFalse("WLPG path not used", s.getJSONObject("counts").has("POST /wlpgpayment/iciciPaymentDetails"))
        assertTranscriptSaved("Payment completion observed.")
        assertFalse(graph.controller.state.value.lines.any { it.contains("sig_E2E") })
        assertNoSecretsOnDisk()
    }

    private fun waitForLine(timeoutMs: Long, text: String) {
        val end = System.currentTimeMillis() + timeoutMs
        while (System.currentTimeMillis() < end) {
            if (graph.controller.state.value.lines.any { it.contains(text) }) return
            Thread.sleep(250)
        }
        throw AssertionError("timed out waiting for transcript line: $text")
    }
}

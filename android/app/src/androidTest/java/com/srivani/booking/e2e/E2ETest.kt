package com.srivani.booking.e2e

import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.assertTextEquals
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.text.AnnotatedString
import androidx.test.platform.app.InstrumentationRegistry
import com.srivani.booking.App
import com.srivani.booking.MainActivity
import com.srivani.booking.data.AppSettings
import kotlinx.coroutines.runBlocking
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import java.io.File
import java.net.HttpURLConnection
import java.net.URL

/**
 * End to end against the loopback mock (android/mock-server/mock_server.py), driven through the real UI.
 *
 * Run it with android/scripts/e2e.sh, which starts the mock, `adb reverse`s its port and writes the
 * origin to `<noBackupFilesDir>/mock-origin.txt` (read by debug builds only). Without that file the
 * tests are skipped, so a plain `connectedDebugAndroidTest` never needs a mock and never touches the
 * network. All endpoints (TTD, Sheets, both Apps Script web apps) point at the mock.
 */
@OptIn(ExperimentalTestApi::class)
class E2ETest : E2EBase() {
    @Test
    fun pilgrimsAndUpiAreShownAndTicketsAreAutomatic() {
        openTab("Run")
        rule.waitUntil(60_000) { rule.onAllNodesWithText("1 · 1 (auto)").fetchSemanticsNodes().isNotEmpty() }
        rule.onNodeWithTag("upi-value").assertTextEquals("***@okbank")
        openTab("Pilgrims")
        rule.onNodeWithText("30 · M · Aadhaar ********9012").assertExists()
        // Show Aadhaar / Show UPI are Settings now.
        runBlocking { graph.settingsRepo.save(graph.settingsRepo.current().copy(showAadhaar = true, showUpi = true)) }
        rule.waitUntil(10_000) { rule.onAllNodesWithText("30 · M · Aadhaar 123456789012").fetchSemanticsNodes().isNotEmpty() }
        openTab("Run")
        rule.onNodeWithTag("upi-value").assertTextEquals("e2e@okbank")
        assertEquals(0, mock().getJSONArray("loginDetails").length())
    }
    @Test
    fun soldOutQuotaBookingIsRejectedOnceWithoutPayment() {
        // The engine warns on a sold-out summary and still races (stop_when_sold_out is not set);
        // the mock then rejects the single booking POST the way TTD does ("Quota exceeded").
        post("/__mock/config", """{"mode":"soldout"}""")
        loginThroughTheUi()
        var s = mock()
        assertEquals("lock before login", listOf(USER), strings(s, "lockCalls"))
        assertTrue("login reached TTD with the sheet password", s.getBoolean("authPasswordOk"))
        assertNotNull("session kept in the encrypted store", graph.storage.readSession())

        startRunThroughTheUiAndWait()
        rule.waitUntil(30_000) { rule.onAllNodesWithText("exit 2").fetchSemanticsNodes().isNotEmpty() }
        waitForRunEndHooks()

        s = mock()
        assertEquals("one booking POST, never retried", 1, s.getInt("bookingPosts"))
        assertFalse("no payment initiated", s.getJSONObject("counts").has("POST /wlpgpayment/iciciPaymentDetails"))
        assertEquals(0, s.getInt("checkoutHits"))
        assertEquals("username released at run end", listOf(USER), strings(s, "unlockCalls"))
        val rows = s.getJSONArray("loginDetails")
        assertEquals("one Login Details row per run", 1, rows.length())
        assertEquals(USER, rows.getJSONObject(0).getString("username"))
        assertTrue(rows.getJSONObject(0).getBoolean("passwordOk"))
        val lines = graph.controller.state.value.lines
        assertTrue(lines.any { it.contains("sold out") })
        assertTrue(lines.any { it.startsWith("STOPPED:") && it.contains("TTD rejected the booking") })
        assertTranscriptSaved("TTD rejected the booking")
        assertTrue(graph.controller.state.value.summary.result.title.isNotBlank())
        rule.onNodeWithTag("result-banner").assertExists()
        rule.onAllNodesWithText("Stopped at checkpoint", substring = true).onFirst().assertExists()
        // The booking POST was rejected: checkpoint 6 (Book) failed after 1-5 were done.
        for (n in 1..5) assertCheckpoint(n, "done")
        assertCheckpoint(6, "failed")
        assertNoSecretsOnDisk()
    }

    @Test
    fun fullBookingRacesContinuePostsOnceAndOpensCheckoutWithAuthHeader() {
        post("/__mock/config", """{"mode":"open"}""")
        loginThroughTheUi()

        // Short countdown: the quota opens a few seconds after Start (engine prep takes ~3 s).
        post("/__mock/config", """{"mode":"open","releaseInSeconds":25}""")
        val before = startRunThroughTheUi()

        // The WLPG page is requested by the WebView with the auth header on the first request.
        waitForMock(240_000, "checkout page request") { it.getInt("checkoutHits") >= 1 }
        var s = mock()
        assertTrue("ttd-auth-token header reached the checkout URL", s.getBoolean("checkoutTokenOk"))
        assertTrue("x-payment-nonce header reached the checkout URL", s.getBoolean("checkoutNonceOk"))
        assertEquals("exactly one booking POST", 1, s.getInt("bookingPosts"))
        assertTrue("/dms/continue was raced", s.getInt("continuePosts") >= 1)

        // Closing the checkout screen ends the engine's hand-off.
        graph.checkoutBridge.close()
        waitForRunEnd(before)
        rule.waitUntil(30_000) { rule.onAllNodesWithText("exit 0").fetchSemanticsNodes().isNotEmpty() }
        waitForRunEndHooks()

        s = mock()
        assertEquals("booking POST at most once per run", 1, s.getInt("bookingPosts"))
        assertEquals("one initiate-payment redirect", 1, s.getJSONObject("counts").getInt("POST /wlpgpayment/iciciPaymentDetails"))
        val lines = graph.controller.state.value.lines
        assertTrue(lines.any { it == "BOOKING RESPONSE (srivani-response):" })
        assertTrue(lines.any { it.contains("\"orderId\": \"ORD-E2E-1\"") })
        assertTrue(lines.any { it.startsWith("Payment completion was not observed.") })
        assertTrue("race announced", lines.any { it.contains("Racing 2 concurrent /dms/continue") })

        // Run Status / Result on screen.
        val summary = graph.controller.state.value.summary
        assertEquals("ORD-E2E-1", summary.orderId)
        rule.onNodeWithText("ORD-E2E-1").assertExists()
        assertTrue(summary.result.title.isNotBlank())
        rule.onAllNodesWithText(summary.result.title, substring = true).onFirst().assertExists()
        // Checkpoints 1-6 done (Book sent once); payment was not observed, so 7 is not done.
        for (n in 1..6) assertCheckpoint(n, "done")
        rule.onNodeWithTag("checkpoint-7").assert(
            SemanticsMatcher("not done") { it.config.getOrElseNullable(SemanticsProperties.StateDescription) { null } != "done" },
        )

        // Run end: one Login Details row, username released (no confirmed payment), transcript saved.
        assertEquals(1, s.getJSONArray("loginDetails").length())
        assertEquals("1", s.getJSONArray("loginDetails").getJSONObject(0).getString("tickets"))
        assertEquals(listOf(USER), strings(s, "unlockCalls"))
        assertTranscriptSaved("BOOKING RESPONSE (srivani-response):")
        assertNoSecretsOnDisk()
    }
}

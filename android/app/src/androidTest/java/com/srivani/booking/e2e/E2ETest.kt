package com.srivani.booking.e2e

import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isToggleable
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onFirst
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
class E2ETest {
    @get:Rule
    val rule = createAndroidComposeRule<MainActivity>()

    private val ctx = InstrumentationRegistry.getInstrumentation().targetContext
    private val graph get() = (ctx.applicationContext as App).graph
    private lateinit var origin: String

    @Before
    fun setUp() {
        val file = File(ctx.noBackupFilesDir, "mock-origin.txt")
        assumeTrue("mock-origin.txt missing: run android/scripts/e2e.sh", file.isFile)
        origin = file.readText().trim()
        post("/__mock/reset", "{}")
        runBlocking {
            graph.settingsRepo.save(
                AppSettings(
                    sheetDoc = DOC,
                    tabs = mapOf("A1" to 0L),
                    webapp = "$origin/apps/usernames",
                    loginDetailsWebapp = "$origin/apps/login-details",
                    continueRaceCount = 2,
                    continueLeadMs = 0,
                    quotaRefreshSeconds = 120,
                ),
            )
        }
        runBlocking { graph.controller.logout() }
    }

    @After
    fun tearDown() {
        if (!::origin.isInitialized) return
        runCatching { graph.checkoutBridge.close() }
        runBlocking {
            runCatching { if (graph.controller.isRunning) graph.controller.stop() }
            runCatching { graph.controller.awaitIdle() }
            runCatching { graph.controller.logout() }
            runCatching { graph.controller.unlock() }
        }
    }

    @Test
    fun pilgrimsAndUpiAreShownAndTicketsAreAutomatic() {
        rule.waitUntil(60_000) { rule.onAllNodesWithText("Tickets: 1").fetchSemanticsNodes().isNotEmpty() }
        rule.onNodeWithText("E2E Pilgrim · 30 · M · Aadhaar ********9012").assertExists()
        rule.onNodeWithText("UPI: ***@okbank").assertExists()
        rule.onAllNodes(isToggleable())[2].performClick() // Show Aadhaar numbers (after Show UPI and Skip NTP)
        rule.onNodeWithText("E2E Pilgrim · 30 · M · Aadhaar 123456789012").assertExists()
        rule.onAllNodes(isToggleable())[0].performClick() // Show UPI
        rule.onNodeWithText("UPI: e2e@okbank").assertExists()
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
        rule.waitUntil(30_000) { rule.onAllNodesWithText("Finished (exit 2)").fetchSemanticsNodes().isNotEmpty() }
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
        val title = graph.controller.state.value.summary.result.title
        assertTrue(title.isNotBlank())
        rule.onAllNodesWithText(title).onFirst().assertExists()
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
        rule.waitUntil(30_000) { rule.onAllNodesWithText("Finished (exit 0)").fetchSemanticsNodes().isNotEmpty() }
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
        rule.onNodeWithText("Order: ORD-E2E-1").assertExists()
        assertTrue(summary.result.title.isNotBlank())
        rule.onAllNodesWithText(summary.result.title).onFirst().assertExists()

        // Run end: one Login Details row, username released (no confirmed payment), transcript saved.
        assertEquals(1, s.getJSONArray("loginDetails").length())
        assertEquals("1", s.getJSONArray("loginDetails").getJSONObject(0).getString("tickets"))
        assertEquals(listOf(USER), strings(s, "unlockCalls"))
        assertTranscriptSaved("BOOKING RESPONSE (srivani-response):")
        assertNoSecretsOnDisk()
    }

    // ---- UI steps

    private fun loginThroughTheUi() {
        setText("Username", USER)
        // Tickets come from the pilgrim count of the tab (one sheet row in the mock).
        rule.waitUntil(60_000) { rule.onAllNodesWithText("Tickets: 1").fetchSemanticsNodes().isNotEmpty() }
        rule.onNodeWithText("Log in").performClick()
        rule.waitUntil(240_000) { rule.onAllNodesWithText("Logged in as $USER").fetchSemanticsNodes().isNotEmpty() }
    }

    /** Sets a text field through its semantics action, so no soft keyboard is shown (it crashes headless emulators). */
    private fun setText(label: String, value: String) {
        rule.onNode(hasSetTextAction() and hasText(label)).performSemanticsAction(SemanticsActions.SetText) {
            it(AnnotatedString(value))
        }
    }

    /** Clicks Start and returns the runId it replaced (login also bumps it, so read it here). */
    private fun startRunThroughTheUi(): Int {
        val before = graph.controller.state.value.runId
        rule.onNodeWithText("Start").performClick()
        rule.waitUntil(60_000) { graph.controller.state.value.runId > before }
        return before
    }

    private fun waitForRunEnd(before: Int) {
        rule.waitUntil(240_000) { graph.controller.state.value.let { it.runId > before && it.finished } }
    }

    private fun startRunThroughTheUiAndWait() = waitForRunEnd(startRunThroughTheUi())

    /** The Login Details row and the unlock are fire-and-forget after the run ends; wait for both. */
    private fun waitForRunEndHooks() = waitForMock(30_000, "run-end Login Details row and unlock") {
        it.getJSONArray("loginDetails").length() >= 1 && it.getJSONArray("unlockCalls").length() >= 1
    }

    // ---- assertions

    private fun assertTranscriptSaved(expectedLine: String) {
        val runs = graph.runLogs.list()
        assertTrue("a transcript was saved", runs.isNotEmpty())
        val text = graph.runLogs.read(runs.first().name).orEmpty()
        assertTrue("transcript holds $expectedLine", text.contains(expectedLine))
        assertFalse(text.contains(PASSWORD))
        assertFalse(text.contains(TOKEN))
    }

    /** No password or TTD token in any file of the app's private storage (the session lives in ttd_secure, encrypted). */
    private fun assertNoSecretsOnDisk() {
        val roots = listOfNotNull(ctx.filesDir, ctx.noBackupFilesDir, ctx.cacheDir, File(ctx.applicationInfo.dataDir))
        val seen = HashSet<String>()
        var scanned = 0
        for (root in roots) {
            root.walkTopDown().filter { it.isFile && it.length() < 20_000_000 }.forEach { f ->
                if (!seen.add(f.canonicalPath)) return@forEach
                scanned++
                val bytes = f.readBytes()
                val text = String(bytes, Charsets.ISO_8859_1)
                assertFalse("password found in ${f.path}", text.contains(PASSWORD))
                assertFalse("token found in ${f.path}", text.contains(TOKEN))
            }
        }
        assertTrue("scanned app files", scanned > 0)
    }

    // ---- mock HTTP

    private fun mock(): JSONObject = JSONObject(http("GET", "/__mock/state", null))

    private fun waitForMock(timeoutMs: Long, what: String, cond: (JSONObject) -> Boolean) {
        val end = System.currentTimeMillis() + timeoutMs
        while (System.currentTimeMillis() < end) {
            if (cond(mock())) return
            Thread.sleep(250)
        }
        throw AssertionError("timed out waiting for $what")
    }

    private fun post(path: String, body: String) = http("POST", path, body)

    private fun http(method: String, path: String, body: String?): String {
        val c = URL(origin + path).openConnection() as HttpURLConnection
        try {
            c.requestMethod = method
            c.connectTimeout = 5000
            c.readTimeout = 10000
            if (body != null) {
                c.doOutput = true
                c.outputStream.use { it.write(body.toByteArray()) }
            }
            return c.inputStream.bufferedReader().use { it.readText() }
        } finally {
            c.disconnect()
        }
    }

    private fun strings(o: JSONObject, key: String): List<String> =
        o.getJSONArray(key).let { a -> (0 until a.length()).map { a.getString(it) } }

    private companion object {
        const val USER = "e2e.user@example.com"
        const val PASSWORD = "e2e-secret-pw"
        const val TOKEN = "e2e-token-0123456789"
        const val DOC = "E2EDOC"
    }
}

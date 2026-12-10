package com.srivani.booking.e2e

import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertTextEquals
import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onFirst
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
 * Shared setup and helpers for the e2e tests. End to end against the loopback mock (android/mock-server/mock_server.py), driven through the real UI.
 *
 * Run it with android/scripts/e2e.sh, which starts the mock, `adb reverse`s its port and writes the
 * origin to `<noBackupFilesDir>/mock-origin.txt` (read by debug builds only). Without that file the
 * tests are skipped, so a plain `connectedDebugAndroidTest` never needs a mock and never touches the
 * network. All endpoints (TTD, Sheets, both Apps Script web apps) point at the mock.
 */
@OptIn(ExperimentalTestApi::class)
open class E2EBase {
    @get:Rule
    val rule = createAndroidComposeRule<MainActivity>()

    protected val ctx = InstrumentationRegistry.getInstrumentation().targetContext
    protected val graph get() = (ctx.applicationContext as App).graph
    protected lateinit var origin: String

    @Before
    fun setUp() {
        val file = File(ctx.noBackupFilesDir, "mock-origin.txt")
        assumeTrue("mock-origin.txt missing: run android/scripts/e2e.sh", file.isFile)
        origin = file.readText().trim()
        post("/__mock/reset", "{}")
        runBlocking {
            // A schedule left by an earlier test must not fire into this one.
            graph.scheduler.cancel()
            graph.controller.cancelScheduled()
            graph.settingsRepo.save(
                configure(
                    AppSettings(
                        sheetDoc = DOC,
                        tabs = mapOf("A1" to 0L),
                        webapp = "$origin/apps/usernames",
                        loginDetailsWebapp = "$origin/apps/login-details",
                        continueRaceCount = 2,
                        continueLeadMs = 0,
                        quotaRefreshSeconds = 120,
                    ),
                ),
            )
        }
        runBlocking { graph.controller.logout() }
    }
    /** Hook for tests that need more settings than the common ones. */
    protected open fun configure(base: AppSettings): AppSettings = base

    @After
    fun tearDown() {
        if (!::origin.isInitialized) return
        runCatching { graph.checkoutBridge.close() }
        runBlocking {
            runCatching { graph.scheduler.cancel() }
            runCatching { graph.controller.cancelScheduled() }
            runCatching { if (graph.controller.isRunning) graph.controller.stop() }
            runCatching { graph.controller.awaitIdle() }
            runCatching { graph.controller.logout() }
            runCatching { graph.controller.unlock() }
        }
    }

    // ---- UI steps

    protected fun openTab(label: String) {
        rule.onNodeWithTag("nav-$label").performClick()
        rule.waitForIdle()
        // The result view of a run that an earlier test finished stays until "New booking" dismisses it.
        if (label == "Run" && rule.onAllNodesWithText("New booking").fetchSemanticsNodes().isNotEmpty()) {
            // It sits below the fold, so click through semantics rather than a touch.
            rule.onNodeWithText("New booking").performSemanticsAction(SemanticsActions.OnClick)
            rule.waitForIdle()
        }
    }

    protected fun loginThroughTheUi() {
        openTab("Run")
        // The username picker loads the (unlocked) usernames from the mock web app when it opens.
        rule.onNodeWithTag("picker-username").performClick()
        rule.waitUntil(60_000) { rule.onAllNodesWithText(USER).fetchSemanticsNodes().isNotEmpty() }
        rule.onNodeWithText(USER).performClick()
        // Tickets come from the pilgrim count of the tab (one sheet row in the mock).
        rule.waitUntil(60_000) { rule.onAllNodesWithText("1 · 1 (auto)").fetchSemanticsNodes().isNotEmpty() }
        rule.onNodeWithTag("ttd-toggle").assertTextEquals("Login")
        rule.onNodeWithTag("ttd-toggle").performClick()
        rule.waitUntil(240_000) { rule.onAllNodesWithText("Logged in · userId", substring = true).fetchSemanticsNodes().isNotEmpty() }
        // One button: it turns into Logout once logged in.
        rule.onNodeWithTag("ttd-toggle").assertTextEquals("Logout")
    }

    /** Sets a text field through its semantics action, so no soft keyboard is shown (it crashes headless emulators). */
    protected fun setText(label: String, value: String) {
        rule.onNode(hasSetTextAction() and hasText(label)).performSemanticsAction(SemanticsActions.SetText) {
            it(AnnotatedString(value))
        }
    }

    /** Clicks Start and returns the runId it replaced (login also bumps it, so read it here). */
    protected fun startRunThroughTheUi(): Int {
        val before = graph.controller.state.value.runId
        rule.onNodeWithText("Start booking").performClick()
        rule.waitUntil(60_000) { graph.controller.state.value.runId > before }
        return before
    }

    protected fun waitForRunEnd(before: Int) {
        rule.waitUntil(240_000) { graph.controller.state.value.let { it.runId > before && it.finished } }
    }

    protected fun startRunThroughTheUiAndWait() = waitForRunEnd(startRunThroughTheUi())

    /** The Login Details row and the unlock are fire-and-forget after the run ends; wait for both. */
    protected fun waitForRunEndHooks() = waitForMock(30_000, "run-end Login Details row and unlock") {
        it.getJSONArray("loginDetails").length() >= 1 && it.getJSONArray("unlockCalls").length() >= 1
    }

    // ---- assertions
    /** Checkpoint `n` (1-7) of the Run tab timeline is in [state] (done/current/todo/failed/skipped). */
    protected fun assertCheckpoint(n: Int, state: String) {
        rule.onNodeWithTag("checkpoint-$n").assert(SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, state))
    }

    protected fun assertTranscriptSaved(expectedLine: String) {
        val runs = graph.runLogs.list()
        assertTrue("a transcript was saved", runs.isNotEmpty())
        val text = graph.runLogs.read(runs.first().name).orEmpty()
        assertTrue("transcript holds $expectedLine", text.contains(expectedLine))
        assertFalse(text.contains(PASSWORD))
        assertFalse(text.contains(TOKEN))
        assertFalse("payment checksum in the transcript", text.contains(CHECKSUM))
    }

    /** No password or TTD token in any file of the app's private storage (the session lives in ttd_secure, encrypted). */
    protected fun assertNoSecretsOnDisk() {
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

    protected fun mock(): JSONObject = JSONObject(http("GET", "/__mock/state", null))

    protected fun waitForMock(timeoutMs: Long, what: String, cond: (JSONObject) -> Boolean) {
        val end = System.currentTimeMillis() + timeoutMs
        while (System.currentTimeMillis() < end) {
            if (cond(mock())) return
            Thread.sleep(250)
        }
        throw AssertionError("timed out waiting for $what")
    }

    protected fun post(path: String, body: String) = http("POST", path, body)

    protected fun http(method: String, path: String, body: String?): String {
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

    protected fun strings(o: JSONObject, key: String): List<String> =
        o.getJSONArray(key).let { a -> (0 until a.length()).map { a.getString(it) } }

    companion object {
        const val USER = "e2e.user@example.com"
        const val PASSWORD = "e2e-secret-pw"
        const val TOKEN = "e2e-token-0123456789"
        const val DOC = "E2EDOC"
        const val CHECKSUM = "chk-E2E-CHECKSUM-0001"
    }
}

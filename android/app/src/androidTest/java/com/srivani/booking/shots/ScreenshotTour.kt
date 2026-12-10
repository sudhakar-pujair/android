package com.srivani.booking.shots
import android.graphics.Bitmap
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performSemanticsAction
import androidx.test.platform.app.InstrumentationRegistry
import com.srivani.booking.data.AppSettings
import com.srivani.booking.data.ThemeMode
import com.srivani.booking.e2e.E2EBase
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Test
import java.io.File
/**
 * Walks every screen of the app against the loopback mock and saves a full-screen device screenshot
 * (UiAutomation, the same frame buffer as `adb exec-out screencap`) of each to
 * `<externalFilesDir>/shots/<name>.png`. Not part of the e2e suite; run it with
 * `E2E_TEST=com.srivani.booking.shots.ScreenshotTour E2E_SHOTS_DIR=docs/screenshots bash scripts/e2e.sh`,
 * which pulls the files before it stops the emulator. Skipped without `mock-origin.txt` like the e2e tests.
 */
@OptIn(ExperimentalTestApi::class)
class ScreenshotTour : E2EBase() {
    override fun configure(base: AppSettings) = base.copy(
        scheduleThresholdSeconds = 20, scheduleLeadSeconds = 15, scheduleKeepAliveSeconds = 10,
    )
    private val dir by lazy { File(ctx.getExternalFilesDir(null), "shots").apply { deleteRecursively(); mkdirs() } }
    private fun shot(name: String) {
        rule.waitForIdle()
        Thread.sleep(700)
        val bmp: Bitmap = InstrumentationRegistry.getInstrumentation().uiAutomation.takeScreenshot()
        File(dir, "$name.png").outputStream().use { bmp.compress(Bitmap.CompressFormat.PNG, 100, it) }
    }
    private fun click(tag: String) = rule.onNodeWithTag(tag).performSemanticsAction(SemanticsActions.OnClick)
    private fun clickText(text: String) = rule.onNodeWithText(text).performSemanticsAction(SemanticsActions.OnClick)
    private fun has(text: String, substring: Boolean = false) =
        rule.onAllNodesWithText(text, substring = substring).fetchSemanticsNodes().isNotEmpty()
    /** Login again when a cancel or a run end released the session. */
    private fun ensureLoggedIn() {
        openTab("Run")
        if (!has("Logged in · userId", substring = true)) {
            click("ttd-toggle")
            rule.waitUntil(240_000) { has("Logged in · userId", substring = true) }
        }
    }
    private fun waitForResult() = rule.waitUntil(240_000) { has("New booking") }
    @Test
    fun captureEveryScreen() {
        // Overview before any run, then the Run tab logged out and logged in.
        post("/__mock/config", """{"mode":"open"}""")
        shot("01-overview-empty")
        openTab("Run")
        rule.waitUntil(60_000) { has("1 · 1 (auto)") }
        shot("02a-run-logged-out")
        loginThroughTheUi()
        shot("02-run-start")
        // Scheduled: the release is past the (shortened) threshold.
        post("/__mock/config", """{"mode":"open","releaseInSeconds":600}""")
        clickText("Start booking")
        rule.waitUntil(120_000) { has("Scheduled start at", substring = true) }
        shot("03-run-scheduled")
        clickText("Cancel ✕")
        rule.waitUntil(60_000) { graph.scheduleStore.read() == null }
        // Failed: sold-out quota, TTD rejects the single booking POST.
        post("/__mock/config", """{"mode":"soldout"}""")
        ensureLoggedIn()
        val failedBefore = startRunThroughTheUi()
        waitForRunEnd(failedBefore)
        waitForResult()
        shot("06-run-failed")
        clickText("New booking")
        // Success: open quota, WLPG payment completes in the WebView.
        post("/__mock/config", """{"mode":"open","paymentOutcome":"success"}""")
        ensureLoggedIn()
        post("/__mock/config", """{"releaseInSeconds":25}""")
        val before = startRunThroughTheUi()
        rule.waitUntil(60_000) { has("Stop run") }
        Thread.sleep(8_000)
        shot("04-run-live")
        waitForMock(240_000, "checkout page request") { it.getInt("checkoutHits") >= 1 }
        Thread.sleep(3_000)
        shot("05-checkout")
        waitForMock(60_000, "acknowledgement page") { it.getJSONObject("counts").optInt("GET /index.html") >= 1 }
        Thread.sleep(2_000)
        graph.checkoutBridge.close()
        waitForRunEnd(before)
        waitForResult()
        shot("07-run-success")
        waitForRunEndHooks()
        assertEquals("one booking POST per run", 2, mock().getInt("bookingPosts"))
        clickText("New booking")
        // The other screens, with the two runs in History.
        openTab("Overview")
        shot("08-overview")
        click("open-account")
        shot("09-account")
        click("back-overview")
        click("open-quota")
        shot("10-quota")
        click("back-overview")
        openTab("Pilgrims")
        shot("11-pilgrims")
        openTab("History")
        val first = graph.runLogs.list().first().name
        rule.waitUntil(30_000) { rule.onAllNodesWithTag("run-$first").fetchSemanticsNodes().isNotEmpty() }
        shot("12-history")
        click("run-$first")
        rule.waitUntil(30_000) { rule.onAllNodesWithTag("log-back").fetchSemanticsNodes().isNotEmpty() }
        shot("13-log-view")
        click("log-back")
        openTab("Settings")
        shot("14-settings")
        // Dark variant.
        runBlocking { graph.settingsRepo.setTheme(ThemeMode.DARK) }
        rule.waitForIdle()
        shot("15-settings-dark")
        openTab("Overview")
        shot("16-overview-dark")
        openTab("Run")
        shot("17-run-dark")
        openTab("History")
        shot("18-history-dark")
        runBlocking { graph.settingsRepo.setTheme(ThemeMode.SYSTEM) }
    }
}

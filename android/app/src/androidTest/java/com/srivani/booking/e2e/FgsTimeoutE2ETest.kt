package com.srivani.booking.e2e

import android.os.ParcelFileDescriptor
import androidx.compose.ui.test.ExperimentalTestApi
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Android 15 dataSync timeout: the emulator's `data_sync_fgs_timeout_duration` is lowered to 20 s so
 * [com.srivani.booking.service.RunService.onTimeout] fires during the countdown, before any booking POST.
 * The app is sent to the background first (the budget only counts there). The policy then stops the run like the Stop button (exit 130, username released).
 */
@OptIn(ExperimentalTestApi::class)
class FgsTimeoutE2ETest : E2EBase() {
    private fun shell(cmd: String): String {
        val pfd = InstrumentationRegistry.getInstrumentation().uiAutomation.executeShellCommand(cmd)
        return ParcelFileDescriptor.AutoCloseInputStream(pfd).bufferedReader().use { it.readText() }
    }

    @Test
    fun dataSyncTimeoutBeforeTheBookingPostStopsTheRun() {
        post("/__mock/config", """{"mode":"open"}""")
        loginThroughTheUi()
        // The run service started for the login has ended; the timeout applies to the run's service.
        shell("device_config put activity_manager data_sync_fgs_timeout_duration 20000")
        try {
            post("/__mock/config", """{"mode":"open","releaseInSeconds":180}""")
            val before = startRunThroughTheUi()
            // The dataSync budget only counts while the app is not on top: send it to the background.
            shell("input keyevent KEYCODE_HOME")
            rule.waitUntil(120_000) { graph.controller.state.value.let { it.runId > before && it.finished } }
            val st = graph.controller.state.value
            assertEquals("stopped like the Stop button", 130, st.exitCode)
            assertFalse(st.bookingPostSent)
            waitForMock(30_000, "username released") { it.getJSONArray("unlockCalls").length() >= 1 }
            val s = mock()
            assertEquals("no booking POST", 0, s.getInt("bookingPosts"))
            assertEquals(0, s.getInt("continuePosts"))
            assertTrue(
                "timeout notification posted",
                shell("dumpsys notification --noredact").contains("6-hour limit for background data sync was reached"),
            )
        } finally {
            shell("device_config delete activity_manager data_sync_fgs_timeout_duration")
        }
    }
}

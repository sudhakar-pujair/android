package com.srivani.booking.e2e

import android.app.AlarmManager
import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isEnabled
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.test.platform.app.InstrumentationRegistry
import com.srivani.booking.data.AppSettings
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Scheduled start with shortened timings: threshold 20 s, lead 15 s, keep-alive every 10 s. The e2e.sh
 * script allows SCHEDULE_EXACT_ALARM with `appops` after the install.
 */
@OptIn(ExperimentalTestApi::class)
class ScheduledStartE2ETest : E2EBase() {
    override fun configure(base: AppSettings) = base.copy(
        scheduleThresholdSeconds = 20, scheduleLeadSeconds = 15, scheduleKeepAliveSeconds = 10,
    )

    private val alarms get() = ctx.getSystemService(AlarmManager::class.java)

    private fun summaryPosts() = mock().getJSONObject("counts").optInt("POST /dms/darshansummarySrivaniCurrentDay")

    private fun shell(cmd: String): String {
        val pfd = InstrumentationRegistry.getInstrumentation().uiAutomation.executeShellCommand(cmd)
        return android.os.ParcelFileDescriptor.AutoCloseInputStream(pfd).bufferedReader().use { it.readText() }
    }

    private fun waitForScheduledCard() {
        rule.waitUntil(120_000) { rule.onAllNodesWithText("Scheduled start at", substring = true).fetchSemanticsNodes().isNotEmpty() }
    }

    @Test
    fun scheduledStartWaitsKeepsSessionAliveThenRunsOnce() {
        post("/__mock/config", """{"mode":"open"}""")
        loginThroughTheUi()
        post("/__mock/config", """{"mode":"open","releaseInSeconds":75}""")
        val runIdBefore = graph.controller.state.value.runId
        rule.onNodeWithText("Start").performClick()
        waitForScheduledCard()
        val s = graph.scheduleStore.read()
        assertNotNull("schedule persisted", s)
        assertEquals("fires lead seconds before the release", 15_000L, s!!.releaseEpochMs - s.fireAtMs)
        val alarm = alarms.nextAlarmClock
        assertNotNull("exact alarm clock armed", alarm)
        assertEquals(s.fireAtMs, alarm!!.triggerTime)
        // Nothing runs while waiting: no engine run, no run service, no booking.
        assertEquals(runIdBefore, graph.controller.state.value.runId)
        assertFalse(graph.controller.isRunning)
        assertFalse("no RunService while waiting", shell("dumpsys activity services com.srivani.booking").contains("RunService"))
        assertEquals(0, mock().getInt("bookingPosts"))
        rule.onNodeWithText("Cancel scheduled start").assertExists()
        // The alarm-driven keep-alive pings TTD while waiting.
        val pings = summaryPosts()
        waitForMock(30_000, "alarm-driven keep-alive ping") { it.getJSONObject("counts").optInt("POST /dms/darshansummarySrivaniCurrentDay") > pings }
        assertTrue("still waiting when the keep-alive ran", System.currentTimeMillis() < s.fireAtMs)
        assertEquals(0, mock().getInt("bookingPosts"))
        // The alarm starts the run by itself.
        rule.waitUntil(120_000) { graph.controller.state.value.runId > runIdBefore }
        assertNull("schedule cleared when it fires", graph.scheduleStore.read())
        waitForMock(240_000, "checkout page request") { it.getInt("checkoutHits") >= 1 }
        assertEquals("exactly one booking POST", 1, mock().getInt("bookingPosts"))
        graph.checkoutBridge.close()
        waitForRunEnd(runIdBefore)
        rule.waitUntil(30_000) { rule.onAllNodesWithText("Finished (exit 0)").fetchSemanticsNodes().isNotEmpty() }
        waitForRunEndHooks()
        assertEquals("booking POST at most once per run", 1, mock().getInt("bookingPosts"))
        assertNull(graph.scheduleStore.read())
        assertNull("no alarm left", alarms.nextAlarmClock)
        assertTrue(rule.onAllNodesWithText("Scheduled start at", substring = true).fetchSemanticsNodes().isEmpty())
        assertNoSecretsOnDisk()
    }

    @Test
    fun cancelScheduledStartNeverRuns() {
        post("/__mock/config", """{"mode":"open"}""")
        loginThroughTheUi()
        post("/__mock/config", """{"mode":"open","releaseInSeconds":60}""")
        val runIdBefore = graph.controller.state.value.runId
        rule.onNodeWithText("Start").performClick()
        waitForScheduledCard()
        val fireAt = graph.scheduleStore.read()!!.fireAtMs
        assertNotNull(alarms.nextAlarmClock)
        // The button is disabled while Start is still arming the alarms.
        rule.waitUntil(30_000) { rule.onAllNodes(hasText("Cancel scheduled start") and isEnabled()).fetchSemanticsNodes().isNotEmpty() }
        // The card sits below the fold of the scrolling Run screen: scroll it into view before the click.
        rule.onNodeWithText("Cancel scheduled start").performScrollTo().performClick()
        rule.waitUntil(30_000) { rule.onAllNodesWithText("Scheduled start at", substring = true).fetchSemanticsNodes().isEmpty() }
        assertNull("alarm cleared", alarms.nextAlarmClock)
        assertNull("schedule cleared", graph.scheduleStore.read())
        waitForMock(30_000, "username unlocked") { it.getJSONArray("unlockCalls").length() >= 1 }
        assertEquals(listOf(USER), strings(mock(), "unlockCalls"))
        // Wait past the fire time: nothing starts.
        while (System.currentTimeMillis() < fireAt + 8_000) Thread.sleep(500)
        assertEquals(runIdBefore, graph.controller.state.value.runId)
        assertFalse(graph.controller.isRunning)
        assertEquals(0, mock().getInt("bookingPosts"))
        assertEquals(0, mock().getInt("continuePosts"))
    }

    @Test
    fun nearReleaseStartsImmediately() {
        post("/__mock/config", """{"mode":"open"}""")
        loginThroughTheUi()
        post("/__mock/config", """{"mode":"open","releaseInSeconds":14}""")
        val before = startRunThroughTheUi()
        assertNull("no schedule for a near release", graph.scheduleStore.read())
        assertNull(alarms.nextAlarmClock)
        assertTrue(rule.onAllNodesWithText("Scheduled start at", substring = true).fetchSemanticsNodes().isEmpty())
        waitForMock(240_000, "checkout page request") { it.getInt("checkoutHits") >= 1 }
        graph.checkoutBridge.close()
        waitForRunEnd(before)
        waitForRunEndHooks()
        assertEquals(1, mock().getInt("bookingPosts"))
    }
}

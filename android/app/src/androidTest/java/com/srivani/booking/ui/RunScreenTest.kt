package com.srivani.booking.ui

import android.content.ClipboardManager
import android.content.Context
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertTextEquals
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.test.platform.app.InstrumentationRegistry
import com.srivani.booking.data.ThemeMode
import com.srivani.booking.domain.Pilgrim
import com.srivani.booking.domain.RunResult
import com.srivani.booking.domain.RunSummary
import com.srivani.booking.domain.RunUiState
import com.srivani.booking.domain.StepState
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test

class RunScreenTest {
    @get:Rule
    val rule = createComposeRule()

    private val alice = SessionView("alice", "1234567", 0L)

    private fun state(tag: String, expected: String) =
        rule.onNodeWithTag(tag).assert(SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, expected))

    @Test
    fun loggedOutShowsLoginOnlyAndStartIsDisabledWithHint() {
        var login = 0
        var logout = 0
        var start = 0
        rule.setContent {
            AppTheme(ThemeMode.LIGHT) {
                RunScreen(
                    RunFormState(username = "alice", tabs = listOf("A1"), tab = "A1"),
                    RunUiState(),
                    RunActions(onLogin = { login++ }, onLogout = { logout++ }, onStart = { start++ }),
                )
            }
        }
        rule.onNodeWithText("Not logged in").assertExists()
        rule.onNodeWithText("Logout").assertDoesNotExist()
        rule.onNodeWithText("log in first").assertExists()
        rule.onNodeWithTag("action-bar").assertIsNotEnabled()
        rule.onNodeWithTag("ttd-toggle").assertTextEquals("Login").performClick()
        assertEquals(listOf(1, 0, 0), listOf(login, logout, start))
    }

    @Test
    fun loggedInShowsLogoutOnlyAndStartFires() {
        var login = 0
        var logout = 0
        var start = 0
        rule.setContent {
            AppTheme(ThemeMode.DARK) {
                RunScreen(
                    RunFormState(username = "Alice", session = alice, tabs = listOf("A1"), tab = "A1"),
                    RunUiState(),
                    RunActions(onLogin = { login++ }, onLogout = { logout++ }, onStart = { start++ }),
                )
            }
        }
        rule.onNodeWithText("Logged in · userId 1234567").assertExists()
        rule.onNodeWithTag("ttd-toggle").assertTextEquals("Logout")
        rule.onNodeWithText("Login").assertDoesNotExist()
        rule.onNodeWithTag("action-bar").assertIsEnabled()
        rule.onNodeWithText("Start booking").performClick()
        rule.onNodeWithTag("ttd-toggle").performClick()
        assertEquals(listOf(0, 1, 1), listOf(login, logout, start))
    }

    @Test
    fun runTabHasNoRunOptions() {
        rule.setContent { AppTheme(ThemeMode.LIGHT) { RunScreen(RunFormState(), RunUiState(), RunActions()) } }
        for (t in listOf("Retry times", "Parallel Continue", "Continue lead", "Quota refresh", "Refresh before release", "Skip NTP", "Show Aadhaar")) {
            rule.onAllNodesWithText(t, substring = true).assertCountEquals(0)
        }
        rule.onNodeWithTag("section-booking").assertExists()
        rule.onNodeWithText("Pilgrims · Tickets").assertExists()
    }

    @Test
    fun upiCopyPutsTheVpaOnTheClipboardWhileTheDisplayIsMasked() {
        rule.setContent {
            AppTheme(ThemeMode.LIGHT) { RunScreen(RunFormState(upi = "asha1@okbank"), RunUiState(), RunActions()) }
        }
        rule.onNodeWithTag("upi-value").assertTextEquals("*****@okbank")
        rule.onNodeWithTag("copy-upi").performClick()
        rule.onNodeWithText("Copied").assertExists()
        val ctx = InstrumentationRegistry.getInstrumentation().targetContext
        var copied: String? = null
        rule.runOnUiThread {
            val cm = ctx.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
            copied = cm.primaryClip?.getItemAt(0)?.text?.toString()
        }
        assertEquals("asha1@okbank", copied)
    }

    @Test
    fun missingUpiIsUnavailableWithoutCopy() {
        rule.setContent { AppTheme(ThemeMode.LIGHT) { RunScreen(RunFormState(), RunUiState(), RunActions()) } }
        rule.onNodeWithTag("upi-value").assertTextEquals("unavailable")
        rule.onNodeWithTag("copy-upi").assertDoesNotExist()
    }

    @Test
    fun ticketsAreAutomaticFromThePilgrimCount() {
        val p = listOf(Pilgrim("Asha", 34, "F", "Aadhaar", "123456789012"), Pilgrim("Ravi", 40, "M", "Aadhaar", "123456789013"))
        rule.setContent { AppTheme(ThemeMode.LIGHT) { RunScreen(RunFormState(pilgrims = p), RunUiState(), RunActions()) } }
        rule.onNodeWithText("2 · 2 (auto)").assertExists()
    }

    @Test
    fun beforeAnyRunTheFirstCheckpointIsCurrentAndTheRestTodo() {
        rule.setContent { AppTheme(ThemeMode.LIGHT) { RunScreen(RunFormState(), RunUiState(), RunActions()) } }
        rule.onNodeWithText("0 / 7").assertExists()
        state("checkpoint-1", "current")
        for (n in 2..7) state("checkpoint-$n", "todo")
    }

    @Test
    fun scheduledShowsCancelBarAndTheScheduleNoteAndLocksTheForm() {
        var start = 0
        var cancel = 0
        rule.setContent {
            AppTheme(ThemeMode.LIGHT) {
                RunScreen(
                    RunFormState(
                        username = "alice", session = alice,
                        scheduled = ScheduledInfo("02:30", "03:00:00", "30 min"),
                    ),
                    RunUiState(),
                    RunActions(onStart = { start++ }, onCancelScheduled = { cancel++ }),
                )
            }
        }
        rule.onNodeWithText("Scheduled start at 02:30 (release 03:00:00 IST). The app will wake 30 min before.").assertExists()
        rule.onNodeWithText("Booking scheduled").assertExists()
        rule.onNodeWithTag("ttd-toggle").assertIsNotEnabled()
        state("checkpoint-1", "done")
        state("checkpoint-2", "done")
        state("checkpoint-4", "current")
        rule.onNodeWithText("2 / 7").assertExists()
        rule.onNodeWithText("Cancel ✕").performClick()
        assertEquals(listOf(0, 1), listOf(start, cancel))
    }

    @Test
    fun missingExactAlarmPermissionShowsThePromptAndStartNowWarning() {
        var allow = 0
        var now = 0
        rule.setContent {
            AppTheme(ThemeMode.LIGHT) {
                RunScreen(
                    RunFormState(username = "alice", session = alice, needsExactAlarm = true),
                    RunUiState(),
                    RunActions(onAllowExactAlarms = { allow++ }, onStartNow = { now++ }),
                )
            }
        }
        rule.onNodeWithText("Exact alarms are not allowed").assertExists()
        rule.onNodeWithText("Allow exact alarms").performClick()
        rule.onNodeWithText("Start now anyway").performClick()
        rule.onNodeWithText("Android stops background data sync after 6 hours per day", substring = true).assertExists()
        assertEquals(listOf(1, 1), listOf(allow, now))
    }

    @Test
    fun liveViewShowsCheckpointsLogAndStop() {
        var stop = 0
        val summary = RunSummary().also { it.start(0); it.feed("Waiting for the quota to open") }.snapshot()
        rule.setContent {
            AppTheme(ThemeMode.DARK) {
                RunScreen(
                    RunFormState(username = "alice", session = alice),
                    RunUiState(running = true, booking = true, runId = 14, lines = listOf("line one", "line two"), summary = summary),
                    RunActions(onStop = { stop++ }),
                )
            }
        }
        rule.onNodeWithText("Run #14 · live").assertExists()
        rule.onNodeWithText("line two").assertExists()
        rule.onNodeWithText("Live log", substring = true).assertExists()
        rule.onNodeWithText("Booking checkpoints", substring = true).assertExists()
        rule.onNodeWithText("Stop run").performClick()
        assertEquals(1, stop)
    }

    private fun failedAtBook(): com.srivani.booking.domain.RunSnapshot {
        fun s(id: String, status: String) = StepState(id, id, status, "")
        return RunSummary().snapshot().copy(
            running = false,
            exitCode = 2,
            steps = listOf(
                s("signin", "done"), s("account", "done"), s("quota", "done"), s("release", "done"),
                s("reserve", "done"), s("book", "failed"), s("payment", "pending"),
            ),
            result = RunResult("failed", "Booking rejected", "No payment started.", "Cannot book as quota exceeded"),
        )
    }

    @Test
    fun failedResultShowsBannerAndDoneCurrentFailedSkippedCheckpoints() {
        var newBooking = 0
        var log = 0
        rule.setContent {
            AppTheme(ThemeMode.LIGHT) {
                RunScreen(
                    RunFormState(username = "alice", session = alice),
                    RunUiState(finished = true, booking = true, exitCode = 2, runId = 13, summary = failedAtBook()),
                    RunActions(onNewBooking = { newBooking++ }, onViewLog = { log++ }),
                )
            }
        }
        rule.onNodeWithText("Run #13 · result").assertExists()
        rule.onNodeWithText("exit 2").assertExists()
        rule.onNodeWithText("✕ Stopped at checkpoint 6 · Book (sent once)").assertExists()
        rule.onNodeWithText("TTD: \"Cannot book as quota exceeded\". No payment started.").assertExists()
        rule.onNodeWithText("5 / 7").assertExists()
        for (n in 1..5) state("checkpoint-$n", "done")
        state("checkpoint-6", "failed")
        state("checkpoint-7", "skipped")
        rule.onNodeWithText("View full log").performClick()
        rule.onNodeWithText("New booking").performClick()
        assertEquals(listOf(1, 1), listOf(log, newBooking))
    }

    @Test
    fun successResultShowsBookedBanner() {
        val ok = failedAtBook().copy(
            exitCode = 0,
            steps = failedAtBook().steps.map { it.copy(status = "done") },
            result = RunResult("success", "Booked and paid", "Order ORD-1"),
        )
        rule.setContent {
            AppTheme(ThemeMode.LIGHT) {
                RunScreen(RunFormState(), RunUiState(finished = true, booking = true, exitCode = 0, summary = ok), RunActions())
            }
        }
        rule.onNodeWithText("✓ Booked and paid").assertExists()
        rule.onNodeWithText("7 / 7").assertExists()
    }

    @Test
    fun aFinishedLoginOnlyRunDoesNotShowTheResultView() {
        rule.setContent {
            AppTheme(ThemeMode.LIGHT) {
                RunScreen(RunFormState(), RunUiState(finished = true, booking = false, exitCode = 0), RunActions())
            }
        }
        rule.onNodeWithTag("section-booking").assertExists()
        rule.onNodeWithText("New booking").assertDoesNotExist()
    }

    @Test
    fun dismissedResultReturnsToTheSetupView() {
        rule.setContent {
            AppTheme(ThemeMode.LIGHT) {
                RunScreen(
                    RunFormState(dismissedRunId = 13),
                    RunUiState(finished = true, booking = true, runId = 13, exitCode = 2, summary = failedAtBook()),
                    RunActions(),
                )
            }
        }
        rule.onNodeWithTag("section-booking").assertExists()
        rule.onNodeWithText("New booking").assertDoesNotExist()
    }
}

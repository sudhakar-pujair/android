package com.srivani.booking.ui

import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.isToggleable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.performClick
import com.srivani.booking.data.ThemeMode
import com.srivani.booking.domain.Pilgrim
import com.srivani.booking.domain.RunResult
import com.srivani.booking.domain.RunSummary
import com.srivani.booking.domain.RunUiState
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test

class RunScreenTest {
    @get:Rule
    val rule = createComposeRule()

    @Test
    fun idleFormFiresLoginAndStart() {
        var login = 0
        var start = 0
        var users = 0
        rule.setContent {
            AppTheme(ThemeMode.LIGHT) {
                RunScreen(
                    RunFormState(username = "alice", tabs = listOf("A1"), tab = "A1", sessionLabel = "Logged in as alice"),
                    RunUiState(),
                    RunActions(onLogin = { login++ }, onStart = { start++ }, onLoadUsernames = { users++ }),
                )
            }
        }
        rule.onNodeWithText("Idle").assertExists()
        rule.onNodeWithText("Load usernames").performClick()
        rule.onNodeWithText("Log in").performClick()
        rule.onNodeWithText("Start").performClick()
        assertEquals(listOf(1, 1, 1), listOf(users, login, start))
    }

    @Test
    fun scheduledCardShowsTimesCancelsAndLocksTheForm() {
        var start = 0
        var cancel = 0
        rule.setContent {
            AppTheme(ThemeMode.LIGHT) {
                RunScreen(
                    RunFormState(
                        username = "alice", sessionLabel = "Logged in as alice",
                        scheduled = ScheduledInfo("02:30", "03:00:00", "30 min"),
                    ),
                    RunUiState(),
                    RunActions(onStart = { start++ }, onCancelScheduled = { cancel++ }),
                )
            }
        }
        rule.onNodeWithText("Scheduled start at 02:30 (release 03:00:00 IST). The app will wake 30 min before.").assertExists()
        rule.onNodeWithText("Start").assertIsNotEnabled()
        rule.onNodeWithText("Log out").assertIsNotEnabled()
        rule.onNodeWithText("Cancel scheduled start").performClick()
        assertEquals(listOf(0, 1), listOf(start, cancel))
    }

    @Test
    fun missingExactAlarmPermissionShowsThePromptAndStartNowWarning() {
        var allow = 0
        var now = 0
        rule.setContent {
            AppTheme(ThemeMode.LIGHT) {
                RunScreen(
                    RunFormState(username = "alice", sessionLabel = "Logged in as alice", needsExactAlarm = true),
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
    fun runningShowsStatusAndStop() {
        var stop = 0
        val summary = RunSummary().also { it.start(0); it.feed("Waiting for the quota to open") }.snapshot()
        rule.setContent {
            AppTheme(ThemeMode.DARK) {
                RunScreen(
                    RunFormState(username = "alice", sessionLabel = "Logged in as alice"),
                    RunUiState(running = true, summary = summary),
                    RunActions(onStop = { stop++ }),
                )
            }
        }
        rule.onAllNodesWithText("Running").onFirst().assertExists()
        rule.onNodeWithText("Stop").performClick()
        assertEquals(1, stop)
    }

    @Test
    fun finishedShowsResult() {
        val base = RunSummary().snapshot()
        val done = base.copy(running = false, result = RunResult("success", "Booked", "Payment confirmed"))
        rule.setContent {
            AppTheme(ThemeMode.LIGHT) {
                RunScreen(
                    RunFormState(message = "something went wrong"),
                    RunUiState(finished = true, exitCode = 0, summary = done),
                    RunActions(),
                )
            }
        }
        rule.onNodeWithText("Finished (exit 0)").assertExists()
        rule.onNodeWithText("Booked").assertExists()
        rule.onNodeWithText("Payment confirmed").assertExists()
        rule.onNodeWithText("something went wrong").assertExists()
    }

    @Test
    fun pilgrimsCardShowsMaskedIdsAndUpiAndTogglesRevealThem() {
        val pilgrims = listOf(Pilgrim("Asha", 34, "F", "Aadhaar", "123456789012"))
        rule.setContent {
            var form by remember { mutableStateOf(RunFormState(pilgrims = pilgrims, upi = "asha1@okbank")) }
            AppTheme(ThemeMode.LIGHT) {
                RunScreen(
                    form,
                    RunUiState(),
                    RunActions(onShowAadhaar = { form = form.copy(showAadhaar = it) }, onShowUpi = { form = form.copy(showUpi = it) }),
                )
            }
        }
        rule.onNodeWithText("Tickets: 1").assertExists()
        rule.onNodeWithText("Tickets").assertDoesNotExist()
        rule.onNodeWithText("Asha · 34 · F · Aadhaar ********9012").assertExists()
        rule.onNodeWithText("UPI: *****@okbank").assertExists()
        // Switch order: Show UPI (Pilgrims card), Skip NTP, Show Aadhaar, Refresh quota, Parallel.
        rule.onAllNodes(isToggleable())[2].performClick()
        rule.onNodeWithText("Asha · 34 · F · Aadhaar 123456789012").assertExists()
        rule.onAllNodes(isToggleable())[0].performClick()
        rule.onNodeWithText("UPI: asha1@okbank").assertExists()
    }

    @Test
    fun showAadhaarAndShowUpiRevealTheValues() {
        val pilgrims = listOf(Pilgrim("Asha", 34, "F", "Aadhaar", "123456789012"))
        rule.setContent {
            AppTheme(ThemeMode.LIGHT) {
                RunScreen(
                    RunFormState(pilgrims = pilgrims, upi = "asha1@okbank", showAadhaar = true, showUpi = true),
                    RunUiState(),
                    RunActions(),
                )
            }
        }
        rule.onNodeWithText("Asha · 34 · F · Aadhaar 123456789012").assertExists()
        rule.onNodeWithText("UPI: asha1@okbank").assertExists()
    }
}

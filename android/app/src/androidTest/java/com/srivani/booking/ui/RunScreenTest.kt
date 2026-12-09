package com.srivani.booking.ui

import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import com.srivani.booking.data.ThemeMode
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
}

package com.srivani.booking.ui

import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import com.srivani.booking.data.RunLogEntry
import com.srivani.booking.data.ThemeMode
import com.srivani.booking.domain.RunOutcome
import com.srivani.booking.domain.StatsRun
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test

class LogsScreenTest {
    @get:Rule
    val rule = createComposeRule()

    private fun entry(n: String, status: String, title: String, user: String = "alice") = RunLogEntry(
        name = "run-2026010$n-100000-000.log",
        startedAt = "2026-01-0$n" + "T10:00:00.000+05:30",
        size = 10, username = user, bank = "UNION", orderId = null,
        resultStatus = status, resultTitle = title, resultMessage = "",
    )

    private val booked = entry("1", "success", "Booked")
    private val failed = entry("2", "failed", "Sold out")
    private val unknown = entry("3", "uncertain", "Unknown result")

    @Test
    fun historyListsRunsFiltersAndOpens() {
        var opened: String? = null
        val stats = mapOf(
            booked.name to StatsRun(booked.name, RunOutcome.Booked, 5900),
            failed.name to StatsRun(failed.name, RunOutcome.Failed, null),
        )
        rule.setContent {
            AppTheme(ThemeMode.LIGHT) { HistoryScreen(listOf(unknown, failed, booked), stats, { opened = it }) }
        }
        rule.onNodeWithText("3 runs saved").assertExists()
        rule.onNodeWithTag("row-history-rate-value").assertExists()
        rule.onNodeWithTag("row-history-nonce-value").assertExists()
        rule.onNodeWithTag("run-${failed.name}").assertExists()
        rule.onNodeWithTag("chip-Failed").performClick()
        rule.onNodeWithTag("run-${booked.name}").assertDoesNotExist()
        rule.onNodeWithTag("run-${failed.name}").performClick()
        assertEquals(failed.name, opened)
        rule.onNodeWithTag("chip-Unknown").performClick()
        rule.onNodeWithTag("run-${unknown.name}").assertExists()
    }

    @Test
    fun emptyHistory() {
        rule.setContent { AppTheme(ThemeMode.LIGHT) { HistoryScreen(emptyList(), emptyMap(), {}) } }
        rule.onNodeWithText("No saved runs").assertExists()
        rule.onNodeWithText("0 runs saved").assertExists()
    }

    @Test
    fun logViewTabsBackDeleteAndShareIsRedacted() {
        var back = 0
        var deleted: String? = null
        var shared: String? = null
        val text = "[01] Loading\nlogin password=hunter2secret\n[03] Payment WLPG started\n"
        rule.setContent {
            AppTheme(ThemeMode.DARK) {
                LogsScreen(OpenedLog(booked.name, text), { back++ }, { deleted = it }, share = { shared = it })
            }
        }
        rule.onNodeWithText("[01] Loading").assertExists()
        rule.onNodeWithTag("chip-Payment").performClick()
        rule.onAllNodesWithText("[01] Loading").assertCountEquals(0)
        rule.onNodeWithText("[03] Payment WLPG started").assertExists()
        rule.onNodeWithTag("chip-Debug").performClick()
        rule.onNodeWithText("[01] Loading").assertExists()
        rule.onAllNodesWithText("hunter2secret", substring = true).assertCountEquals(0)
        rule.onNodeWithTag("log-share").performClick()
        assertTrue(shared!!.contains("[01] Loading"))
        assertFalse(shared!!.contains("hunter2secret"))
        rule.onNodeWithTag("log-back").performClick()
        rule.onNodeWithTag("log-delete").performClick()
        assertEquals(1, back)
        assertEquals(booked.name, deleted)
    }
}

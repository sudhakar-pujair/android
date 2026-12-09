package com.srivani.booking.ui

import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import com.srivani.booking.data.RunLogEntry
import com.srivani.booking.data.ThemeMode
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test

class LogsScreenTest {
    @get:Rule
    val rule = createComposeRule()

    private val entry = RunLogEntry(
        name = "run-20260101-100000-000.log",
        startedAt = "2026-01-01T10:00:00.000+05:30",
        size = 10,
        username = "alice",
        bank = "UNION",
        orderId = null,
        resultStatus = "failed",
        resultTitle = "Sold out",
        resultMessage = "No seats",
    )

    @Test
    fun listsLiveOutputAndOpensRun() {
        var opened: String? = null
        rule.setContent {
            AppTheme(ThemeMode.LIGHT) {
                LogsScreen(listOf("live line one"), listOf(entry), null, { opened = it }, {}, {}, {})
            }
        }
        rule.onNodeWithText("live line one").assertExists()
        rule.onNodeWithText("Sold out: No seats").assertExists()
        rule.onNodeWithText("2026-01-01T10:00:00.000+05:30 alice").performClick()
        assertEquals(entry.name, opened)
    }

    @Test
    fun openedTranscriptHasBackAndDelete() {
        var back = 0
        var deleted: String? = null
        rule.setContent {
            AppTheme(ThemeMode.DARK) {
                LogsScreen(emptyList(), listOf(entry), OpenedLog(entry.name, "line A\nline B"), {}, { back++ }, { deleted = it }, {})
            }
        }
        rule.onNodeWithText("line B").assertExists()
        rule.onNodeWithText("Back").performClick()
        rule.onNodeWithText("Delete").performClick()
        assertEquals(1, back)
        assertEquals(entry.name, deleted)
    }

    @Test
    fun emptyStates() {
        rule.setContent {
            AppTheme(ThemeMode.LIGHT) { LogsScreen(emptyList(), emptyList(), null, {}, {}, {}, {}) }
        }
        rule.onNodeWithText("No output yet").assertExists()
        rule.onNodeWithText("No saved runs").assertExists()
    }
}

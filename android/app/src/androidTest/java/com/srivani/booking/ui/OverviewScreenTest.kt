package com.srivani.booking.ui

import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.semantics.SemanticsActions
import com.srivani.booking.data.AppSettings
import com.srivani.booking.data.ThemeMode
import com.srivani.booking.domain.RunOutcome
import com.srivani.booking.domain.RunStats
import com.srivani.booking.domain.RunUiState
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test

class OverviewScreenTest {
    @get:Rule
    val rule = createComposeRule()

    private val stats = RunStats(listOf(RunOutcome.Failed, RunOutcome.Booked, RunOutcome.Unknown), 1, 3, 5900L)

    private fun show(form: RunFormState = RunFormState(), actions: OverviewActions = OverviewActions(), mode: ThemeMode = ThemeMode.LIGHT) =
        rule.setContent {
            AppTheme(mode) {
                OverviewScreen(form, RunUiState(), AppSettings(continueRaceCount = 3, continueLeadMs = 0), stats, null, actions)
            }
        }

    private fun sections(vararg shown: String) {
        for (s in listOf("countdown", "account", "quota", "history", "pilgrims")) {
            val node = rule.onNodeWithTag("section-$s")
            if (s in shown) node.assertExists() else node.assertDoesNotExist()
        }
    }

    @Test
    fun allShowsEverySection() {
        show()
        sections("countdown", "account", "quota", "history", "pilgrims")
        rule.onNodeWithTag("chip-All").assert(SemanticsMatcher.expectValue(SemanticsProperties.Selected, true))
    }

    @Test
    fun chipsFilterTheSections() {
        show()
        rule.onNodeWithTag("chip-Run").performClick()
        sections("countdown")
        rule.onNodeWithTag("chip-Account").performClick()
        sections("account")
        rule.onNodeWithTag("chip-Quota").performClick()
        sections("quota")
        rule.onNodeWithTag("chip-History").performClick()
        sections("history")
        rule.onNodeWithTag("chip-All").performClick()
        sections("countdown", "account", "quota", "history", "pilgrims")
    }

    @Test
    fun valuesThatAreNotKnownShowUnavailable() {
        show()
        rule.onNodeWithTag("row-release-value").assert(SemanticsMatcher.expectValue(SemanticsProperties.Text, listOf(androidx.compose.ui.text.AnnotatedString("unavailable"))))
        rule.onNodeWithTag("row-available-value").assert(SemanticsMatcher.expectValue(SemanticsProperties.Text, listOf(androidx.compose.ui.text.AnnotatedString("unavailable"))))
    }

    @Test
    fun historyChipsAndSuccessRate() {
        show()
        rule.onNodeWithText("1 / 3").assertExists()
    }

    @Test
    fun scheduledBarAndNavigation() {
        var run = 0
        var pilgrims = 0
        var history = 0
        show(
            RunFormState(scheduled = ScheduledInfo("08:33", "09:03:00", "30 min", 1L), nowMs = 0L),
            OverviewActions({ run++ }, { pilgrims++ }, { history++ }),
            ThemeMode.DARK,
        )
        rule.onNodeWithText("Booking scheduled").assertExists()
        rule.onNodeWithText("starts 08:33 ✓").assertExists()
        rule.onNodeWithText("08:33 (30 min before)").assertExists()
        rule.onNodeWithTag("open-history").performSemanticsAction(SemanticsActions.OnClick)
        rule.onNodeWithTag("action-bar").performClick()
        rule.onNodeWithTag("section-pilgrims-header").performSemanticsAction(SemanticsActions.OnClick)
        rule.onNodeWithTag("open-pilgrims").performSemanticsAction(SemanticsActions.OnClick)
        assertEquals(listOf(1, 1, 1), listOf(run, pilgrims, history))
    }

    @Test
    fun sectionHeaderCollapsesTheSection() {
        show()
        rule.onNodeWithTag("row-release").assertExists()
        rule.onNodeWithTag("section-countdown-header").performClick()
        rule.onNodeWithTag("row-release").assertDoesNotExist()
    }
}

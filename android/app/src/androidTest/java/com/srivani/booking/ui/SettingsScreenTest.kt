package com.srivani.booking.ui

import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTextClearance
import androidx.compose.ui.test.performTextInput
import com.srivani.booking.data.AppSettings
import com.srivani.booking.data.StartMode
import com.srivani.booking.data.ThemeMode
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test

class SettingsScreenTest {
    @get:Rule
    val rule = createComposeRule()

    private val base = AppSettings(
        sheetDoc = "doc1",
        tabs = linkedMapOf("A1" to 0L, "A2" to 5L),
        webapp = "https://example.test/a",
        continueRaceCount = 3,
        continueLeadMs = 0,
        quotaRefreshSeconds = 120,
    )

    private fun show(
        settings: AppSettings = base,
        state: SettingsUiState = SettingsUiState(),
        onSave: (AppSettings) -> Unit = {},
        onReset: () -> Unit = {},
        onTheme: (ThemeMode) -> Unit = {},
        onBattery: () -> Unit = {},
        onExact: () -> Unit = {},
        mode: ThemeMode = ThemeMode.LIGHT,
    ) = rule.setContent {
        AppTheme(mode) { SettingsScreen(settings, state, onSave, onReset, onTheme, onBattery, onExact) }
    }

    @Test
    fun holdsAllRunOptionsMovedFromRun() {
        show()
        for (t in listOf(
            "Retry times (racers)", "Parallel Continue", "Continue lead (ms)", "Quota refresh",
            "Refresh before release (s)", "Default bank", "Show Aadhaar numbers", "Theme",
        )) {
            rule.onNodeWithText(t).assertExists()
        }
        rule.onNodeWithText("Run options").assertExists()
        rule.onNodeWithTag("row-mode").assertExists()
    }

    @Test
    fun savesEditedValuesAndTheNewToggles() {
        var saved: AppSettings? = null
        show(onSave = { saved = it })
        rule.onNodeWithTag("field-retry").performTextClearance()
        rule.onNodeWithTag("field-retry").performTextInput("7")
        rule.onNodeWithTag("toggle-parallel").performClick()
        rule.onNodeWithTag("toggle-quota-refresh").performClick()
        rule.onNodeWithTag("toggle-show-aadhaar").performClick()
        rule.onNodeWithTag("picker-default-bank").performClick()
        rule.onNodeWithText("HDFC").performClick()
        rule.onNodeWithTag("picker-start-mode").performClick()
        rule.onNodeWithText("Immediate").performClick()
        rule.onNodeWithTag("settings-save").performClick()
        val s = saved
        assertNotNull(s)
        assertEquals(7, s?.continueRaceCount)
        assertEquals(false, s?.continueParallel)
        assertEquals(false, s?.quotaRefresh)
        assertEquals(true, s?.showAadhaar)
        assertEquals("HDFC", s?.defaultBank)
        assertEquals(StartMode.IMMEDIATE, s?.startMode)
        assertEquals("doc1", s?.sheetDoc)
        assertEquals(mapOf("A1" to 0L, "A2" to 5L), s?.tabs)
    }

    @Test
    fun rejectsOutOfRangeValue() {
        var saved: AppSettings? = null
        show(onSave = { saved = it })
        rule.onNodeWithTag("field-retry").performTextClearance()
        rule.onNodeWithTag("field-retry").performTextInput("500")
        rule.onNodeWithTag("settings-save").performClick()
        assertNull(saved)
        rule.onNodeWithText("Retry times must be an integer between 1 and 100").assertExists()
    }

    @Test
    fun scheduleFieldsTakeMinutesAndHoursAndKeepUnchangedValues() {
        var saved: AppSettings? = null
        show(settings = base.copy(scheduleLeadSeconds = 1800, scheduleThresholdSeconds = 18000), onSave = { saved = it })
        rule.onNodeWithTag("settings-save").performClick()
        assertEquals(1800, saved?.scheduleLeadSeconds)
        assertEquals(18000, saved?.scheduleThresholdSeconds)
        rule.onNodeWithTag("field-lead-min").performTextClearance()
        rule.onNodeWithTag("field-lead-min").performTextInput("45")
        rule.onNodeWithTag("field-threshold").performTextClearance()
        rule.onNodeWithTag("field-threshold").performTextInput("8")
        rule.onNodeWithTag("settings-save").performClick()
        assertEquals(2700, saved?.scheduleLeadSeconds)
        assertEquals(28800, saved?.scheduleThresholdSeconds)
    }

    @Test
    fun rejectsScheduleValuesOutOfRange() {
        var saved: AppSettings? = null
        show(onSave = { saved = it })
        rule.onNodeWithTag("field-threshold").performTextInput("13")
        rule.onNodeWithTag("settings-save").performClick()
        assertNull(saved)
        rule.onNodeWithText("Schedule threshold (hours) must be an integer between 1 and 12").assertExists()
    }

    @Test
    fun resetAndMessage() {
        var reset = 0
        show(state = SettingsUiState(message = "Saved"), onReset = { reset++ }, mode = ThemeMode.DARK)
        rule.onNodeWithText("Saved").assertExists()
        rule.onNodeWithTag("settings-reset").performScrollTo().performClick()
        assertEquals(1, reset)
    }

    @Test
    fun themePickerCallsBack() {
        var theme: ThemeMode? = null
        show(state = SettingsUiState(theme = ThemeMode.SYSTEM), onTheme = { theme = it }, mode = ThemeMode.DARK)
        rule.onNodeWithTag("picker-theme").performScrollTo().performClick()
        rule.onNodeWithText("Dark").performClick()
        assertEquals(ThemeMode.DARK, theme)
        rule.onNodeWithTag("picker-theme").performScrollTo().performClick()
        rule.onNodeWithText("Light").performClick()
        assertEquals(ThemeMode.LIGHT, theme)
    }

    @Test
    fun batteryAndExactAlarmRowsOfferActionsOnlyWhenNeeded() {
        var battery = 0
        var exact = 0
        show(state = SettingsUiState(batteryExempt = false, exactAlarmsAllowed = false), onBattery = { battery++ }, onExact = { exact++ })
        rule.onNodeWithText("not allowed").assertExists()
        rule.onNodeWithTag("allow-exact-alarms").performClick()
        rule.onNodeWithTag("allow-battery").performClick()
        assertEquals(listOf(1, 1), listOf(exact, battery))
    }

    @Test
    fun allowedAndExemptHideTheActions() {
        show(state = SettingsUiState(batteryExempt = true, exactAlarmsAllowed = true))
        rule.onNodeWithText("allowed").assertExists()
        rule.onNodeWithText("exempt").assertExists()
        rule.onAllNodesWithText("Allow", substring = true).assertCountEquals(0)
    }

    @Test
    fun aboutShowsVersionAndMarksAnUnstartedPythonUnavailable() {
        show(state = SettingsUiState(appVersion = "0.1.0", pythonVersion = null))
        rule.onNodeWithText("0.1.0").assertExists()
        rule.onNodeWithTag("row-python-value").assertExists()
        rule.onNodeWithText("unavailable").assertExists()
        assertTrue(true)
    }
}

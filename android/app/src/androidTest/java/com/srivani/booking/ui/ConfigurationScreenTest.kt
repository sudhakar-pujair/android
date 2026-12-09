package com.srivani.booking.ui

import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextClearance
import androidx.compose.ui.test.performTextInput
import com.srivani.booking.data.AppSettings
import com.srivani.booking.data.ThemeMode
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Rule
import org.junit.Test

class ConfigurationScreenTest {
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

    @Test
    fun savesEditedValues() {
        var saved: AppSettings? = null
        rule.setContent {
            AppTheme(ThemeMode.LIGHT) { ConfigurationScreen(base, null, onSave = { saved = it }, onResetDefaults = {}) }
        }
        rule.onNodeWithText("Retry times (1-100)").performTextClearance()
        rule.onNodeWithText("Retry times (1-100)").performTextInput("7")
        rule.onNodeWithText("Save").performClick()
        assertNotNull(saved)
        assertEquals(7, saved?.continueRaceCount)
        assertEquals("doc1", saved?.sheetDoc)
        assertEquals(mapOf("A1" to 0L, "A2" to 5L), saved?.tabs)
    }

    @Test
    fun rejectsOutOfRangeValue() {
        var saved: AppSettings? = null
        rule.setContent {
            AppTheme(ThemeMode.LIGHT) { ConfigurationScreen(base, null, onSave = { saved = it }, onResetDefaults = {}) }
        }
        rule.onNodeWithText("Retry times (1-100)").performTextClearance()
        rule.onNodeWithText("Retry times (1-100)").performTextInput("500")
        rule.onNodeWithText("Save").performClick()
        assertNull(saved)
        rule.onNodeWithText("Retry times must be an integer between 1 and 100").assertExists()
    }

    @Test
    fun resetCallsBack() {
        var reset = 0
        rule.setContent {
            AppTheme(ThemeMode.DARK) { ConfigurationScreen(base, "Saved", onSave = {}, onResetDefaults = { reset++ }) }
        }
        rule.onNodeWithText("Saved").assertExists()
        rule.onNodeWithText("Reset to defaults").performClick()
        assertEquals(1, reset)
    }
}

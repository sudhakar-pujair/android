package com.srivani.booking.ui

import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import com.srivani.booking.data.ThemeMode
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test

class SettingsScreenTest {
    @get:Rule
    val rule = createComposeRule()

    @Test
    fun themeBatteryAndLogoutCallbacksFire() {
        var theme: ThemeMode? = null
        var battery = 0
        var logout = 0
        rule.setContent {
            AppTheme(ThemeMode.DARK) {
                SettingsScreen(
                    SettingsUiState(theme = ThemeMode.SYSTEM, batteryExempt = false, sessionLabel = "Logged in as alice"),
                    onTheme = { theme = it },
                    onRequestBatteryExemption = { battery++ },
                    onLogout = { logout++ },
                )
            }
        }
        rule.onNodeWithText("Dark").performClick()
        assertEquals(ThemeMode.DARK, theme)
        rule.onNodeWithText("Light").performClick()
        assertEquals(ThemeMode.LIGHT, theme)
        rule.onNodeWithText("System").performClick()
        assertEquals(ThemeMode.SYSTEM, theme)
        rule.onNodeWithText("Allow background activity").performClick()
        assertEquals(1, battery)
        rule.onNodeWithText("Logged in as alice").assertExists()
        rule.onNodeWithText("Log out").performClick()
        assertEquals(1, logout)
    }

    @Test
    fun exactAlarmRowShowsStateAndOffersTheButtonOnlyWhenNotAllowed() {
        var asked = 0
        val allowed = androidx.compose.runtime.mutableStateOf(false)
        rule.setContent {
            AppTheme(ThemeMode.LIGHT) {
                SettingsScreen(SettingsUiState(exactAlarmsAllowed = allowed.value), {}, {}, {}, onRequestExactAlarms = { asked++ })
            }
        }
        rule.onNodeWithText("Exact alarms: not allowed").assertExists()
        rule.onNodeWithText("Allow exact alarms").performClick()
        assertEquals(1, asked)
        rule.runOnIdle { allowed.value = true }
        rule.onNodeWithText("Exact alarms: allowed").assertExists()
        rule.onNodeWithText("Allow exact alarms").assertDoesNotExist()
    }

    @Test
    fun exemptBatteryHidesButton() {
        rule.setContent {
            AppTheme(ThemeMode.LIGHT) {
                SettingsScreen(SettingsUiState(batteryExempt = true), {}, {}, {})
            }
        }
        rule.onNodeWithText("Battery optimization: exempt (recommended)").assertExists()
        rule.onNodeWithText("Allow background activity").assertDoesNotExist()
        rule.onNodeWithText("Not logged in").assertExists()
        assertTrue(true)
    }
}

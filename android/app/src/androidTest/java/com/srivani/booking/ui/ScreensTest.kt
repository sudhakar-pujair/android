package com.srivani.booking.ui

import androidx.compose.ui.test.assertTextEquals
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import com.srivani.booking.data.AppSettings
import com.srivani.booking.data.ThemeMode
import com.srivani.booking.data.UsernameStats
import com.srivani.booking.domain.Pilgrim
import com.srivani.booking.domain.RunUiState
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test

/** Account, Quota and Pilgrims pages: key elements and "unavailable" for missing data. */
class ScreensTest {
    @get:Rule
    val rule = createComposeRule()

    private val session = SessionView("alice", "1234567", 1_700_000_000_000L, 1_699_990_000_000L)
    private val pilgrims = listOf(
        Pilgrim("Pilgrim One", 42, "M", "Aadhaar", "111111111111"),
        Pilgrim("Pilgrim Two", 39, "F", "Aadhaar", "222222222222"),
    )

    @Test
    fun accountShowsSessionLockStatsAndSingleToggle() {
        var logout = 0
        var release = 0
        rule.setContent {
            AppTheme(ThemeMode.LIGHT) {
                AccountScreen(
                    RunFormState(username = "alice", session = session, lockHeld = true, upi = "name@bank", showUpi = true),
                    false, UserStatsState.Loaded(UsernameStats(12, 3, null)),
                    RunActions(onLogout = { logout++ }), { release++ }, {},
                )
            }
        }
        rule.onNodeWithTag("row-acct-userid-value").assertTextEquals("1234567")
        rule.onNodeWithTag("row-acct-available-value").assertTextEquals("12 · 3 locked by others")
        rule.onNodeWithTag("row-acct-booked-value").assertTextEquals("unavailable")
        rule.onNodeWithTag("row-acct-next-keepalive-value").assertTextEquals("unavailable")
        rule.onNodeWithTag("acct-upi-value").assertTextEquals("name@bank")
        rule.onNodeWithTag("copy-account-upi").assertExists()
        rule.onNodeWithTag("release-lock").performClick()
        assertEquals(1, release)
        rule.onNodeWithText("Logout").performClick()
        assertEquals(1, logout)
    }

    @Test
    fun accountWithoutDataIsUnavailable() {
        rule.setContent {
            AppTheme(ThemeMode.LIGHT) {
                AccountScreen(RunFormState(), false, UserStatsState.Unavailable, RunActions(), {}, {})
            }
        }
        rule.onNodeWithTag("row-acct-available-value").assertTextEquals("unavailable")
        rule.onNodeWithTag("row-acct-userid-value").assertTextEquals("unavailable")
        rule.onNodeWithTag("release-lock").assertDoesNotExist()
        rule.onNodeWithText("Login").assertExists()
    }

    @Test
    fun quotaShowsSettingsAndUnavailableValues() {
        var refresh = 0
        rule.setContent {
            AppTheme(ThemeMode.LIGHT) {
                QuotaScreen(RunFormState(pilgrims = pilgrims), RunUiState(), AppSettings(quotaRefreshSeconds = 120), { refresh++ }, {})
            }
        }
        rule.onNodeWithTag("row-quota-available-value").assertTextEquals("unavailable")
        rule.onNodeWithTag("row-quota-refresh-before-value").assertTextEquals("120 s")
        rule.onNodeWithTag("row-quota-offset-value").assertTextEquals("unavailable")
        rule.onNodeWithTag("row-quota-persons-value").assertTextEquals("unavailable (need 2)")
        rule.onNodeWithText("↻ Refresh").performClick()
        assertEquals(1, refresh)
    }

    @Test
    fun pilgrimsMasksAadhaarUntilShownAndHasChecks() {
        var tab: String? = null
        var aadhaar: Boolean? = null
        val form = RunFormState(tab = "A1", tabs = listOf("A1", "A2"), pilgrims = pilgrims, upi = "n@bank", showUpi = true)
        rule.setContent {
            AppTheme(ThemeMode.LIGHT) {
                PilgrimsScreen(form, RunActions(onTab = { tab = it }, onShowAadhaar = { aadhaar = it }))
            }
        }
        rule.onNodeWithTag("row-pilgrim-0-value").assertTextEquals("42 · M · Aadhaar ********1111")
        rule.onNodeWithTag("row-check-0-value").assertTextEquals("all valid")
        rule.onNodeWithTag("row-check-2-value").assertTextEquals("unavailable")
        rule.onNodeWithTag("row-pilgrims-total-value").assertTextEquals("unavailable")
        rule.onNodeWithTag("copy-pilgrims-upi").assertExists()
        rule.onNodeWithTag("chip-A2").performClick()
        assertEquals("A2", tab)
        rule.onNodeWithTag("show-aadhaar").performClick()
        assertEquals(true, aadhaar)
    }
}

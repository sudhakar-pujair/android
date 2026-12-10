package com.srivani.booking.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.srivani.booking.domain.StartPlanner
import com.srivani.booking.domain.maskUpi
import com.srivani.booking.ui.components.CopyButton
import com.srivani.booking.ui.components.KeyValueRow
import com.srivani.booking.ui.components.ScreenFrame
import com.srivani.booking.ui.components.ScreenHeader
import com.srivani.booking.ui.components.SectionCard
import com.srivani.booking.ui.components.Tone
import com.srivani.booking.ui.components.UNAVAILABLE
import com.srivani.booking.ui.components.cardMargin
import java.time.Instant
import java.time.format.DateTimeFormatter

private val HM = DateTimeFormatter.ofPattern("HH:mm").withZone(StartPlanner.IST)

/** `HH:mm` (IST) of an epoch time, or null. */
internal fun hm(ms: Long?): String? = ms?.let { HM.format(Instant.ofEpochMilli(it)) }

/** The Account page: username pool, sheet lock, TTD session (single Login/Logout button) and UPI. */
@Composable
fun AccountScreen(
    form: RunFormState,
    running: Boolean,
    userStats: UserStatsState,
    actions: RunActions,
    onReleaseLock: () -> Unit,
    onBack: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val c = Ui.colors
    val s = form.session
    val loggedIn = form.loggedIn
    ScreenFrame(modifier) {
        ScreenHeader("Account", hint = "TTD + Google Sheet", trailing = { BackLink(onBack) })
        SectionCard("Username", "acct-username", Modifier.cardMargin(), icon = "👤") {
            KeyValueRow("Selected", form.username.ifBlank { UNAVAILABLE }, tone = if (form.username.isBlank()) Tone.Muted else Tone.Normal, tag = "acct-selected")
            val st = (userStats as? UserStatsState.Loaded)?.stats
            val available = st?.available?.toString() ?: UNAVAILABLE
            val others = st?.lockedByOthers?.let { " · $it locked by others" } ?: ""
            KeyValueRow("Available in sheet", available + others, tone = if (st?.available == null) Tone.Muted else Tone.Normal, tag = "acct-available")
            KeyValueRow("Booked today", st?.bookedToday?.toString() ?: UNAVAILABLE, tone = if (st?.bookedToday == null) Tone.Muted else Tone.Normal, tag = "acct-booked")
        }
        SectionCard("Sheet lock", "acct-lock", Modifier.cardMargin(), icon = "🔒") {
            KeyValueRow(
                "Status", if (form.lockHeld) "held by this phone" else "not held",
                tone = if (form.lockHeld) Tone.Ok else Tone.Muted, tag = "acct-lock-status",
            )
            if (form.lockHeld) PillButton("Release lock", "release-lock", enabled = !running && !form.busy, onClick = onReleaseLock)
        }
        SectionCard("TTD session", "acct-session", Modifier.cardMargin(), icon = "🛕") {
            val status = when {
                loggedIn -> "logged in"
                s != null -> "logged in as another user (${s.username})"
                else -> "not logged in"
            }
            KeyValueRow("Status", status, tone = if (loggedIn) Tone.Ok else if (s != null) Tone.Amber else Tone.Red, tag = "acct-status")
            KeyValueRow("UserId", s?.userId ?: UNAVAILABLE, tone = if (s == null) Tone.Muted else Tone.Normal, tag = "acct-userid")
            KeyValueRow("Logged in at", hm(s?.createdMs) ?: UNAVAILABLE, tone = if (s?.createdMs == null) Tone.Muted else Tone.Normal, tag = "acct-logged-at")
            KeyValueRow("Last keep-alive", hm(s?.lastActiveMs) ?: UNAVAILABLE, tone = if (s?.lastActiveMs == null) Tone.Muted else Tone.Normal, tag = "acct-keepalive")
            KeyValueRow("Next keep-alive", UNAVAILABLE, tone = Tone.Muted, tag = "acct-next-keepalive")
            Text(
                "Session token stored encrypted on this phone; the password is read from the sheet at login and is not stored.",
                color = c.hint, fontSize = 10.5.sp, modifier = Modifier.padding(top = 4.dp).testTag("acct-secret-note"),
            )
            val enabled = if (loggedIn) !running else (!running && form.username.isNotBlank())
            Text(
                if (loggedIn) "Logout" else "Login",
                color = if (loggedIn) c.dangerText else c.chipOnText,
                fontSize = 12.sp, fontWeight = FontWeight.Bold,
                modifier = Modifier.padding(top = 8.dp)
                    .clip(RoundedCornerShape(10.dp))
                    .background(if (!enabled) c.soft else if (loggedIn) c.dangerBg else c.chipOn)
                    .clickable(enabled = enabled, role = Role.Button) { if (loggedIn) actions.onLogout() else actions.onLogin() }
                    .testTag("ttd-toggle")
                    .padding(horizontal = 14.dp, vertical = 8.dp),
            )
        }
        SectionCard("UPI", "acct-upi", Modifier.cardMargin(), icon = "💳") {
            val upi = form.upi
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                Text("VPA (sheet)", color = c.muted, fontSize = 12.sp)
                Text(
                    if (upi == null) UNAVAILABLE else if (form.showUpi) upi else maskUpi(upi),
                    color = if (upi == null) c.hint else c.text, fontSize = 12.sp, modifier = Modifier.testTag("acct-upi-value"),
                )
            }
            if (upi != null) CopyButton(upi, Modifier.padding(top = 6.dp), tag = "copy-account-upi")
        }
        form.message?.let { Text(it, color = c.red, fontSize = 12.sp, modifier = Modifier.cardMargin().testTag("acct-message")) }
    }
}

@Composable
internal fun BackLink(onBack: () -> Unit) {
    Text(
        "‹ Overview", color = Ui.colors.muted, fontSize = 11.sp,
        modifier = Modifier.clickable(role = Role.Button, onClick = onBack).testTag("back-overview"),
    )
}

@Composable
internal fun PillButton(label: String, tag: String, enabled: Boolean = true, onClick: () -> Unit) {
    val c = Ui.colors
    Text(
        label, color = if (enabled) c.chipOnText else c.hint, fontSize = 12.sp, fontWeight = FontWeight.Bold,
        modifier = Modifier.padding(top = 8.dp)
            .clip(RoundedCornerShape(10.dp))
            .background(if (enabled) c.chipOn else c.soft)
            .clickable(enabled = enabled, role = Role.Button, onClick = onClick)
            .testTag(tag)
            .padding(horizontal = 14.dp, vertical = 8.dp),
    )
}

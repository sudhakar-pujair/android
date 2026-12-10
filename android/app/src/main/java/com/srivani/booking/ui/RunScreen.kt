package com.srivani.booking.ui

import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.draw.drawBehind
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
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
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.srivani.booking.domain.Checkpoint
import com.srivani.booking.domain.CheckpointProgress
import com.srivani.booking.domain.CheckpointState
import com.srivani.booking.domain.Pilgrim
import com.srivani.booking.domain.RunUiState
import com.srivani.booking.domain.ScheduledStart
import com.srivani.booking.domain.StartPlanner
import com.srivani.booking.domain.buildCheckpoints
import com.srivani.booking.domain.maskUpi
import com.srivani.booking.domain.parseRaceInfo
import com.srivani.booking.domain.suggestionsFor
import com.srivani.booking.ui.components.ActionBar
import com.srivani.booking.ui.components.CheckpointTimeline
import com.srivani.booking.ui.components.CopyButton
import com.srivani.booking.ui.components.KeyValueRow
import com.srivani.booking.ui.components.ScreenFrame
import com.srivani.booking.ui.components.ScreenHeader
import com.srivani.booking.ui.components.SectionCard
import com.srivani.booking.ui.components.SelectBox
import com.srivani.booking.ui.components.Tone
import com.srivani.booking.ui.components.UNAVAILABLE
import com.srivani.booking.ui.components.cardMargin
import java.time.Instant
import java.time.format.DateTimeFormatter
import java.util.Locale

/** Load state of the pilgrims/UPI preview. */
sealed interface PreviewState {
    data object Idle : PreviewState
    data object Loading : PreviewState
    data class Error(val message: String) : PreviewState
}

/** A start waiting for its exact alarm, as shown on Run and Overview. */
data class ScheduledInfo(val fireAt: String, val release: String, val lead: String, val releaseEpochMs: Long? = null) {
    companion object {
        private val HM = DateTimeFormatter.ofPattern("HH:mm").withZone(StartPlanner.IST)
        private val HMS = DateTimeFormatter.ofPattern("HH:mm:ss").withZone(StartPlanner.IST)
        fun from(s: ScheduledStart): ScheduledInfo {
            val leadSec = (s.releaseEpochMs - s.fireAtMs) / 1000
            return ScheduledInfo(
                HM.format(Instant.ofEpochMilli(s.fireAtMs)),
                HMS.format(Instant.ofEpochMilli(s.releaseEpochMs)),
                if (leadSec >= 120) "${leadSec / 60} min" else "$leadSec s",
                s.releaseEpochMs,
            )
        }
    }
}

/** The saved TTD session without its token. */
data class SessionView(val username: String, val userId: String, val lastActiveMs: Long?, val createdMs: Long? = null) {
    fun matches(name: String): Boolean = username.lowercase() == name.trim().lowercase()
}

/** Everything the Run and Pilgrims screens show and edit. */
data class RunFormState(
    val username: String = "",
    val usernames: List<String> = emptyList(),
    val tab: String = "",
    val tabs: List<String> = emptyList(),
    val gateway: String = "UNION",
    val pilgrims: List<Pilgrim> = emptyList(),
    val upi: String? = null,
    val showUpi: Boolean = false,
    val showAadhaar: Boolean = false,
    val preview: PreviewState = PreviewState.Idle,
    val session: SessionView? = null,
    /** This phone holds the sheet lock on the username (Apps Script reservation). */
    val lockHeld: Boolean = false,
    val busy: Boolean = false,
    val scheduled: ScheduledInfo? = null,
    /** The release is far away but exact alarms are not allowed: show the prompt instead of scheduling. */
    val needsExactAlarm: Boolean = false,
    val message: String? = null,
    /** Run id whose result view the user left with "New booking". */
    val dismissedRunId: Int = -1,
    /** Wall clock for ages and countdowns, ticked by the view model (never inside a composable). */
    val nowMs: Long = System.currentTimeMillis(),
) {
    /** The saved session belongs to the selected username. */
    val loggedIn: Boolean get() = session != null && username.isNotBlank() && session.matches(username)
}

class RunActions(
    val onUsername: (String) -> Unit = {},
    val onLoadUsernames: () -> Unit = {},
    val onTab: (String) -> Unit = {},
    val onGateway: (String) -> Unit = {},
    val onShowUpi: (Boolean) -> Unit = {},
    val onShowAadhaar: (Boolean) -> Unit = {},
    val onRefreshPreview: () -> Unit = {},
    val onLogin: () -> Unit = {},
    val onLogout: () -> Unit = {},
    val onStart: () -> Unit = {},
    val onStop: () -> Unit = {},
    val onCancelScheduled: () -> Unit = {},
    val onAllowExactAlarms: () -> Unit = {},
    val onStartNow: () -> Unit = {},
    val onNewBooking: () -> Unit = {},
    val onViewLog: () -> Unit = {},
)

/** `mm:ss` (or `h:mm:ss` from one hour) of a duration in ms. */
fun formatAge(ms: Long): String {
    val s = (ms.coerceAtLeast(0) / 1000)
    val h = s / 3600
    val m = (s % 3600) / 60
    val sec = s % 60
    return if (h > 0) String.format(Locale.US, "%d:%02d:%02d", h, m, sec) else String.format(Locale.US, "%02d:%02d", m, sec)
}

/** `07:58:41` of a duration in ms (countdown). */
fun formatCountdown(ms: Long): String {
    val s = ms.coerceAtLeast(0) / 1000
    return String.format(Locale.US, "%02d:%02d:%02d", s / 3600, (s % 3600) / 60, s % 60)
}

/** "keep-alive mm:ss" age text of the saved session, or null when the last activity is unknown. */
fun keepAliveText(session: SessionView, nowMs: Long): String? =
    session.lastActiveMs?.let { "keep-alive ${formatAge(nowMs - it)}" }

/**
 * The 7 checkpoints for the Run tab. Before a run starts they show the saved state (lock, session,
 * schedule); during and after a run they come from the transcript via [buildCheckpoints].
 */
fun runCheckpoints(form: RunFormState, run: RunUiState): CheckpointProgress {
    val reserve = if (form.lockHeld || form.loggedIn) CheckpointState.Done else null
    val base = buildCheckpoints(
        run.summary,
        run.lines,
        reserve = if (run.booking) reserve else null,
        reserveDetail = if (form.lockHeld) "lock held by this phone" else null,
    )
    if (run.booking && (run.running || run.finished)) return base
    val list = base.checkpoints.toMutableList()
    list[0] = list[0].copy(
        state = if (form.lockHeld || form.loggedIn) CheckpointState.Done else CheckpointState.Current,
        detail = if (form.lockHeld) "sheet lock held by this phone" else "",
        time = if (form.lockHeld || form.loggedIn) null else "lock now",
    )
    list[1] = list[1].copy(state = if (form.loggedIn) CheckpointState.Done else CheckpointState.Todo, time = null)
    form.scheduled?.let {
        list[3] = list[3].copy(state = CheckpointState.Current, time = "starts ${it.fireAt}")
    }
    return CheckpointProgress(list)
}

private fun today(nowMs: Long): String =
    DateTimeFormatter.ofPattern("dd-MMM-yyyy", Locale.US).withZone(StartPlanner.IST).format(Instant.ofEpochMilli(nowMs))

@Composable
fun RunScreen(form: RunFormState, run: RunUiState, actions: RunActions, modifier: Modifier = Modifier) {
    val liveView = run.running && run.booking
    val resultView = run.finished && run.booking && run.runId != form.dismissedRunId && run.summary.result.status != "idle"
    when {
        liveView -> LiveRun(form, run, actions, modifier)
        resultView -> RunResultView(form, run, actions, modifier)
        else -> RunSetup(form, run, actions, modifier)
    }
}

@Composable
private fun RunSetup(form: RunFormState, run: RunUiState, actions: RunActions, modifier: Modifier) {
    val c = Ui.colors
    val locked = run.running || form.busy || form.scheduled != null
    val progress = runCheckpoints(form, run)
    ScreenFrame(
        modifier,
        bar = {
            val scheduled = form.scheduled
            if (scheduled != null) {
                ActionBar("Booking scheduled", trailing = "Cancel ✕", enabled = !form.busy, onClick = actions.onCancelScheduled)
            } else if (form.loggedIn) {
                ActionBar("Start booking", trailing = "▶", enabled = !locked, onClick = actions.onStart)
            } else {
                ActionBar("Start booking", trailing = "log in first", trailingColor = androidx.compose.ui.graphics.Color.White, background = c.barDisabled, enabled = false)
            }
        },
    ) {
        ScreenHeader("Run", hint = today(form.nowMs))
        form.message?.let { Text(it, color = c.red, fontSize = 12.sp, modifier = Modifier.cardMargin().testTag("run-message")) }
        form.scheduled?.let { s ->
            SectionCard("Scheduled", "scheduled", Modifier.cardMargin(), icon = "⏰", collapsible = false) {
                Text(
                    "Scheduled start at ${s.fireAt} (release ${s.release} IST). The app will wake ${s.lead} before.",
                    color = c.amber, fontSize = 12.sp, modifier = Modifier.padding(top = 2.dp),
                )
            }
        }
        if (form.needsExactAlarm) ExactAlarmCard(form.busy, actions)
        SectionCard("Booking", "booking", Modifier.cardMargin(), icon = "📄") {
            KeyValueRow("Sheet tab", tag = "tab") {
                SelectBox(form.tab.ifEmpty { "Select" }, form.tabs, actions.onTab, "tab", enabled = !locked && form.tabs.isNotEmpty(), emptyText = "no tabs")
            }
            KeyValueRow("Bank", tag = "bank") {
                SelectBox(form.gateway, listOf("UNION", "ICICI", "HDFC"), actions.onGateway, "bank", enabled = !locked)
            }
            KeyValueRow("Username", tag = "username") {
                SelectBox(
                    form.username.ifEmpty { "Select" }, form.usernames, actions.onUsername, "username",
                    enabled = !locked, emptyText = "no usernames", onOpen = actions.onLoadUsernames,
                )
            }
            val n = form.pilgrims.size
            KeyValueRow(
                "Pilgrims · Tickets",
                when {
                    form.preview is PreviewState.Error -> UNAVAILABLE
                    form.preview == PreviewState.Loading && n == 0 -> "loading…"
                    else -> "$n · $n (auto)"
                },
                tone = if (form.preview is PreviewState.Error) Tone.Muted else Tone.Normal,
                tag = "tickets",
            )
        }
        SectionCard("TTD account", "account", Modifier.cardMargin(), icon = "🛕") { AccountRow(form, locked, actions) }
        SectionCard("UPI", "upi", Modifier.cardMargin(), icon = "💳", hint = "from sheet", collapsible = false) { UpiBox(form) }
        SectionCard("Booking checkpoints", "checkpoints", Modifier.cardMargin(), icon = "🧭", hint = progress.label, collapsible = false) {
            CheckpointTimeline(progress.checkpoints, Modifier.padding(top = 4.dp))
        }
    }
}

/** Status text and the one Login / Logout toggle button. */
@Composable
private fun AccountRow(form: RunFormState, locked: Boolean, actions: RunActions) {
    val c = Ui.colors
    val s = form.session
    val loggedIn = form.loggedIn
    val line = c.soft
    Row(
        // Dashed line above, like the design's `.row`.
        Modifier.fillMaxWidth()
            .drawBehind {
                drawLine(
                    line, Offset(0f, 0f), Offset(size.width, 0f), strokeWidth = 1.dp.toPx(),
                    pathEffect = PathEffect.dashPathEffect(floatArrayOf(3.dp.toPx(), 3.dp.toPx())),
                )
            }
            .padding(vertical = 4.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Column(Modifier.weight(1f)) {
            Text("Status", color = c.muted, fontSize = 12.sp)
            if (loggedIn && s != null) {
                Text("Logged in · userId ${s.userId}", color = c.ok, fontSize = 12.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.testTag("session-status"))
                keepAliveText(s, form.nowMs)?.let { Text(it, color = c.hint, fontSize = 10.sp) }
            } else if (s != null) {
                Text("Logged in as another user (${s.username})", color = c.amber, fontSize = 12.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.testTag("session-status"))
            } else {
                Text("Not logged in", color = c.red, fontSize = 12.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.testTag("session-status"))
            }
        }
        val enabled = if (loggedIn) !locked else (!locked && form.username.isNotBlank())
        val label = if (loggedIn) "Logout" else "Login"
        Text(
            label,
            color = if (loggedIn) c.dangerText else c.chipOnText,
            fontSize = 12.sp, fontWeight = FontWeight.Bold,
            modifier = Modifier
                .clip(RoundedCornerShape(10.dp))
                .background(
                    when {
                        !enabled -> c.soft
                        loggedIn -> c.dangerBg
                        else -> c.chipOn
                    },
                )
                .clickable(enabled = enabled, role = Role.Button) { if (loggedIn) actions.onLogout() else actions.onLogin() }
                .testTag("ttd-toggle")
                .padding(horizontal = 14.dp, vertical = 8.dp),
        )
    }
}

@Composable
private fun UpiBox(form: RunFormState) {
    val c = Ui.colors
    val upi = form.upi
    val upiBorder = c.fieldBorder
    Row(
        Modifier.fillMaxWidth().padding(top = 6.dp)
            .clip(RoundedCornerShape(10.dp))
            .background(c.logBg)
            .drawBehind {
                // Design `.upi`: 1px dashed border.
                val w = 1.dp.toPx()
                drawRoundRect(
                    upiBorder, topLeft = Offset(w / 2, w / 2), size = Size(size.width - w, size.height - w),
                    cornerRadius = CornerRadius(10.dp.toPx()),
                    style = Stroke(width = w, pathEffect = PathEffect.dashPathEffect(floatArrayOf(3.dp.toPx(), 3.dp.toPx()))),
                )
            }
            .padding(horizontal = 10.dp, vertical = 8.dp),
        horizontalArrangement = Arrangement.SpaceBetween,
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Column(Modifier.weight(1f)) {
            Text("VPA", color = c.hint, fontSize = 10.sp)
            Text(
                when {
                    upi == null -> UNAVAILABLE
                    form.showUpi -> upi
                    else -> maskUpi(upi)
                },
                color = if (upi == null) c.hint else c.text, fontSize = 14.sp, fontWeight = FontWeight.Bold,
                modifier = Modifier.testTag("upi-value"),
            )
        }
        if (upi != null) CopyButton(upi, tag = "copy-upi")
    }
}

@Composable
private fun ExactAlarmCard(busy: Boolean, actions: RunActions) {
    val c = Ui.colors
    SectionCard("Exact alarms are not allowed", "exact-alarm", Modifier.cardMargin(), icon = "⚠", collapsible = false) {
        Column(Modifier.padding(top = 4.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Text(
                "The quota opens many hours from now, so the app would wake itself shortly before it. " +
                    "Allow exact alarms for this app, then press Start booking again.",
                color = c.text, fontSize = 12.sp,
            )
            Text(
                "Allow exact alarms", color = c.chipOnText, fontSize = 12.sp, fontWeight = FontWeight.Bold,
                modifier = Modifier.clip(RoundedCornerShape(10.dp)).background(c.chipOn)
                    .clickable(role = Role.Button, onClick = actions.onAllowExactAlarms)
                    .padding(horizontal = 14.dp, vertical = 8.dp),
            )
            Text(
                "Starting now instead keeps the run active for hours. Android stops background data sync " +
                    "after 6 hours per day, so the run may be stopped before the release.",
                color = c.muted, fontSize = 11.sp,
            )
            Text(
                "Start now anyway", color = c.text, fontSize = 12.sp, fontWeight = FontWeight.Bold,
                modifier = Modifier.clip(RoundedCornerShape(10.dp)).background(c.soft)
                    .clickable(enabled = !busy, role = Role.Button, onClick = actions.onStartNow)
                    .padding(horizontal = 14.dp, vertical = 8.dp),
            )
        }
    }
}

@Composable
private fun LiveRun(form: RunFormState, run: RunUiState, actions: RunActions, modifier: Modifier) {
    val c = Ui.colors
    val progress = runCheckpoints(form, run)
    val current = progress.checkpoints.firstOrNull { it.state == CheckpointState.Current }
    ScreenFrame(
        modifier,
        bar = { ActionBar("Stop run", trailing = "■", trailingColor = androidx.compose.ui.graphics.Color.White, background = c.barDanger, onClick = actions.onStop) },
    ) {
        ScreenHeader("Run #${run.runId} · live", hint = current?.let { "● ${it.title.lowercase(Locale.US)}" } ?: "● running", hintColor = c.amber)
        SectionCard(
            run.summary.username ?: form.username.ifEmpty { UNAVAILABLE }, "live-account", Modifier.cardMargin(),
            icon = "🛕", hint = if (form.loggedIn) "logged in" else "session", hintColor = if (form.loggedIn) c.ok else c.muted, collapsible = false,
        ) {
            val tickets = "${form.pilgrims.size} tickets"
            val upi = form.upi?.let { if (form.showUpi) it else maskUpi(it) } ?: UNAVAILABLE
            KeyValueRow("${form.tab.ifEmpty { UNAVAILABLE }} · ${form.gateway} · $tickets", "UPI $upi")
        }
        SectionCard("Booking checkpoints", "checkpoints", Modifier.cardMargin(), icon = "🧭", hint = progress.label, collapsible = false) {
            CheckpointTimeline(progress.checkpoints, Modifier.padding(top = 4.dp))
        }
        SectionCard("Live log", "live-log", Modifier.cardMargin(), icon = "📜", hint = "auto-scroll", collapsible = false) {
            LogBox(run.lines.takeLast(12))
        }
    }
}

@Composable
private fun LogBox(lines: List<String>) {
    val c = Ui.colors
    Column(
        Modifier.fillMaxWidth().padding(top = 4.dp).clip(RoundedCornerShape(8.dp)).background(c.logBg).padding(8.dp).testTag("live-log-lines"),
    ) {
        if (lines.isEmpty()) Text("No output yet", color = c.hint, fontSize = 10.5.sp, fontFamily = FontFamily.Monospace)
        // One line per transcript line, cut with "…" as in the design's live log.
        for (l in lines) {
            Text(
                l, color = c.logText, fontSize = 10.5.sp, fontFamily = FontFamily.Monospace, lineHeight = 16.sp,
                maxLines = 1, overflow = androidx.compose.ui.text.style.TextOverflow.Ellipsis,
            )
        }
    }
}

@Composable
private fun RunResultView(form: RunFormState, run: RunUiState, actions: RunActions, modifier: Modifier) {
    val c = Ui.colors
    val snap = run.summary
    val r = snap.result
    val progress = runCheckpoints(form, run)
    val failed = progress.failed
    val success = r.status == "success"
    val race = parseRaceInfo(run.lines)
    val suggestions = suggestionsFor(snap, run.lines)
    ScreenFrame(modifier) {
        ScreenHeader("Run #${run.runId} · result", hint = "exit ${run.exitCode ?: "?"}")
        val (bg, fg) = if (success) c.okBg to c.okText else c.dangerBg to c.dangerText
        Column(
            Modifier.cardMargin().fillMaxWidth().clip(RoundedCornerShape(12.dp)).background(bg).padding(12.dp).testTag("result-banner"),
        ) {
            Text(
                when {
                    success -> "✓ ${r.title}"
                    failed != null -> "✕ Stopped at checkpoint ${failed.n} · ${failed.title}"
                    else -> "✕ ${r.title}"
                },
                color = fg, fontSize = 12.sp, fontWeight = FontWeight.SemiBold,
            )
            val detail = buildString {
                r.ttdMessage?.takeIf { it.isNotBlank() }?.let { append("TTD: \"$it\". ") }
                if (r.message.isNotBlank()) append(r.message)
            }
            if (detail.isNotBlank()) Text(detail, color = fg, fontSize = 11.5.sp)
        }
        SectionCard("Booking checkpoints", "checkpoints", Modifier.cardMargin(), icon = "🧭", hint = progress.label, collapsible = false) {
            CheckpointTimeline(progress.checkpoints, Modifier.padding(top = 4.dp))
        }
        SectionCard("Timing", "timing", Modifier.cardMargin(), icon = "⏱") {
            KeyValueRow("Nonce time", race.nonceMs?.let { "$it ms" } ?: UNAVAILABLE, tone = if (race.nonceMs == null) Tone.Muted else Tone.Normal, tag = "nonce")
            KeyValueRow("Quota open gap", snap.quotaOpenGapMs?.let { "$it ms" } ?: UNAVAILABLE, tone = if (snap.quotaOpenGapMs == null) Tone.Muted else Tone.Normal, tag = "gap")
            KeyValueRow("Clock offset", snap.clockOffsetMs?.let { "$it ms" } ?: UNAVAILABLE, tone = if (snap.clockOffsetMs == null) Tone.Muted else Tone.Normal, tag = "offset")
            snap.orderId?.let { KeyValueRow("Order", it, tag = "order") }
        }
        SectionCard("Sheet updates", "sheet-updates", Modifier.cardMargin(), icon = "📊") {
            KeyValueRow("Username lock", if (form.lockHeld) "still held" else "released", tone = if (form.lockHeld) Tone.Amber else Tone.Ok, tag = "lock")
            KeyValueRow("Marked booked in sheet", UNAVAILABLE, tone = Tone.Muted, tag = "marked")
            KeyValueRow("Login Details row", UNAVAILABLE, tone = Tone.Muted, tag = "login-details")
        }
        if (suggestions.isNotEmpty()) {
            SectionCard("Suggestions", "suggestions", Modifier.cardMargin(), icon = "💡", collapsible = false) {
                for (s in suggestions) Text("• ${s.text}", color = c.text, fontSize = 12.sp, modifier = Modifier.padding(top = 3.dp))
            }
        }
        Row(Modifier.cardMargin().fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            ResultButton("View full log", dark = false, Modifier.weight(1f), actions.onViewLog)
            ResultButton("New booking", dark = true, Modifier.weight(1f), actions.onNewBooking)
        }
    }
}

@Composable
private fun ResultButton(label: String, dark: Boolean, modifier: Modifier, onClick: () -> Unit) {
    val c = Ui.colors
    Text(
        label,
        color = if (dark) c.chipOnText else c.text, fontSize = 12.sp, fontWeight = FontWeight.Bold,
        textAlign = androidx.compose.ui.text.style.TextAlign.Center,
        modifier = modifier.clip(RoundedCornerShape(10.dp)).background(if (dark) c.chipOn else c.soft)
            .clickable(role = Role.Button, onClick = onClick).padding(9.dp),
    )
}

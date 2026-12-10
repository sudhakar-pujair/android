package com.srivani.booking.ui

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.background
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.srivani.booking.data.AppSettings
import com.srivani.booking.data.RunLogEntry
import com.srivani.booking.domain.RunOutcome
import com.srivani.booking.domain.RunStats
import com.srivani.booking.domain.RunUiState
import com.srivani.booking.domain.maskId
import com.srivani.booking.domain.maskUpi
import com.srivani.booking.ui.components.ActionBar
import com.srivani.booking.ui.components.Chip
import com.srivani.booking.ui.components.KeyValueRow
import com.srivani.booking.ui.components.ScreenFrame
import com.srivani.booking.ui.components.ScreenHeader
import com.srivani.booking.ui.components.SectionCard
import com.srivani.booking.ui.components.Tone
import com.srivani.booking.ui.components.UNAVAILABLE
import com.srivani.booking.ui.components.cardMargin

/** Filter chips of Overview and the sections each one shows. */
enum class OverviewFilter(val label: String) { All("All"), Run("Run"), Account("Account"), Quota("Quota"), History("History") }

/** Sections of Overview. Pilgrims shows under All only. */
enum class OverviewSection { Countdown, Account, Quota, History, Pilgrims }

fun sectionsFor(filter: OverviewFilter): Set<OverviewSection> = when (filter) {
    OverviewFilter.All -> OverviewSection.entries.toSet()
    OverviewFilter.Run -> setOf(OverviewSection.Countdown)
    OverviewFilter.Account -> setOf(OverviewSection.Account)
    OverviewFilter.Quota -> setOf(OverviewSection.Quota)
    OverviewFilter.History -> setOf(OverviewSection.History)
}

class OverviewActions(
    val onOpenRun: () -> Unit = {},
    val onOpenPilgrims: () -> Unit = {},
    val onOpenHistory: () -> Unit = {},
    val onOpenAccount: () -> Unit = {},
    val onOpenQuota: () -> Unit = {},
)

@Composable
fun OverviewScreen(
    form: RunFormState,
    run: RunUiState,
    settings: AppSettings,
    stats: RunStats?,
    lastRun: RunLogEntry?,
    actions: OverviewActions,
    modifier: Modifier = Modifier,
) {
    val c = Ui.colors
    var filterName by rememberSaveable { mutableStateOf(OverviewFilter.All.name) }
    val filter = OverviewFilter.valueOf(filterName)
    val shown = sectionsFor(filter)
    val live = run.running && run.booking
    ScreenFrame(
        modifier,
        bar = {
            val sch = form.scheduled
            when {
                live -> ActionBar("Run in progress", trailing = "open ›", onClick = actions.onOpenRun)
                sch != null -> ActionBar("Booking scheduled", trailing = "starts ${sch.fireAt} ✓", onClick = actions.onOpenRun)
                form.loggedIn -> ActionBar("Ready to book", trailing = "start ›", onClick = actions.onOpenRun)
                else -> ActionBar("No booking scheduled", trailing = "open Run ›", onClick = actions.onOpenRun)
            }
        },
    ) {
        ScreenHeader("Overview", hint = "auto-refresh · 2 s")
        Row(
            Modifier.padding(horizontal = 12.dp).fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            for (f in OverviewFilter.entries) Chip(f.label, filter == f, { filterName = f.name })
        }
        if (OverviewSection.Countdown in shown) CountdownSection(form, run, settings)
        if (OverviewSection.Account in shown) AccountSection(form, run, actions)
        if (OverviewSection.Quota in shown) QuotaSection(form, run, settings, actions)
        if (OverviewSection.History in shown) HistorySection(stats, lastRun, live || form.scheduled != null, actions)
        if (OverviewSection.Pilgrims in shown) PilgrimsSection(form, actions)
    }
}

private fun unavailable(v: String?): Pair<String, Tone> = if (v.isNullOrBlank()) UNAVAILABLE to Tone.Muted else v to Tone.Normal

@Composable
private fun CountdownSection(form: RunFormState, run: RunUiState, settings: AppSettings) {
    val sch = form.scheduled
    val snap = run.summary
    val live = run.running && run.booking
    val remaining = when {
        live -> snap.countdown
        sch?.releaseEpochMs != null -> formatCountdown(sch.releaseEpochMs - form.nowMs)
        else -> null
    }
    val release = sch?.release ?: snap.quota.releaseTime
    SectionCard("Countdown", "countdown", Modifier.cardMargin(), icon = "⏱", hint = remaining ?: UNAVAILABLE) {
        unavailable(release).let { (v, t) -> KeyValueRow("Release (TTD)", v, tone = t, tag = "release") }
        KeyValueRow("Fires at (local)", UNAVAILABLE, tone = Tone.Muted, tag = "fires")
        unavailable(snap.clockOffsetMs?.let { "$it ms" }).let { (v, t) -> KeyValueRow("Clock offset", v, tone = t, tag = "offset") }
        if (sch != null) {
            KeyValueRow("Service starts", "${sch.fireAt} (${sch.lead} before)", tone = Tone.Amber, tag = "service-start")
        } else {
            KeyValueRow("Service starts", UNAVAILABLE, tone = Tone.Muted, tag = "service-start")
        }
    }
}

@Composable
private fun AccountSection(form: RunFormState, run: RunUiState, actions: OverviewActions) {
    val s = form.session
    SectionCard("Account & session", "account", Modifier.cardMargin(), icon = "👤") {
        val name = form.username.ifBlank { run.summary.username.orEmpty() }.ifBlank { s?.username.orEmpty() }
        unavailable(name).let { (v, t) -> KeyValueRow("Username", v, tone = t, tag = "username") }
        if (s != null && (form.username.isBlank() || form.loggedIn)) {
            KeyValueRow(
                "TTD session",
                "saved" + (keepAliveText(s, form.nowMs)?.let { " · $it" } ?: ""),
                tone = Tone.Ok, tag = "session",
            )
        } else {
            KeyValueRow("TTD session", if (s == null) "not logged in" else "other user (${s.username})", tone = Tone.Red, tag = "session")
        }
        KeyValueRow(
            "Sheet lock",
            if (form.lockHeld) "held by this phone" else "not held",
            tone = if (form.lockHeld) Tone.Ok else Tone.Muted, tag = "lock",
        )
        val upi = form.upi?.let { if (form.showUpi) it else maskUpi(it) }
        unavailable(upi).let { (v, t) -> KeyValueRow("UPI", v, tone = t, tag = "upi") }
        OpenLink("Open Account ›", "open-account", actions.onOpenAccount)
    }
}

@Composable
private fun QuotaSection(form: RunFormState, run: RunUiState, settings: AppSettings, actions: OverviewActions) {
    val q = run.summary.quota
    val need = form.pilgrims.size
    SectionCard("Quota & booking", "quota", Modifier.cardMargin(), icon = "🎟") {
        val avail = q.available
        val availTone = avail?.toIntOrNull()?.let { if (need > 0 && it < need) Tone.Red else Tone.Ok } ?: Tone.Muted
        KeyValueRow("Available / need", if (avail == null) UNAVAILABLE else "$avail / $need", tone = availTone, tag = "available")
        val sp = if (q.success == null && q.pending == null) null else "${q.success ?: UNAVAILABLE} · ${q.pending ?: UNAVAILABLE}"
        unavailable(sp).let { (v, t) -> KeyValueRow("Success · Pending", v, tone = t, tag = "success-pending") }
        KeyValueRow("Bank · Amount", "${run.summary.bank?.name ?: form.gateway} · $UNAVAILABLE", tag = "bank-amount")
        val race = settings.continueRaceCount?.toString() ?: UNAVAILABLE
        val mode = if (settings.continueParallel) "parallel" else "sequential"
        val lead = settings.continueLeadMs?.let { "$it ms" } ?: UNAVAILABLE
        KeyValueRow("Race · Mode · Lead", "$race · $mode · $lead", tag = "race")
        OpenLink("Open Quota ›", "open-quota", actions.onOpenQuota)
    }
}

@Composable
private fun HistorySection(stats: RunStats?, lastRun: RunLogEntry?, nowCell: Boolean, actions: OverviewActions) {
    val c = Ui.colors
    SectionCard("Last 7 runs", "history", Modifier.cardMargin(), icon = "📈") {
        Row(Modifier.fillMaxWidth().padding(top = 4.dp), horizontalArrangement = Arrangement.spacedBy(3.dp)) {
            val cells = stats?.last.orEmpty()
            for (o in cells) {
                val (bg, glyph) = when (o) {
                    RunOutcome.Booked -> c.okFill to "✓"
                    RunOutcome.Failed -> c.redFill to "✕"
                    RunOutcome.Unknown -> c.amberFill to "!"
                }
                HistCell(glyph, bg, c.chipOnText, Modifier.weight(1f))
            }
            if (nowCell) HistCell("now", c.fieldBorder, c.muted, Modifier.weight(1f))
            val filler = 7 - cells.size - (if (nowCell) 1 else 0)
            for (i in 0 until filler.coerceAtLeast(0)) Box(Modifier.weight(1f))
        }
        if (stats == null || stats.total == 0) {
            KeyValueRow("Last result", "no runs yet", tone = Tone.Muted, tag = "last-result")
        } else {
            val tone = when (lastRun?.resultStatus?.let { com.srivani.booking.domain.outcomeOf(it) }) {
                RunOutcome.Booked -> Tone.Ok
                RunOutcome.Failed -> Tone.Red
                else -> Tone.Amber
            }
            KeyValueRow("Last result", lastRun?.let { it.resultTitle.ifBlank { UNAVAILABLE } } ?: UNAVAILABLE, tone = tone, tag = "last-result")
            KeyValueRow("Success rate", stats.successRate ?: UNAVAILABLE, tag = "success-rate")
        }
        Text(
            "Open History ›", color = c.muted, fontSize = 12.sp,
            modifier = Modifier.fillMaxWidth().clickable(role = Role.Button, onClick = actions.onOpenHistory).padding(top = 6.dp).testTag("open-history"),
        )
    }
}

@Composable
private fun HistCell(glyph: String, bg: androidx.compose.ui.graphics.Color, fg: androidx.compose.ui.graphics.Color, modifier: Modifier) {
    Box(
        modifier.height(22.dp).clip(RoundedCornerShape(4.dp)).background(bg),
        contentAlignment = Alignment.Center,
    ) { Text(glyph, color = fg, fontSize = 9.sp, textAlign = TextAlign.Center) }
}

@Composable
private fun PilgrimsSection(form: RunFormState, actions: OverviewActions) {
    val c = Ui.colors
    SectionCard("Pilgrims (${form.pilgrims.size})", "pilgrims", Modifier.cardMargin(), icon = "🧑‍🤝‍🧑", initiallyExpanded = false) {
        if (form.pilgrims.isEmpty()) KeyValueRow("Pilgrims", UNAVAILABLE, tone = Tone.Muted)
        for ((i, p) in form.pilgrims.withIndex()) {
            val id = if (form.showAadhaar) p.idProofNumber else maskId(p.idProofNumber)
            KeyValueRow(p.name, "${p.age} · ${p.gender} · $id", tag = "pilgrim-$i")
        }
        Text(
            "Open Pilgrims ›", color = c.muted, fontSize = 12.sp,
            modifier = Modifier.fillMaxWidth().clickable(role = Role.Button, onClick = actions.onOpenPilgrims).padding(top = 6.dp).testTag("open-pilgrims"),
        )
    }
}

@Composable
private fun OpenLink(label: String, tag: String, onClick: () -> Unit) {
    Text(
        label, color = Ui.colors.muted, fontSize = 12.sp,
        modifier = Modifier.fillMaxWidth().clickable(role = Role.Button, onClick = onClick).padding(top = 6.dp).testTag(tag),
    )
}

package com.srivani.booking.ui

import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import com.srivani.booking.data.AppSettings
import com.srivani.booking.domain.RunUiState
import com.srivani.booking.domain.StartPlanner
import com.srivani.booking.ui.components.KeyValueRow
import com.srivani.booking.ui.components.ScreenFrame
import com.srivani.booking.ui.components.ScreenHeader
import com.srivani.booking.ui.components.SectionCard
import com.srivani.booking.ui.components.Tone
import com.srivani.booking.ui.components.UNAVAILABLE
import com.srivani.booking.ui.components.cardMargin
import java.time.Instant
import java.time.format.DateTimeFormatter
import java.util.Locale

private val DAY = DateTimeFormatter.ofPattern("dd-MMM-yyyy", Locale.US).withZone(StartPlanner.IST)

private fun val_(v: String?): Pair<String, Tone> = if (v.isNullOrBlank()) UNAVAILABLE to Tone.Muted else v to Tone.Normal

/**
 * The Quota page. Numbers come from the last engine run (or the schedule); anything the engine has not printed
 * shows "unavailable". [onRefresh] re-reads the state, it does not start a network call.
 */
@Composable
fun QuotaScreen(
    form: RunFormState,
    run: RunUiState,
    settings: AppSettings,
    onRefresh: () -> Unit,
    onBack: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val q = run.summary.quota
    val snap = run.summary
    val sch = form.scheduled
    ScreenFrame(modifier) {
        ScreenHeader("Quota", hint = "from the last run", trailing = { BackLink(onBack) })
        SectionCard(
            "Today · ${DAY.format(Instant.ofEpochMilli(form.nowMs))}", "quota-today", Modifier.cardMargin(), icon = "🎟",
            hint = "↻ Refresh", collapsible = false, onHeaderClick = onRefresh,
        ) {
            val avail = q.available
            val need = form.pilgrims.size
            val availTone = avail?.toIntOrNull()?.let { if (need > 0 && it < need) Tone.Red else Tone.Ok } ?: Tone.Muted
            KeyValueRow("Available", avail ?: UNAVAILABLE, tone = availTone, tag = "quota-available")
            KeyValueRow("Released", UNAVAILABLE, tone = Tone.Muted, tag = "quota-released")
            val ok = val_(q.success); val pend = val_(q.pending)
            KeyValueRow("Success", ok.first, tone = if (ok.second == Tone.Muted) Tone.Muted else Tone.Ok, tag = "quota-success")
            KeyValueRow("Payment pending", pend.first, tone = if (pend.second == Tone.Muted) Tone.Muted else Tone.Amber, tag = "quota-pending")
            KeyValueRow("Failed", UNAVAILABLE, tone = Tone.Muted, tag = "quota-failed")
        }
        SectionCard("Release", "quota-release", Modifier.cardMargin(), icon = "⏰") {
            val rel = val_(sch?.release ?: q.releaseTime)
            KeyValueRow("Quota release time", rel.first, tone = rel.second, tag = "quota-release-time")
            val slot = val_(q.reporting)
            KeyValueRow("Reporting time (slot)", slot.first, tone = slot.second, tag = "quota-slot")
            KeyValueRow("Website timer", UNAVAILABLE, tone = Tone.Muted, tag = "quota-timer")
            val refresh = if (!settings.quotaRefresh) "off" else settings.quotaRefreshSeconds?.let { "$it s" } ?: UNAVAILABLE
            KeyValueRow("Refresh before release", refresh, tone = if (refresh == UNAVAILABLE) Tone.Muted else Tone.Normal, tag = "quota-refresh-before")
        }
        SectionCard("Amounts", "quota-amounts", Modifier.cardMargin(), icon = "💰") {
            KeyValueRow("Donation range", UNAVAILABLE, tone = Tone.Muted, tag = "quota-donation")
            KeyValueRow("Darshan / person", UNAVAILABLE, tone = Tone.Muted, tag = "quota-darshan")
            val n = form.pilgrims.size
            KeyValueRow("Persons allowed", if (n > 0) "$UNAVAILABLE (need $n)" else UNAVAILABLE, tone = Tone.Muted, tag = "quota-persons")
        }
        SectionCard("Clock", "quota-clock", Modifier.cardMargin(), icon = "🕐") {
            val off = val_(snap.clockOffsetMs?.let { "$it ms" })
            KeyValueRow("TTD offset", off.first, tone = off.second, tag = "quota-offset")
            KeyValueRow("Uncertainty", UNAVAILABLE, tone = Tone.Muted, tag = "quota-uncertainty")
            KeyValueRow("Fires at (local)", UNAVAILABLE, tone = Tone.Muted, tag = "quota-fires")
        }
    }
}

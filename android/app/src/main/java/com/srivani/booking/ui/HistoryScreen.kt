package com.srivani.booking.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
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
import com.srivani.booking.data.RunLogEntry
import com.srivani.booking.domain.HistoryFilter
import com.srivani.booking.domain.RunOutcome
import com.srivani.booking.domain.StatsRun
import com.srivani.booking.domain.computeRunStats
import com.srivani.booking.domain.filterRuns
import com.srivani.booking.domain.outcomeOf
import com.srivani.booking.ui.components.Chip
import com.srivani.booking.ui.components.KeyValueRow
import com.srivani.booking.ui.components.ScreenFrame
import com.srivani.booking.ui.components.ScreenHeader
import com.srivani.booking.ui.components.SectionCard
import com.srivani.booking.ui.components.Tone
import com.srivani.booking.ui.components.UNAVAILABLE
import com.srivani.booking.ui.components.cardMargin
import java.time.OffsetDateTime
import java.time.format.DateTimeFormatter
import java.util.Locale

private val ROW_TIME = DateTimeFormatter.ofPattern("dd MMM · HH:mm", Locale.US)

/** `10 Dec · 09:03` from the run's IST start stamp, or the file name when it has none. */
internal fun runTime(r: RunLogEntry): String =
    try { ROW_TIME.format(OffsetDateTime.parse(r.startedAt)) } catch (_: Exception) { r.startedAt ?: r.name }

/** Saved runs with All/Booked/Failed/Unknown filters, the last-7 strip, success rate and average nonce time. */
@Composable
fun HistoryScreen(
    runs: List<RunLogEntry>,
    stats: Map<String, StatsRun>,
    onOpen: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    val c = Ui.colors
    var filterName by rememberSaveable { mutableStateOf(HistoryFilter.All.name) }
    val filter = HistoryFilter.valueOf(filterName)
    val summary = computeRunStats(runs.map { stats[it.name] ?: StatsRun(it.name, outcomeOf(it.resultStatus), null) })
    ScreenFrame(modifier) {
        ScreenHeader("History", hint = "${runs.size} runs saved")
        Row(Modifier.padding(horizontal = 12.dp).fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            for (f in HistoryFilter.entries) Chip(f.name, filter == f, { filterName = f.name })
        }
        SectionCard("Last 7 runs", "history-last7", Modifier.cardMargin(), icon = "📈", collapsible = false) {
            Row(Modifier.fillMaxWidth().padding(top = 4.dp), horizontalArrangement = Arrangement.spacedBy(3.dp)) {
                for (o in summary.last) {
                    val (bg, glyph) = when (o) {
                        RunOutcome.Booked -> c.okFill to "✓"
                        RunOutcome.Failed -> c.redFill to "✕"
                        RunOutcome.Unknown -> c.amberFill to "!"
                    }
                    Box(
                        Modifier.weight(1f).height(22.dp).clip(RoundedCornerShape(4.dp)).background(bg),
                        contentAlignment = Alignment.Center,
                    ) { Text(glyph, color = c.chipOnText, fontSize = 9.sp, textAlign = TextAlign.Center) }
                }
                for (i in 0 until (7 - summary.last.size)) Box(Modifier.weight(1f))
            }
            KeyValueRow("Success rate", summary.successRate ?: UNAVAILABLE, tone = if (summary.successRate == null) Tone.Muted else Tone.Normal, tag = "history-rate")
            KeyValueRow("Avg nonce at release", summary.avgNonceLabel ?: UNAVAILABLE, tone = if (summary.avgNonceLabel == null) Tone.Muted else Tone.Normal, tag = "history-nonce")
        }
        val shown = filterRuns(runs, filter)
        if (shown.isEmpty()) {
            Text("No saved runs", color = c.muted, fontSize = 12.sp, modifier = Modifier.padding(horizontal = 14.dp).testTag("history-empty"))
        }
        for (r in shown) {
            val tone = when (outcomeOf(r.resultStatus)) {
                RunOutcome.Booked -> c.ok
                RunOutcome.Failed -> c.red
                RunOutcome.Unknown -> c.amber
            }
            Row(
                Modifier.cardMargin().fillMaxWidth()
                    .clip(RoundedCornerShape(12.dp))
                    .background(c.card)
                    .clickable(role = Role.Button) { onOpen(r.name) }
                    .testTag("run-${r.name}")
                    .padding(horizontal = 12.dp, vertical = 9.dp),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                androidx.compose.foundation.layout.Column(Modifier.weight(1f)) {
                    Text(runTime(r), color = c.text, fontSize = 12.sp, fontWeight = FontWeight.SemiBold)
                    Text("${r.username ?: UNAVAILABLE} · ${r.bank ?: UNAVAILABLE}", color = c.muted, fontSize = 11.sp)
                }
                Text("${r.resultTitle.ifBlank { UNAVAILABLE }} ›", color = tone, fontSize = 12.sp, fontWeight = FontWeight.SemiBold)
            }
        }
    }
}

package com.srivani.booking.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import java.time.Instant
import java.time.format.DateTimeFormatter
import com.srivani.booking.domain.Pilgrim
import com.srivani.booking.domain.RunUiState
import com.srivani.booking.domain.ScheduledStart
import com.srivani.booking.domain.StartPlanner
import com.srivani.booking.domain.maskId
import com.srivani.booking.domain.maskUpi

/** Load state of the pilgrims/UPI preview. */
sealed interface PreviewState {
    data object Idle : PreviewState
    data object Loading : PreviewState
    data class Error(val message: String) : PreviewState
}

/** A start waiting for its exact alarm, as shown in the Scheduled card. */
data class ScheduledInfo(val fireAt: String, val release: String, val lead: String) {
    companion object {
        private val HM = DateTimeFormatter.ofPattern("HH:mm").withZone(StartPlanner.IST)
        private val HMS = DateTimeFormatter.ofPattern("HH:mm:ss").withZone(StartPlanner.IST)

        fun from(s: ScheduledStart): ScheduledInfo {
            val leadSec = (s.releaseEpochMs - s.fireAtMs) / 1000
            return ScheduledInfo(
                HM.format(Instant.ofEpochMilli(s.fireAtMs)),
                HMS.format(Instant.ofEpochMilli(s.releaseEpochMs)),
                if (leadSec >= 120) "${leadSec / 60} min" else "$leadSec s",
            )
        }
    }
}

/** Everything the Run screen shows and edits. */
data class RunFormState(
    val username: String = "",
    val usernames: List<String> = emptyList(),
    val tab: String = "",
    val tabs: List<String> = emptyList(),
    val gateway: String = "UNION",
    val pilgrims: List<Pilgrim> = emptyList(),
    val upi: String? = null,
    val showUpi: Boolean = false,
    val preview: PreviewState = PreviewState.Idle,
    val noNtp: Boolean = false,
    val showAadhaar: Boolean = false,
    val quotaRefresh: Boolean = true,
    val continueParallel: Boolean = true,
    val sessionLabel: String? = null,
    val busy: Boolean = false,
    val scheduled: ScheduledInfo? = null,
    /** The release is far away but exact alarms are not allowed: show the prompt instead of scheduling. */
    val needsExactAlarm: Boolean = false,
    val message: String? = null,
)

class RunActions(
    val onUsername: (String) -> Unit = {},
    val onLoadUsernames: () -> Unit = {},
    val onTab: (String) -> Unit = {},
    val onGateway: (String) -> Unit = {},
    val onShowUpi: (Boolean) -> Unit = {},
    val onRefreshPreview: () -> Unit = {},
    val onNoNtp: (Boolean) -> Unit = {},
    val onShowAadhaar: (Boolean) -> Unit = {},
    val onQuotaRefresh: (Boolean) -> Unit = {},
    val onParallel: (Boolean) -> Unit = {},
    val onLogin: () -> Unit = {},
    val onLogout: () -> Unit = {},
    val onStart: () -> Unit = {},
    val onStop: () -> Unit = {},
    val onCancelScheduled: () -> Unit = {},
    val onAllowExactAlarms: () -> Unit = {},
    val onStartNow: () -> Unit = {},
)

@Composable
fun RunScreen(form: RunFormState, run: RunUiState, actions: RunActions, modifier: Modifier = Modifier) {
    Column(
        modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Text("Run", style = MaterialTheme.typography.headlineSmall)
        val locked = run.running || form.busy || form.scheduled != null
        OutlinedTextField(
            form.username, actions.onUsername, Modifier.fillMaxWidth(),
            label = { Text("Username") }, singleLine = true, enabled = !locked,
        )
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
            OutlinedButton(onClick = actions.onLoadUsernames, enabled = !locked) { Text("Load usernames") }
            Picker("Pick username", form.usernames, form.username, enabled = !locked && form.usernames.isNotEmpty(), onPick = actions.onUsername)
        }
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
            Text("Tab")
            Picker(form.tab.ifEmpty { "Select tab" }, form.tabs, form.tab, enabled = !locked && form.tabs.isNotEmpty(), onPick = actions.onTab)
            Text("Bank")
            Picker(form.gateway, listOf("UNION", "ICICI", "HDFC"), form.gateway, enabled = !locked, onPick = actions.onGateway)
        }
        PilgrimsCard(form, locked, actions)
        ToggleRow("Skip NTP clock sync", form.noNtp, !locked, actions.onNoNtp)
        ToggleRow("Show Aadhaar numbers", form.showAadhaar, !locked, actions.onShowAadhaar)
        ToggleRow("Refresh quota while waiting", form.quotaRefresh, !locked, actions.onQuotaRefresh)
        ToggleRow("Parallel continue", form.continueParallel, !locked, actions.onParallel)

        Text(form.sessionLabel ?: "Not logged in to TTD", style = MaterialTheme.typography.bodyMedium)
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Button(onClick = actions.onLogin, enabled = !locked) { Text("Log in") }
            Button(onClick = actions.onStart, enabled = !locked && form.sessionLabel != null) { Text("Start") }
            OutlinedButton(onClick = actions.onStop, enabled = run.running) { Text("Stop") }
            OutlinedButton(onClick = actions.onLogout, enabled = !locked && form.sessionLabel != null) { Text("Log out") }
        }
        form.message?.let { Text(it, color = MaterialTheme.colorScheme.error) }
        form.scheduled?.let { ScheduledCard(it, form.busy, actions) }
        if (form.needsExactAlarm) ExactAlarmCard(form.busy, actions)
        StatusCard(run)
        ResultCard(run)
    }
}

@Composable
private fun ScheduledCard(info: ScheduledInfo, busy: Boolean, actions: RunActions) {
    Card(Modifier.fillMaxWidth()) {
        Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Text("Scheduled", style = MaterialTheme.typography.titleMedium)
            Text("Scheduled start at ${info.fireAt} (release ${info.release} IST). The app will wake ${info.lead} before.")
            OutlinedButton(onClick = actions.onCancelScheduled, enabled = !busy) { Text("Cancel scheduled start") }
        }
    }
}

@Composable
private fun ExactAlarmCard(busy: Boolean, actions: RunActions) {
    Card(Modifier.fillMaxWidth()) {
        Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Text("Exact alarms are not allowed", style = MaterialTheme.typography.titleMedium)
            Text(
                "The quota opens many hours from now, so the app would wake itself shortly before it. " +
                    "Allow exact alarms for this app, then press Start again.",
            )
            Button(onClick = actions.onAllowExactAlarms) { Text("Allow exact alarms") }
            Text(
                "Starting now instead keeps the run active for hours. Android stops background data sync " +
                    "after 6 hours per day, so the run may be stopped before the release.",
                style = MaterialTheme.typography.bodySmall,
            )
            OutlinedButton(onClick = actions.onStartNow, enabled = !busy) { Text("Start now anyway") }
        }
    }
}

@Composable
private fun PilgrimsCard(form: RunFormState, locked: Boolean, actions: RunActions) {
    Card(Modifier.fillMaxWidth()) {
        Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween) {
                Text("Pilgrims", style = MaterialTheme.typography.titleMedium)
                OutlinedButton(onClick = actions.onRefreshPreview, enabled = !locked && form.preview != PreviewState.Loading) { Text("Refresh") }
            }
            Text("Tickets: ${form.pilgrims.size}")
            when (val p = form.preview) {
                PreviewState.Loading -> Text("Loading pilgrims...")
                is PreviewState.Error -> Text(p.message, color = MaterialTheme.colorScheme.error)
                PreviewState.Idle -> {}
            }
            for (p in form.pilgrims) {
                val id = if (form.showAadhaar) p.idProofNumber else maskId(p.idProofNumber)
                Text("${p.name} · ${p.age} · ${p.gender} · ${p.idProofType} $id")
            }
            form.upi?.let { upi ->
                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween) {
                    Text("UPI: ${if (form.showUpi) upi else maskUpi(upi)}")
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Text("Show UPI", style = MaterialTheme.typography.bodySmall)
                        Switch(checked = form.showUpi, onCheckedChange = actions.onShowUpi)
                    }
                }
            }
        }
    }
}

@Composable
private fun ToggleRow(label: String, checked: Boolean, enabled: Boolean, onChange: (Boolean) -> Unit) {
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween) {
        Text(label)
        Switch(checked = checked, onCheckedChange = onChange, enabled = enabled)
    }
}

@Composable
private fun Picker(label: String, options: List<String>, selected: String, enabled: Boolean, onPick: (String) -> Unit) {
    var open by remember { mutableStateOf(false) }
    OutlinedButton(onClick = { open = true }, enabled = enabled) { Text(label) }
    DropdownMenu(expanded = open, onDismissRequest = { open = false }) {
        for (o in options) {
            DropdownMenuItem(text = { Text(o) }, onClick = { open = false; onPick(o) })
        }
    }
}

@Composable
fun StatusCard(run: RunUiState) {
    val s = run.summary
    Card(Modifier.fillMaxWidth()) {
        Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Text("Status", style = MaterialTheme.typography.titleMedium)
            Text(
                when {
                    run.running -> "Running"
                    run.finished -> "Finished (exit ${run.exitCode ?: "?"})"
                    else -> "Idle"
                },
            )
            if (s.latest.isNotBlank()) Text(s.latest)
            s.countdown?.let { Text("Countdown: $it") }
            s.bank?.let { Text("Bank: ${it.name}") }
            s.orderId?.let { Text("Order: $it") }
            s.quota.available?.let { Text("Quota available: $it") }
            for (step in s.steps) {
                Text("${marker(step.status)} ${step.label}${if (step.detail.isNotBlank()) ": ${step.detail}" else ""}")
            }
        }
    }
}

private fun marker(status: String) = when (status) {
    "done" -> "[x]"
    "active" -> "[>]"
    "failed" -> "[!]"
    "skipped" -> "[-]"
    else -> "[ ]"
}

@Composable
fun ResultCard(run: RunUiState) {
    val r = run.summary.result
    Card(Modifier.fillMaxWidth()) {
        Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Text("Result", style = MaterialTheme.typography.titleMedium)
            Text(r.title)
            if (r.message.isNotBlank()) Text(r.message)
            r.ttdMessage?.let { Text("TTD: $it") }
        }
    }
}

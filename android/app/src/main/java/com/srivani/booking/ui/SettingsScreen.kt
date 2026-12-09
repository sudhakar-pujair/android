package com.srivani.booking.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.dp
import com.srivani.booking.data.ThemeMode

data class SettingsUiState(
    val theme: ThemeMode = ThemeMode.SYSTEM,
    val batteryExempt: Boolean = false,
    val exactAlarmsAllowed: Boolean = true,
    val sessionLabel: String? = null,
    val message: String? = null,
)

@Composable
fun SettingsScreen(
    state: SettingsUiState,
    onTheme: (ThemeMode) -> Unit,
    onRequestBatteryExemption: () -> Unit,
    onLogout: () -> Unit,
    modifier: Modifier = Modifier,
    onRequestExactAlarms: () -> Unit = {},
) {
    Column(
        modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Text("Settings", style = MaterialTheme.typography.headlineSmall)

        Text("Theme", style = MaterialTheme.typography.titleMedium)
        for ((mode, label) in listOf(ThemeMode.SYSTEM to "System", ThemeMode.LIGHT to "Light", ThemeMode.DARK to "Dark")) {
            Row(
                Modifier.fillMaxWidth().selectable(state.theme == mode, onClick = { onTheme(mode) }, role = Role.RadioButton),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                RadioButton(selected = state.theme == mode, onClick = null)
                Text(label, Modifier.padding(start = 8.dp))
            }
        }

        Text("Battery", style = MaterialTheme.typography.titleMedium)
        Text(
            if (state.batteryExempt) "Battery optimization: exempt (recommended)"
            else "Battery optimization: on. Android may pause a run with the screen off.",
        )
        if (!state.batteryExempt) {
            Button(onClick = onRequestBatteryExemption) { Text("Allow background activity") }
        }

        Text("Scheduled start", style = MaterialTheme.typography.titleMedium)
        Text(if (state.exactAlarmsAllowed) "Exact alarms: allowed" else "Exact alarms: not allowed")
        if (!state.exactAlarmsAllowed) {
            Button(onClick = onRequestExactAlarms) { Text("Allow exact alarms") }
        }
        Text("TTD session", style = MaterialTheme.typography.titleMedium)
        Text(state.sessionLabel ?: "Not logged in")
        if (state.sessionLabel != null) {
            OutlinedButton(onClick = onLogout) { Text("Log out") }
        }
        state.message?.let { Text(it, color = MaterialTheme.colorScheme.error) }
    }
}

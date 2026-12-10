package com.srivani.booking.ui

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.dp
import com.srivani.booking.data.RunLogEntry

/** A transcript opened from Recent runs. */
data class OpenedLog(val name: String, val text: String)

@Composable
fun LogsScreen(
    liveLines: List<String>,
    runs: List<RunLogEntry>,
    opened: OpenedLog?,
    onOpen: (String) -> Unit,
    onClose: () -> Unit,
    onDelete: (String) -> Unit,
    onRefresh: () -> Unit,
    modifier: Modifier = Modifier,
) {
    if (opened != null) {
        Column(modifier.fillMaxSize().padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Text(opened.name, style = MaterialTheme.typography.titleMedium)
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                OutlinedButton(onClick = onClose) { Text("Back") }
                OutlinedButton(onClick = { onDelete(opened.name) }) { Text("Delete") }
            }
            LazyColumn(Modifier.fillMaxWidth()) {
                items(opened.text.lines()) { Text(it, fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.bodySmall) }
            }
        }
        return
    }
    LazyColumn(modifier.fillMaxSize().padding(16.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        item { Text("History", style = MaterialTheme.typography.headlineSmall) }
        item { Text("Live output", style = MaterialTheme.typography.titleMedium) }
        if (liveLines.isEmpty()) {
            item { Text("No output yet") }
        } else {
            items(liveLines.takeLast(200)) { Text(it, fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.bodySmall) }
        }
        item { HorizontalDivider(Modifier.padding(vertical = 8.dp)) }
        item {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                Text("Recent runs", style = MaterialTheme.typography.titleMedium)
                OutlinedButton(onClick = onRefresh) { Text("Refresh") }
            }
        }
        if (runs.isEmpty()) item { Text("No saved runs") }
        items(runs, key = { it.name }) { r ->
            Column(Modifier.fillMaxWidth().clickable { onOpen(r.name) }.padding(vertical = 6.dp)) {
                Text("${r.startedAt ?: r.name} ${r.username.orEmpty()}")
                Text("${r.resultTitle}${if (r.resultMessage.isNotBlank()) ": ${r.resultMessage}" else ""}", style = MaterialTheme.typography.bodySmall)
            }
        }
    }
}

package com.srivani.booking.ui

import android.content.Context
import android.content.Intent
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.srivani.booking.domain.LogTab
import com.srivani.booking.domain.linesForTab
import com.srivani.booking.domain.redactForShare
import com.srivani.booking.ui.components.Chip

/** A transcript opened from History. */
data class OpenedLog(val name: String, val text: String)

/** Hand [text] (already redacted) to the share sheet. */
fun shareText(context: Context, text: String) {
    val send = Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, text)
    context.startActivity(Intent.createChooser(send, "Share run log").addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
}

/**
 * The log view of one saved run: Booking / Debug / Payment tabs in monospace, Share (redacted text only),
 * Delete. [share] receives the redacted text of the whole transcript.
 */
@Composable
fun LogsScreen(
    log: OpenedLog,
    onClose: () -> Unit,
    onDelete: (String) -> Unit,
    modifier: Modifier = Modifier,
    share: ((String) -> Unit)? = null,
) {
    val c = Ui.colors
    val context = LocalContext.current
    val doShare = share ?: { t: String -> shareText(context, t) }
    var tabName by remember { mutableStateOf(LogTab.Booking.name) }
    val tab = LogTab.valueOf(tabName)
    val safe = redactForShare(log.text)
    val lines = linesForTab(safe, tab)
    Column(modifier.fillMaxSize().background(c.bg).padding(top = 8.dp), verticalArrangement = Arrangement.spacedBy(7.dp)) {
        Row(Modifier.fillMaxWidth().padding(horizontal = 14.dp), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
            Text("‹ Back", color = c.muted, fontSize = 12.sp, modifier = Modifier.clickable(role = Role.Button, onClick = onClose).testTag("log-back").padding(vertical = 6.dp))
            Text("Run log", color = c.text, fontSize = 16.sp, fontWeight = FontWeight.Bold, modifier = Modifier.testTag("screen-title"))
            Row(horizontalArrangement = Arrangement.spacedBy(14.dp)) {
                Text("Delete", color = c.red, fontSize = 12.sp, modifier = Modifier.clickable(role = Role.Button) { onDelete(log.name) }.testTag("log-delete").padding(vertical = 6.dp))
                Text("Share", color = c.text, fontSize = 12.sp, fontWeight = FontWeight.Bold, modifier = Modifier.clickable(role = Role.Button) { doShare(safe) }.testTag("log-share").padding(vertical = 6.dp))
            }
        }
        Row(Modifier.padding(horizontal = 12.dp), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            for (t in LogTab.entries) Chip(t.label, tab == t, { tabName = t.name })
        }
        LazyColumn(
            Modifier.padding(horizontal = 10.dp).fillMaxWidth().weight(1f).clip(RoundedCornerShape(12.dp)).background(c.logBg).padding(10.dp).testTag("log-lines"),
        ) {
            itemsIndexed(lines) { _, l -> Text(l, color = c.logText, fontFamily = FontFamily.Monospace, fontSize = 10.sp) }
        }
    }
}

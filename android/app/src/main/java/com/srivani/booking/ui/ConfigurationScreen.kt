package com.srivani.booking.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import com.srivani.booking.data.AppSettings

/** Parses the form into settings, or returns an error message. */
fun parseConfiguration(
    base: AppSettings,
    doc: String,
    tabsText: String,
    webapp: String,
    loginDetails: String,
    raceCount: String,
    leadMs: String,
    quotaSeconds: String,
    leadMinutes: String = "",
    thresholdHours: String = "",
): Pair<AppSettings?, String?> {
    fun intIn(text: String, label: String, lo: Int, hi: Int): Pair<Int?, String?> {
        if (text.isBlank()) return null to null
        val v = text.trim().toIntOrNull()
        if (v == null || v < lo || v > hi) return null to "$label must be an integer between $lo and $hi"
        return v to null
    }
    val race = intIn(raceCount, "Retry times", 1, 100)
    race.second?.let { return null to it }
    val lead = intIn(leadMs, "Continue lead (ms)", 0, 10000)
    lead.second?.let { return null to it }
    val quota = intIn(quotaSeconds, "Quota refresh (s)", 1, 600)
    quota.second?.let { return null to it }
    // Unchanged text keeps the stored value (the seconds-scale values used by the emulator E2E survive a Save).
    fun scaled(text: String, current: Int?, unit: Int, shown: String, label: String, lo: Int, hi: Int): Pair<Int?, String?> {
        if (text.isBlank()) return null to null
        if (text.trim() == shown) return current to null
        val r = intIn(text, label, lo, hi)
        return r.first?.let { it * unit } to r.second
    }
    val leadS = scaled(leadMinutes, base.scheduleLeadSeconds, 60, minutesText(base.scheduleLeadSeconds), "Wake-up lead (minutes)", 1, 120)
    leadS.second?.let { return null to it }
    val thrS = scaled(thresholdHours, base.scheduleThresholdSeconds, 3600, hoursText(base.scheduleThresholdSeconds), "Schedule threshold (hours)", 1, 12)
    thrS.second?.let { return null to it }
    var tabs: LinkedHashMap<String, Long>? = null
    if (tabsText.isNotBlank()) {
        tabs = LinkedHashMap()
        for (raw in tabsText.lines()) {
            val line = raw.trim()
            if (line.isEmpty()) continue
            val parts = line.split("=", limit = 2)
            val gid = parts.getOrNull(1)?.trim()?.toLongOrNull()
            if (parts[0].trim().isEmpty() || gid == null) return null to "Each tab line must look like NAME=gid: '$line'"
            tabs[parts[0].trim()] = gid
        }
    }
    val withSchedule = base.copy(scheduleLeadSeconds = leadS.first, scheduleThresholdSeconds = thrS.first)
    if (withSchedule.thresholdSeconds <= withSchedule.leadSeconds + 60) {
        return null to "Schedule threshold must be longer than the wake-up lead"
    }
    return withSchedule.copy(
        sheetDoc = doc.trim().ifEmpty { null },
        tabs = tabs,
        webapp = webapp.trim().ifEmpty { null },
        loginDetailsWebapp = loginDetails.trim().ifEmpty { null },
        continueRaceCount = race.first,
        continueLeadMs = lead.first,
        quotaRefreshSeconds = quota.first,
    ) to null
}

/** Whole minutes of [seconds] for the form, or the plain seconds value ("45s") when it is not a whole minute. */
fun minutesText(seconds: Int?): String = when {
    seconds == null -> ""
    seconds % 60 == 0 -> (seconds / 60).toString()
    else -> "${seconds}s"
}

fun hoursText(seconds: Int?): String = when {
    seconds == null -> ""
    seconds % 3600 == 0 -> (seconds / 3600).toString()
    else -> "${seconds}s"
}

@Composable
fun ConfigurationScreen(
    settings: AppSettings,
    message: String?,
    onSave: (AppSettings) -> Unit,
    onResetDefaults: () -> Unit,
    modifier: Modifier = Modifier,
) {
    var doc by remember(settings) { mutableStateOf(settings.sheetDoc.orEmpty()) }
    var tabs by remember(settings) {
        mutableStateOf(settings.tabs?.entries?.joinToString("\n") { "${it.key}=${it.value}" }.orEmpty())
    }
    var webapp by remember(settings) { mutableStateOf(settings.webapp.orEmpty()) }
    var loginDetails by remember(settings) { mutableStateOf(settings.loginDetailsWebapp.orEmpty()) }
    var race by remember(settings) { mutableStateOf(settings.continueRaceCount?.toString().orEmpty()) }
    var lead by remember(settings) { mutableStateOf(settings.continueLeadMs?.toString().orEmpty()) }
    var quota by remember(settings) { mutableStateOf(settings.quotaRefreshSeconds?.toString().orEmpty()) }
    var leadMin by remember(settings) { mutableStateOf(minutesText(settings.scheduleLeadSeconds)) }
    var thresholdH by remember(settings) { mutableStateOf(hoursText(settings.scheduleThresholdSeconds)) }
    var error by remember { mutableStateOf<String?>(null) }

    Column(
        modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Text("Configuration", style = MaterialTheme.typography.headlineSmall)
        OutlinedTextField(doc, { doc = it }, Modifier.fillMaxWidth(), label = { Text("Google Sheet id") }, singleLine = true)
        OutlinedTextField(
            tabs, { tabs = it }, Modifier.fillMaxWidth(),
            label = { Text("Tabs (NAME=gid, one per line)") }, minLines = 3,
        )
        OutlinedTextField(webapp, { webapp = it }, Modifier.fillMaxWidth(), label = { Text("Username reservation web app URL") }, singleLine = true)
        OutlinedTextField(loginDetails, { loginDetails = it }, Modifier.fillMaxWidth(), label = { Text("Login Details web app URL") }, singleLine = true)
        OutlinedTextField(race, { race = it }, Modifier.fillMaxWidth(), label = { Text("Retry times (1-100)") }, singleLine = true)
        OutlinedTextField(lead, { lead = it }, Modifier.fillMaxWidth(), label = { Text("Continue lead ms (0-10000)") }, singleLine = true)
        OutlinedTextField(quota, { quota = it }, Modifier.fillMaxWidth(), label = { Text("Quota refresh seconds (1-600)") }, singleLine = true)
        OutlinedTextField(leadMin, { leadMin = it }, Modifier.fillMaxWidth(), label = { Text("Wake-up lead minutes (1-120)") }, singleLine = true)
        OutlinedTextField(thresholdH, { thresholdH = it }, Modifier.fillMaxWidth(), label = { Text("Schedule start when release is over (hours, 1-12)") }, singleLine = true)
        (error ?: message)?.let {
            Text(it, color = if (error != null) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.primary)
        }
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Button(onClick = {
                val (parsed, err) = parseConfiguration(settings, doc, tabs, webapp, loginDetails, race, lead, quota, leadMin, thresholdH)
                error = err
                if (parsed != null) onSave(parsed)
            }) { Text("Save") }
            OutlinedButton(onClick = { error = null; onResetDefaults() }) { Text("Reset to defaults") }
        }
    }
}

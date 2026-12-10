package com.srivani.booking.ui

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.srivani.booking.data.AppSettings
import com.srivani.booking.data.StartMode
import com.srivani.booking.data.ThemeMode
import com.srivani.booking.ui.components.FieldBox
import com.srivani.booking.ui.components.KeyValueRow
import com.srivani.booking.ui.components.PillToggle
import com.srivani.booking.ui.components.ScreenFrame
import com.srivani.booking.ui.components.ScreenHeader
import com.srivani.booking.ui.components.SectionCard
import com.srivani.booking.ui.components.SelectBox
import com.srivani.booking.ui.components.Tone
import com.srivani.booking.ui.components.UNAVAILABLE
import com.srivani.booking.ui.components.cardMargin

data class SettingsUiState(
    val theme: ThemeMode = ThemeMode.SYSTEM,
    val batteryExempt: Boolean = false,
    val exactAlarmsAllowed: Boolean = true,
    val appVersion: String = "",
    /** Python version of the embedded engine; null until the interpreter has started. */
    val pythonVersion: String? = null,
    val message: String? = null,
)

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
    val quota = intIn(quotaSeconds, "Refresh before release (s)", 1, 600)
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


private val BANKS = listOf("UNION", "ICICI", "HDFC")

@Composable
fun SettingsScreen(
    settings: AppSettings,
    state: SettingsUiState,
    onSave: (AppSettings) -> Unit,
    onResetDefaults: () -> Unit,
    onTheme: (ThemeMode) -> Unit,
    onRequestBatteryExemption: () -> Unit,
    onRequestExactAlarms: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val c = Ui.colors
    // The theme applies at once and must not reset the other edits.
    val key = settings.copy(theme = ThemeMode.SYSTEM)
    var doc by remember(key) { mutableStateOf(settings.sheetDoc.orEmpty()) }
    var tabs by remember(key) {
        mutableStateOf(settings.tabs?.entries?.joinToString("\n") { "${it.key}=${it.value}" }.orEmpty())
    }
    var webapp by remember(key) { mutableStateOf(settings.webapp.orEmpty()) }
    var loginDetails by remember(key) { mutableStateOf(settings.loginDetailsWebapp.orEmpty()) }
    var race by remember(key) { mutableStateOf(settings.continueRaceCount?.toString().orEmpty()) }
    var lead by remember(key) { mutableStateOf(settings.continueLeadMs?.toString().orEmpty()) }
    var quota by remember(key) { mutableStateOf(settings.quotaRefreshSeconds?.toString().orEmpty()) }
    var leadMin by remember(key) { mutableStateOf(minutesText(settings.scheduleLeadSeconds)) }
    var thresholdH by remember(key) { mutableStateOf(hoursText(settings.scheduleThresholdSeconds)) }
    var parallel by remember(key) { mutableStateOf(settings.continueParallel) }
    var quotaOn by remember(key) { mutableStateOf(settings.quotaRefresh) }
    var bank by remember(key) { mutableStateOf(settings.defaultBank) }
    var mode by remember(key) { mutableStateOf(settings.startMode) }
    var aadhaar by remember(key) { mutableStateOf(settings.showAadhaar) }
    var upi by remember(key) { mutableStateOf(settings.showUpi) }
    var error by remember { mutableStateOf<String?>(null) }

    fun save() {
        val (parsed, err) = parseConfiguration(settings, doc, tabs, webapp, loginDetails, race, lead, quota, leadMin, thresholdH)
        error = err
        if (parsed != null) {
            onSave(
                parsed.copy(
                    continueParallel = parallel, quotaRefresh = quotaOn, defaultBank = bank, startMode = mode,
                    showAadhaar = aadhaar, showUpi = upi, theme = settings.theme,
                ),
            )
        }
    }

    ScreenFrame(modifier) {
        ScreenHeader("Settings") {
            Text(
                "Save", color = c.text, fontSize = 13.sp, fontWeight = FontWeight.Bold,
                modifier = Modifier.clickable(role = Role.Button, onClick = ::save).testTag("settings-save").padding(4.dp),
            )
        }
        (error ?: state.message)?.let {
            Text(
                it, color = if (error != null) c.red else c.ok, fontSize = 12.sp,
                modifier = Modifier.cardMargin().testTag("settings-message"),
            )
        }
        SectionCard("Run options", "run-options", Modifier.cardMargin(), icon = "⚡", hint = "moved from Run") {
            KeyValueRow("Retry times (racers)", tag = "retry") { FieldBox(race, { race = it }, "retry", number = true) }
            KeyValueRow("Parallel Continue", tag = "parallel") { PillToggle(parallel, { parallel = it }, "parallel") }
            KeyValueRow("Continue lead (ms)", tag = "lead") { FieldBox(lead, { lead = it }, "lead", number = true) }
            KeyValueRow("Quota refresh", tag = "quota-refresh") { PillToggle(quotaOn, { quotaOn = it }, "quota-refresh") }
            KeyValueRow("Refresh before release (s)", tag = "refresh-before") { FieldBox(quota, { quota = it }, "refresh-before", number = true) }
            KeyValueRow("Default bank", tag = "default-bank") { SelectBox(bank, BANKS, { bank = it }, "default-bank") }
        }
        SectionCard("Start mode", "start-mode", Modifier.cardMargin(), icon = "⏰") {
            KeyValueRow("Start mode", tag = "mode") {
                SelectBox(
                    if (mode == StartMode.SCHEDULED) "Scheduled" else "Immediate",
                    listOf("Scheduled", "Immediate"),
                    { mode = if (it == "Immediate") StartMode.IMMEDIATE else StartMode.SCHEDULED },
                    "start-mode",
                )
            }
            KeyValueRow("Start service before release (min)", tag = "lead-min") { FieldBox(leadMin, { leadMin = it }, "lead-min") }
            KeyValueRow("Schedule when release is over (h)", tag = "threshold") { FieldBox(thresholdH, { thresholdH = it }, "threshold") }
            KeyValueRow(
                "Exact alarms", if (state.exactAlarmsAllowed) "allowed" else "not allowed",
                tone = if (state.exactAlarmsAllowed) Tone.Ok else Tone.Red, tag = "exact-alarms",
            )
            if (!state.exactAlarmsAllowed) ActionLink("Allow exact alarms", "allow-exact-alarms", onRequestExactAlarms)
            KeyValueRow(
                "Battery optimization", if (state.batteryExempt) "exempt" else "on",
                tone = if (state.batteryExempt) Tone.Ok else Tone.Amber, tag = "battery",
            )
            if (!state.batteryExempt) ActionLink("Allow background activity", "allow-battery", onRequestBatteryExemption)
        }
        SectionCard("Google Sheet", "sheet", Modifier.cardMargin(), icon = "📊") {
            KeyValueRow("Sheet id / URL", tag = "doc") { FieldBox(doc, { doc = it }, "doc", Modifier.widthIn(min = 150.dp)) }
            KeyValueRow("Tabs (NAME=gid)", tag = "tabs") {
                FieldBox(tabs, { tabs = it }, "tabs", Modifier.widthIn(min = 150.dp), singleLine = false, minLines = 2)
            }
            KeyValueRow("Usernames web app", tag = "webapp") { FieldBox(webapp, { webapp = it }, "webapp", Modifier.widthIn(min = 150.dp)) }
            KeyValueRow("Login Details web app", tag = "login-details") {
                FieldBox(loginDetails, { loginDetails = it }, "login-details", Modifier.widthIn(min = 150.dp))
            }
        }
        SectionCard("Privacy & display", "privacy", Modifier.cardMargin(), icon = "🔒") {
            KeyValueRow("Show Aadhaar numbers", tag = "show-aadhaar") { PillToggle(aadhaar, { aadhaar = it }, "show-aadhaar") }
            KeyValueRow("Show UPI", tag = "show-upi") { PillToggle(upi, { upi = it }, "show-upi") }
            KeyValueRow("Theme", tag = "theme") {
                SelectBox(
                    when (state.theme) { ThemeMode.SYSTEM -> "System"; ThemeMode.LIGHT -> "Light"; ThemeMode.DARK -> "Dark" },
                    listOf("System", "Light", "Dark"),
                    { onTheme(when (it) { "Light" -> ThemeMode.LIGHT; "Dark" -> ThemeMode.DARK; else -> ThemeMode.SYSTEM }) },
                    "theme",
                )
            }
        }
        SectionCard("About", "about", Modifier.cardMargin(), icon = "ℹ") {
            KeyValueRow("Version", state.appVersion.ifBlank { UNAVAILABLE }, tone = if (state.appVersion.isBlank()) Tone.Muted else Tone.Normal, tag = "version")
            KeyValueRow("Engine Python", state.pythonVersion ?: UNAVAILABLE, tone = if (state.pythonVersion == null) Tone.Muted else Tone.Normal, tag = "python")
        }
        Text(
            "Reset to defaults", color = c.red, fontSize = 12.sp, fontWeight = FontWeight.Bold,
            modifier = Modifier.cardMargin().clickable(role = Role.Button) { error = null; onResetDefaults() }
                .testTag("settings-reset").padding(vertical = 8.dp),
        )
    }
}

@Composable
private fun ActionLink(label: String, tag: String, onClick: () -> Unit) {
    val c = Ui.colors
    Row(Modifier.fillMaxWidth().padding(vertical = 4.dp), horizontalArrangement = Arrangement.End) {
        Text(
            "$label ›", color = c.text, fontSize = 12.sp, fontWeight = FontWeight.Bold,
            modifier = Modifier.clickable(role = Role.Button, onClick = onClick).testTag(tag).padding(4.dp),
        )
    }
}

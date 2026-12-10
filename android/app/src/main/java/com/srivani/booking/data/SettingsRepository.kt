package com.srivani.booking.data

import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.booleanPreferencesKey
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.intPreferencesKey
import androidx.datastore.preferences.core.stringPreferencesKey
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import org.json.JSONObject

enum class ThemeMode { SYSTEM, LIGHT, DARK }

/** Scheduled: a far release is waited for with an exact alarm. Immediate: always start the run now. */
enum class StartMode { SCHEDULED, IMMEDIATE }

/**
 * User settings. A null field means "use the engine's default" (`engine/srivani-config.json`);
 * [withDefaults] fills those from the engine defaults so the rest of the app sees effective values.
 * Nothing here is a secret (sheet ids and web app URLs only).
 */
data class AppSettings(
    val sheetDoc: String? = null,
    /** Tab name to sheet gid, in display order. */
    val tabs: Map<String, Long>? = null,
    val webapp: String? = null,
    val loginDetailsWebapp: String? = null,
    val continueRaceCount: Int? = null,
    val continueLeadMs: Int? = null,
    val quotaRefreshSeconds: Int? = null,
    /** Scheduled start: how long before the quota release the exact alarm fires (app default [DEFAULT_LEAD_SECONDS]). */
    val scheduleLeadSeconds: Int? = null,
    /** Scheduled start: a release further away than this is scheduled instead of started now (default [DEFAULT_THRESHOLD_SECONDS]). */
    val scheduleThresholdSeconds: Int? = null,
    /** Scheduled start: seconds between alarm-driven session keep-alive pings (default [DEFAULT_KEEPALIVE_SECONDS]). */
    val scheduleKeepAliveSeconds: Int? = null,
    val theme: ThemeMode = ThemeMode.SYSTEM,
    /** Run options (moved from the Run screen to Settings; the defaults are the former Run form defaults). */
    val continueParallel: Boolean = true,
    val quotaRefresh: Boolean = true,
    val defaultBank: String = "UNION",
    val startMode: StartMode = StartMode.SCHEDULED,
    val showAadhaar: Boolean = false,
    val showUpi: Boolean = false,
) {
    val leadSeconds: Int get() = scheduleLeadSeconds ?: DEFAULT_LEAD_SECONDS
    val thresholdSeconds: Int get() = scheduleThresholdSeconds ?: DEFAULT_THRESHOLD_SECONDS
    val keepAliveSeconds: Int get() = scheduleKeepAliveSeconds ?: DEFAULT_KEEPALIVE_SECONDS
    /**
     * Error text when the schedule values are outside the supported ranges, else null. The repository itself
     * accepts smaller values (the emulator E2E runs with seconds-scale timings); the Settings screen
     * enforces these bounds.
     */
    fun scheduleError(): String? = when {
        leadSeconds !in 60..7200 -> "Wake-up lead must be between 1 and 120 minutes"
        thresholdSeconds <= leadSeconds + 60 -> "Schedule threshold must be more than the wake-up lead plus one minute"
        keepAliveSeconds !in 5..900 -> "Keep-alive interval must be between 5 and 900 seconds"
        else -> null
    }

    /** JSON overlay for `srivani_android.runner.write_runtime_config` (null fields are omitted). */
    fun toEngineSettingsJson(): String {
        val sheet = JSONObject()
        sheetDoc?.let { sheet.put("doc", it) }
        tabs?.let { t -> sheet.put("tabs", JSONObject().also { o -> t.forEach { (k, v) -> o.put(k, v) } }) }
        webapp?.let { sheet.put("webapp", it) }
        loginDetailsWebapp?.let { sheet.put("login_details_webapp", it) }
        val root = JSONObject()
        if (sheet.length() > 0) root.put("sheet", sheet)
        continueRaceCount?.let { root.put("continue_race_count", it) }
        continueLeadMs?.let { root.put("continue_lead_ms", it) }
        quotaRefreshSeconds?.let { root.put("quota_refresh_seconds", it) }
        return root.toString()
    }

    /** Fill unset fields from the engine's default config JSON. */
    fun withDefaults(defaultsJson: String): AppSettings {
        val d = JSONObject(defaultsJson.ifBlank { "{}" })
        val sheet = d.optJSONObject("sheet")
        fun JSONObject?.str(key: String): String? =
            if (this == null || !has(key) || isNull(key)) null else optString(key).ifEmpty { null }
        fun JSONObject.intOrNull(key: String): Int? = if (has(key) && !isNull(key)) optInt(key) else null
        val defaultTabs = sheet?.optJSONObject("tabs")?.let { o ->
            val map = LinkedHashMap<String, Long>()
            for (k in o.keys()) map[k] = o.getLong(k)
            map
        }
        return copy(
            sheetDoc = sheetDoc ?: sheet.str("doc"),
            tabs = tabs ?: defaultTabs,
            webapp = webapp ?: sheet.str("webapp"),
            loginDetailsWebapp = loginDetailsWebapp ?: sheet.str("login_details_webapp"),
            continueRaceCount = continueRaceCount ?: d.intOrNull("continue_race_count"),
            continueLeadMs = continueLeadMs ?: d.intOrNull("continue_lead_ms"),
            quotaRefreshSeconds = quotaRefreshSeconds ?: d.intOrNull("quota_refresh_seconds"),
            // App constants, not engine defaults (and never part of toEngineSettingsJson()).
            scheduleLeadSeconds = leadSeconds,
            scheduleThresholdSeconds = thresholdSeconds,
            scheduleKeepAliveSeconds = keepAliveSeconds,
        )
    }
    companion object {
        const val DEFAULT_LEAD_SECONDS = 1800
        const val DEFAULT_THRESHOLD_SECONDS = 18000
        const val DEFAULT_KEEPALIVE_SECONDS = 600
    }
}

/** DataStore-backed settings. */
class SettingsRepository(private val store: DataStore<Preferences>) {
    val settings: Flow<AppSettings> = store.data.map { p ->
        AppSettings(
            sheetDoc = p[SHEET_DOC],
            tabs = p[TABS]?.let(::decodeTabs),
            webapp = p[WEBAPP],
            loginDetailsWebapp = p[LOGIN_DETAILS_WEBAPP],
            continueRaceCount = p[RACE_COUNT],
            continueLeadMs = p[LEAD_MS],
            quotaRefreshSeconds = p[QUOTA_REFRESH],
            scheduleLeadSeconds = p[SCHEDULE_LEAD],
            scheduleThresholdSeconds = p[SCHEDULE_THRESHOLD],
            scheduleKeepAliveSeconds = p[SCHEDULE_KEEPALIVE],
            theme = p[THEME]?.let { name -> ThemeMode.entries.firstOrNull { it.name == name } } ?: ThemeMode.SYSTEM,
            continueParallel = p[CONTINUE_PARALLEL] ?: true,
            quotaRefresh = p[QUOTA_REFRESH_ON] ?: true,
            defaultBank = p[DEFAULT_BANK] ?: "UNION",
            startMode = p[START_MODE]?.let { name -> StartMode.entries.firstOrNull { it.name == name } } ?: StartMode.SCHEDULED,
            showAadhaar = p[SHOW_AADHAAR] ?: false,
            showUpi = p[SHOW_UPI] ?: false,
        )
    }

    suspend fun current(): AppSettings = settings.first()

    /** Replace all settings; null fields go back to the engine default. */
    suspend fun save(s: AppSettings) {
        store.edit { p ->
            p.putOrRemove(SHEET_DOC, s.sheetDoc?.trim()?.ifEmpty { null })
            p.putOrRemove(TABS, s.tabs?.let(::encodeTabs))
            p.putOrRemove(WEBAPP, s.webapp?.trim()?.ifEmpty { null })
            p.putOrRemove(LOGIN_DETAILS_WEBAPP, s.loginDetailsWebapp?.trim()?.ifEmpty { null })
            p.putOrRemove(RACE_COUNT, s.continueRaceCount)
            p.putOrRemove(LEAD_MS, s.continueLeadMs)
            p.putOrRemove(QUOTA_REFRESH, s.quotaRefreshSeconds)
            p.putOrRemove(SCHEDULE_LEAD, s.scheduleLeadSeconds)
            p.putOrRemove(SCHEDULE_THRESHOLD, s.scheduleThresholdSeconds)
            p.putOrRemove(SCHEDULE_KEEPALIVE, s.scheduleKeepAliveSeconds)
            p[THEME] = s.theme.name
            p[CONTINUE_PARALLEL] = s.continueParallel
            p[QUOTA_REFRESH_ON] = s.quotaRefresh
            p[DEFAULT_BANK] = s.defaultBank
            p[START_MODE] = s.startMode.name
            p[SHOW_AADHAAR] = s.showAadhaar
            p[SHOW_UPI] = s.showUpi
        }
    }

    suspend fun setTheme(theme: ThemeMode) {
        store.edit { it[THEME] = theme.name }
    }

    private fun <T> androidx.datastore.preferences.core.MutablePreferences.putOrRemove(
        key: Preferences.Key<T>,
        value: T?,
    ) {
        if (value == null) remove(key) else this[key] = value
    }

    private companion object {
        val SHEET_DOC = stringPreferencesKey("sheet_doc")
        val TABS = stringPreferencesKey("tabs_json")
        val WEBAPP = stringPreferencesKey("webapp")
        val LOGIN_DETAILS_WEBAPP = stringPreferencesKey("login_details_webapp")
        val RACE_COUNT = intPreferencesKey("continue_race_count")
        val LEAD_MS = intPreferencesKey("continue_lead_ms")
        val QUOTA_REFRESH = intPreferencesKey("quota_refresh_seconds")
        val SCHEDULE_LEAD = intPreferencesKey("schedule_lead_seconds")
        val SCHEDULE_THRESHOLD = intPreferencesKey("schedule_threshold_seconds")
        val SCHEDULE_KEEPALIVE = intPreferencesKey("schedule_keepalive_seconds")
        val THEME = stringPreferencesKey("theme")
        val CONTINUE_PARALLEL = booleanPreferencesKey("continue_parallel")
        val QUOTA_REFRESH_ON = booleanPreferencesKey("quota_refresh_on")
        val DEFAULT_BANK = stringPreferencesKey("default_bank")
        val START_MODE = stringPreferencesKey("start_mode")
        val SHOW_AADHAAR = booleanPreferencesKey("show_aadhaar")
        val SHOW_UPI = booleanPreferencesKey("show_upi")

        fun encodeTabs(tabs: Map<String, Long>): String {
            val arr = org.json.JSONArray()
            tabs.forEach { (k, v) -> arr.put(JSONObject().put("name", k).put("gid", v)) }
            return arr.toString()
        }

        fun decodeTabs(text: String): Map<String, Long>? = try {
            val arr = org.json.JSONArray(text)
            val map = LinkedHashMap<String, Long>()
            for (i in 0 until arr.length()) {
                val o = arr.getJSONObject(i)
                map[o.getString("name")] = o.getLong("gid")
            }
            map
        } catch (_: Exception) {
            null
        }
    }
}

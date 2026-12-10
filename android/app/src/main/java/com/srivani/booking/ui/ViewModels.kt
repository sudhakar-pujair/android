package com.srivani.booking.ui

import android.app.Application
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import com.srivani.booking.App
import com.srivani.booking.AppGraph
import com.srivani.booking.BuildConfig
import com.srivani.booking.data.AppSettings
import com.srivani.booking.data.RunLogEntry
import com.srivani.booking.data.SessionMeta
import com.srivani.booking.data.ThemeMode
import com.srivani.booking.data.UsernameStats
import com.srivani.booking.data.usernameStats
import com.srivani.booking.domain.RunController
import com.srivani.booking.domain.RunStats
import com.srivani.booking.domain.computeRunStats
import com.srivani.booking.domain.statsRunOf
import com.srivani.booking.domain.RunUiState
import com.srivani.booking.domain.StatsRun
import com.srivani.booking.domain.StartOutcome
import com.srivani.booking.domain.StartParams
import com.srivani.booking.service.BatteryOptimization
import com.srivani.booking.service.RunService
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

private fun AndroidViewModel.graph(): AppGraph = getApplication<App>().graph

class SettingsViewModel(app: Application) : AndroidViewModel(app) {
    private val g = graph()
    private val extra = MutableStateFlow(
        SettingsUiState(batteryExempt = BatteryOptimization.isIgnoring(app), appVersion = BuildConfig.VERSION_NAME),
    )
    val state: StateFlow<SettingsUiState> = combine(g.settingsRepo.settings, extra) { s, e ->
        e.copy(theme = s.theme)
    }.stateIn(viewModelScope, SharingStarted.Eagerly, SettingsUiState())
    val theme: StateFlow<ThemeMode> = g.settingsRepo.settings.map { it.theme }
        .stateIn(viewModelScope, SharingStarted.Eagerly, ThemeMode.SYSTEM)

    private val _settings = MutableStateFlow(AppSettings())
    /** Stored settings with the engine defaults filled in (what the form shows). */
    val settings: StateFlow<AppSettings> = _settings

    init {
        viewModelScope.launch { g.settingsRepo.settings.collect { _settings.value = it.withDefaults(g.defaultsJson) } }
    }

    fun refresh() {
        extra.update {
            it.copy(
                batteryExempt = BatteryOptimization.isIgnoring(getApplication()),
                exactAlarmsAllowed = g.scheduler.canScheduleExact(),
            )
        }
        viewModelScope.launch {
            val v = withContext(Dispatchers.IO) { pythonVersion() }
            extra.update { it.copy(pythonVersion = v) }
        }
    }

    /** The embedded engine's Python version, or null while the interpreter has not started yet. */
    private fun pythonVersion(): String? = try {
        if (!com.chaquo.python.Python.isStarted()) null
        else com.chaquo.python.Python.getInstance().getModule("platform").callAttr("python_version").toString()
    } catch (_: Exception) {
        null
    }

    fun setTheme(mode: ThemeMode) {
        viewModelScope.launch { g.settingsRepo.setTheme(mode) }
    }

    fun save(s: AppSettings) {
        viewModelScope.launch {
            g.settingsRepo.save(s)
            extra.update { it.copy(message = "Saved") }
        }
    }

    /** Back to the engine's own defaults (the theme is kept). */
    fun resetDefaults() {
        viewModelScope.launch {
            g.settingsRepo.save(AppSettings(theme = g.settingsRepo.current().theme))
            extra.update { it.copy(message = "Reset to engine defaults") }
        }
    }
}

class RunViewModel(app: Application) : AndroidViewModel(app) {
    private val g = graph()
    private val c: RunController = g.controller
    private val _form = MutableStateFlow(RunFormState())
    val form: StateFlow<RunFormState> = _form
    val run: StateFlow<RunUiState> = c.state

    private var gatewayPicked = false
    private val _settings = MutableStateFlow(AppSettings())
    /** Effective settings (engine defaults filled in): the Run options live in Settings now. */
    val settings: StateFlow<AppSettings> = _settings

    init {
        viewModelScope.launch {
            g.settingsRepo.settings.collect { raw ->
                val eff = raw.withDefaults(g.defaultsJson)
                _settings.value = eff
                val tabs = eff.tabs?.keys?.toList().orEmpty()
                val before = _form.value.tab
                _form.update {
                    it.copy(
                        tabs = tabs,
                        tab = it.tab.takeIf { t -> t in tabs } ?: tabs.firstOrNull().orEmpty(),
                        gateway = if (gatewayPicked) it.gateway else eff.defaultBank,
                        showAadhaar = eff.showAadhaar,
                        showUpi = eff.showUpi,
                    )
                }
                if (_form.value.tab != before || _form.value.preview == PreviewState.Idle) refreshPreview()
            }
        }
        viewModelScope.launch {
            while (true) {
                delay(2000)
                _form.update { it.copy(nowMs = System.currentTimeMillis(), lockHeld = c.lockState.get() != null) }
            }
        }
        viewModelScope.launch {
            // Login, logout and run end change the saved session.
            c.state.map { it.running }.distinctUntilChanged().collect { refreshSession() }
        }
        viewModelScope.launch {
            c.scheduled.collect { s -> _form.update { it.copy(scheduled = s?.let(ScheduledInfo::from)) } }
        }
        refreshSession()
    }
    fun selectTab(tab: String) {
        _form.update { it.copy(tab = tab) }
        refreshPreview()
    }

    private var previewJob: Job? = null

    /** Load the pilgrims and UPI of the selected tab (the latest request wins). */
    fun refreshPreview() {
        val tab = _form.value.tab
        previewJob?.cancel()
        if (tab.isEmpty()) {
            _form.update { it.copy(pilgrims = emptyList(), upi = null, preview = PreviewState.Idle) }
            return
        }
        previewJob = viewModelScope.launch {
            _form.update { it.copy(preview = PreviewState.Loading) }
            try {
                val p = c.loadPreview(tab)
                _form.update { it.copy(pilgrims = p.pilgrims, upi = p.upi, preview = PreviewState.Idle) }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _form.update { it.copy(pilgrims = emptyList(), upi = null, preview = PreviewState.Error(e.message ?: "Could not load pilgrims")) }
            }
        }
    }

    fun refreshSession() {
        _form.update {
            it.copy(
                session = c.session()?.let { s -> SessionView(s.username, s.userId, s.lastActiveMillis(), SessionMeta.parseIsoMillis(s.createdAt)) },
                lockHeld = c.lockState.get() != null,
                nowMs = System.currentTimeMillis(),
            )
        }
    }

    private val _userStats = MutableStateFlow<UserStatsState>(UserStatsState.Idle)
    val userStats: StateFlow<UserStatsState> = _userStats

    /** Count the usernames of the sheet web app for the Account screen; unavailable when it is not configured or fails. */
    fun refreshUserStats() {
        viewModelScope.launch {
            if (g.effectiveSettings().webapp.isNullOrBlank()) {
                _userStats.value = UserStatsState.Unavailable
                return@launch
            }
            _userStats.value = try {
                UserStatsState.Loaded(usernameStats(c.listUsernames(), c.lockState.get()))
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                UserStatsState.Unavailable
            }
        }
    }

    /** Release the sheet lock this phone holds (the existing unlock path). */
    fun releaseLock() {
        viewModelScope.launch {
            _form.update { it.copy(busy = true, message = null) }
            val r = c.unlock()
            _form.update { it.copy(busy = false, message = r.error) }
            refreshSession()
            refreshUserStats()
        }
    }

    fun setShowAadhaar(show: Boolean) {
        viewModelScope.launch { g.settingsRepo.save(g.settingsRepo.current().copy(showAadhaar = show)) }
    }

    fun setUsername(name: String) = _form.update { it.copy(username = name) }

    fun setGateway(bank: String) {
        gatewayPicked = true
        _form.update { it.copy(gateway = bank) }
    }

    /** Leave the result view of the finished run. */
    fun newBooking() {
        val id = c.state.value.runId
        _form.update { it.copy(dismissedRunId = id) }
    }

    fun loadUsernames() {
        viewModelScope.launch {
            val names = try {
                c.listUsernames().map { it.username }
            } catch (_: Exception) {
                _form.update { it.copy(message = "Could not load usernames") }
                return@launch
            }
            _form.update { it.copy(usernames = names, message = if (names.isEmpty()) "No usernames available" else null) }
        }
    }

    /** Reserve the username (when a reservation web app is configured), then log in to TTD. */
    fun login() {
        val name = _form.value.username.trim()
        viewModelScope.launch {
            _form.update { it.copy(busy = true, message = null) }
            try {
                val reservable = !g.effectiveSettings().webapp.isNullOrBlank()
                if (reservable) {
                    val l = c.lock(name)
                    if (!l.ok) {
                        _form.update { it.copy(message = l.error) }
                        return@launch
                    }
                }
                RunService.start(getApplication())
                val r = c.login(name)
                if (!r.ok) {
                    if (reservable) c.unlock()
                    _form.update { it.copy(message = r.error) }
                }
            } finally {
                _form.update { it.copy(busy = false) }
                refreshSession()
            }
        }
    }

    fun logout() {
        viewModelScope.launch {
            _form.update { it.copy(busy = true, message = null) }
            val r = c.logout()
            if (r.ok) c.unlock()
            _form.update { it.copy(busy = false, message = r.error) }
            refreshSession()
        }
    }

    private fun startParams(f: RunFormState, s: AppSettings) = StartParams(
        username = f.username,
        tab = f.tab,
        showAadhaar = s.showAadhaar,
        gateway = f.gateway,
        quotaRefresh = s.quotaRefresh,
        continueParallel = s.continueParallel,
        tickets = f.pilgrims.size,
    )

    /** Start now, or schedule an exact alarm when the quota release is far away. */
    fun start() {
        val f = _form.value
        viewModelScope.launch {
            _form.update { it.copy(busy = true, message = null, needsExactAlarm = false) }
            var message: String? = null
            when (val o = c.startOrSchedule(startParams(f, g.effectiveSettings()), canSchedule = g.scheduler.canScheduleExact())) {
                StartOutcome.Started -> RunService.start(getApplication())
                is StartOutcome.Scheduled -> try {
                    g.scheduler.arm(o.schedule.fireAtMs)
                    val ping = g.keepAliveMs()
                    if (System.currentTimeMillis() + ping < o.schedule.fireAtMs) g.scheduler.armKeepAlive(ping)
                } catch (e: SecurityException) {
                    c.cancelScheduled()
                    g.scheduler.cancel()
                    message = "Could not set the exact alarm. Allow exact alarms in Settings and try again."
                }
                is StartOutcome.NeedsExactAlarm -> _form.update { it.copy(needsExactAlarm = true) }
                is StartOutcome.Failed -> message = o.error
            }
            _form.update { it.copy(busy = false, message = message) }
        }
    }

    /** The user chose to run now although the release is far away (no exact-alarm permission). */
    fun startNow() {
        val f = _form.value
        viewModelScope.launch {
            _form.update { it.copy(busy = true, message = null, needsExactAlarm = false) }
            val r = c.start(startParams(f, g.effectiveSettings()))
            if (r.ok) RunService.start(getApplication())
            _form.update { it.copy(busy = false, message = r.error) }
        }
    }

    fun cancelScheduled() {
        viewModelScope.launch {
            _form.update { it.copy(busy = true, message = null) }
            g.scheduler.cancel()
            val r = c.cancelScheduled()
            _form.update { it.copy(busy = false, message = r.error) }
        }
    }

    /** Re-read the persisted schedule (on resume) and drop the permission prompt once the permission is granted. */
    fun refreshSchedule() {
        c.refreshSchedule()
        if (_form.value.needsExactAlarm && g.scheduler.canScheduleExact()) _form.update { it.copy(needsExactAlarm = false) }
    }

    fun stop() {
        viewModelScope.launch { c.stop() }
    }
}

/** Username pool counts for Account. */
sealed interface UserStatsState {
    data object Idle : UserStatsState
    data object Unavailable : UserStatsState
    data class Loaded(val stats: UsernameStats) : UserStatsState
}

class LogsViewModel(app: Application) : AndroidViewModel(app) {
    private val g = graph()
    val live: StateFlow<RunUiState> = g.controller.state
    private val _runs = MutableStateFlow<List<RunLogEntry>>(emptyList())
    val runs: StateFlow<List<RunLogEntry>> = _runs
    private val _stats = MutableStateFlow<Map<String, StatsRun>>(emptyMap())
    /** Outcome and nonce time of each saved run, by name. */
    val stats: StateFlow<Map<String, StatsRun>> = _stats
    private val _opened = MutableStateFlow<OpenedLog?>(null)
    val opened: StateFlow<OpenedLog?> = _opened

    init {
        refresh()
    }

    fun refresh() {
        viewModelScope.launch {
            val (list, st) = withContext(Dispatchers.IO) {
                val l = g.runLogs.list()
                l to l.associate { it.name to statsRunOf(it, g.runLogs.read(it.name)) }
            }
            _runs.value = list
            _stats.value = st
        }
    }

    fun open(name: String) {
        viewModelScope.launch {
            val text = withContext(Dispatchers.IO) { g.runLogs.read(name) } ?: return@launch
            _opened.value = OpenedLog(name, text)
        }
    }

    fun close() {
        _opened.value = null
    }

    /** Open the newest saved transcript (the run that just finished). */
    fun openLatest() {
        viewModelScope.launch {
            val name = withContext(Dispatchers.IO) { g.runLogs.list().firstOrNull()?.name } ?: return@launch
            open(name)
            refresh()
        }
    }

    fun delete(name: String) {
        viewModelScope.launch {
            withContext(Dispatchers.IO) { g.runLogs.delete(name) }
            _opened.value = null
            refresh()
        }
    }
}

/** What Overview shows beyond the live run: the last 7 runs and the newest saved result. */
data class OverviewData(val stats: RunStats? = null, val lastRun: RunLogEntry? = null)

class OverviewViewModel(app: Application) : AndroidViewModel(app) {
    private val g = graph()
    private val _data = MutableStateFlow(OverviewData())
    val data: StateFlow<OverviewData> = _data

    init {
        refresh()
        // A finished run adds a saved transcript.
        viewModelScope.launch {
            g.controller.state.map { it.running }.distinctUntilChanged().collect { refresh() }
        }
    }

    fun refresh() {
        viewModelScope.launch {
            _data.value = withContext(Dispatchers.IO) {
                val runs = g.runLogs.list()
                val stats = computeRunStats(runs.take(7).map { statsRunOf(it, g.runLogs.read(it.name)) })
                OverviewData(stats, runs.firstOrNull())
            }
        }
    }
}

package com.srivani.booking.ui

import android.app.Application
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import com.srivani.booking.App
import com.srivani.booking.AppGraph
import com.srivani.booking.data.AppSettings
import com.srivani.booking.data.RunLogEntry
import com.srivani.booking.data.ThemeMode
import com.srivani.booking.domain.RunController
import com.srivani.booking.domain.RunUiState
import com.srivani.booking.domain.StartParams
import com.srivani.booking.service.BatteryOptimization
import com.srivani.booking.service.RunService
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

private fun AndroidViewModel.graph(): AppGraph = getApplication<App>().graph

class SettingsViewModel(app: Application) : AndroidViewModel(app) {
    private val g = graph()
    private val extra = MutableStateFlow(SettingsUiState(batteryExempt = BatteryOptimization.isIgnoring(app)))
    val state: StateFlow<SettingsUiState> = combine(g.settingsRepo.settings, extra) { s, e ->
        e.copy(theme = s.theme)
    }.stateIn(viewModelScope, SharingStarted.Eagerly, SettingsUiState())

    val theme: StateFlow<ThemeMode> = g.settingsRepo.settings.map { it.theme }
        .stateIn(viewModelScope, SharingStarted.Eagerly, ThemeMode.SYSTEM)

    fun refresh() {
        extra.update {
            it.copy(
                batteryExempt = BatteryOptimization.isIgnoring(getApplication()),
                sessionLabel = g.controller.session()?.let { s -> "Logged in as ${s.username}" },
            )
        }
    }

    fun setTheme(mode: ThemeMode) {
        viewModelScope.launch { g.settingsRepo.setTheme(mode) }
    }

    fun logout() {
        viewModelScope.launch {
            val r = g.controller.logout()
            if (r.ok) g.controller.unlock()
            extra.update { it.copy(message = r.error) }
            refresh()
        }
    }
}

class ConfigurationViewModel(app: Application) : AndroidViewModel(app) {
    private val g = graph()
    private val _settings = MutableStateFlow(AppSettings())
    val settings: StateFlow<AppSettings> = _settings
    val message = MutableStateFlow<String?>(null)

    init {
        viewModelScope.launch { g.settingsRepo.settings.collect { _settings.value = it.withDefaults(g.defaultsJson) } }
    }

    fun save(s: AppSettings) {
        viewModelScope.launch {
            g.settingsRepo.save(s)
            message.value = "Saved"
        }
    }

    /** Back to the engine's own defaults (the theme is kept). */
    fun resetDefaults() {
        viewModelScope.launch {
            g.settingsRepo.save(AppSettings(theme = g.settingsRepo.current().theme))
            message.value = "Reset to engine defaults"
        }
    }
}

class RunViewModel(app: Application) : AndroidViewModel(app) {
    private val g = graph()
    private val c: RunController = g.controller
    private val _form = MutableStateFlow(RunFormState())
    val form: StateFlow<RunFormState> = _form
    val run: StateFlow<RunUiState> = c.state

    init {
        viewModelScope.launch {
            g.settingsRepo.settings.collect { raw ->
                val tabs = raw.withDefaults(g.defaultsJson).tabs?.keys?.toList().orEmpty()
                val before = _form.value.tab
                _form.update { it.copy(tabs = tabs, tab = it.tab.takeIf { t -> t in tabs } ?: tabs.firstOrNull().orEmpty()) }
                if (_form.value.tab != before || _form.value.preview == PreviewState.Idle) refreshPreview()
            }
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
        _form.update { it.copy(sessionLabel = c.session()?.let { s -> "Logged in as ${s.username}" }) }
    }

    fun edit(f: (RunFormState) -> RunFormState) = _form.update(f)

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

    fun start() {
        val f = _form.value
        viewModelScope.launch {
            _form.update { it.copy(busy = true, message = null) }
            val r = c.start(
                StartParams(
                    username = f.username,
                    tab = f.tab,
                    noNtp = f.noNtp,
                    showAadhaar = f.showAadhaar,
                    gateway = f.gateway,
                    quotaRefresh = f.quotaRefresh,
                    continueParallel = f.continueParallel,
                    tickets = f.pilgrims.size,
                ),
            )
            if (r.ok) RunService.start(getApplication())
            _form.update { it.copy(busy = false, message = r.error) }
        }
    }

    fun stop() {
        viewModelScope.launch { c.stop() }
    }
}

class LogsViewModel(app: Application) : AndroidViewModel(app) {
    private val g = graph()
    val live: StateFlow<RunUiState> = g.controller.state
    private val _runs = MutableStateFlow<List<RunLogEntry>>(emptyList())
    val runs: StateFlow<List<RunLogEntry>> = _runs
    private val _opened = MutableStateFlow<OpenedLog?>(null)
    val opened: StateFlow<OpenedLog?> = _opened

    init {
        refresh()
    }

    fun refresh() {
        viewModelScope.launch { _runs.value = withContext(Dispatchers.IO) { g.runLogs.list() } }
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

    fun delete(name: String) {
        viewModelScope.launch {
            withContext(Dispatchers.IO) { g.runLogs.delete(name) }
            _opened.value = null
            refresh()
        }
    }
}

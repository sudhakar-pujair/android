package com.srivani.booking.ui

import android.content.Intent
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
import com.srivani.booking.service.BatteryOptimization
import com.srivani.booking.service.StartScheduler
private val TABS = listOf("Run", "Configuration", "Logs", "Settings")

@Composable
fun AppRoot() {
    val settingsVm: SettingsViewModel = viewModel()
    val configVm: ConfigurationViewModel = viewModel()
    val runVm: RunViewModel = viewModel()
    val logsVm: LogsViewModel = viewModel()
    val theme by settingsVm.theme.collectAsStateWithLifecycle()
    var tab by rememberSaveable { mutableIntStateOf(0) }
    val context = LocalContext.current
    val owner = LocalLifecycleOwner.current
    DisposableEffect(owner) {
        val obs = LifecycleEventObserver { _, e ->
            if (e == Lifecycle.Event.ON_RESUME) {
                settingsVm.refresh()
                runVm.refreshSession()
                runVm.refreshSchedule()
            }
        }
        owner.lifecycle.addObserver(obs)
        onDispose { owner.lifecycle.removeObserver(obs) }
    }

    AppTheme(theme) {
        Scaffold(
            bottomBar = {
                NavigationBar {
                    TABS.forEachIndexed { i, label ->
                        NavigationBarItem(
                            selected = tab == i,
                            onClick = { tab = i },
                            icon = {},
                            label = { Text(label) },
                            alwaysShowLabel = true,
                        )
                    }
                }
            },
        ) { padding ->
            Box(Modifier.padding(padding)) {
                when (tab) {
                    0 -> {
                        val form by runVm.form.collectAsStateWithLifecycle()
                        val run by runVm.run.collectAsStateWithLifecycle()
                        RunScreen(
                            form, run,
                            RunActions(
                                onUsername = { v -> runVm.edit { it.copy(username = v) } },
                                onLoadUsernames = runVm::loadUsernames,
                                onTab = runVm::selectTab,
                                onGateway = { v -> runVm.edit { it.copy(gateway = v) } },
                                onShowUpi = { v -> runVm.edit { it.copy(showUpi = v) } },
                                onRefreshPreview = runVm::refreshPreview,
                                onNoNtp = { v -> runVm.edit { it.copy(noNtp = v) } },
                                onShowAadhaar = { v -> runVm.edit { it.copy(showAadhaar = v) } },
                                onQuotaRefresh = { v -> runVm.edit { it.copy(quotaRefresh = v) } },
                                onParallel = { v -> runVm.edit { it.copy(continueParallel = v) } },
                                onLogin = runVm::login,
                                onLogout = runVm::logout,
                                onStart = runVm::start,
                                onStop = runVm::stop,
                                onCancelScheduled = runVm::cancelScheduled,
                                onAllowExactAlarms = { context.startActivity(StartScheduler.requestIntent(context).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) },
                                onStartNow = runVm::startNow,
                            ),
                        )
                    }
                    1 -> {
                        val s by configVm.settings.collectAsStateWithLifecycle()
                        val msg by configVm.message.collectAsStateWithLifecycle()
                        ConfigurationScreen(s, msg, configVm::save, configVm::resetDefaults)
                    }
                    2 -> {
                        val live by logsVm.live.collectAsStateWithLifecycle()
                        val runs by logsVm.runs.collectAsStateWithLifecycle()
                        val opened by logsVm.opened.collectAsStateWithLifecycle()
                        LogsScreen(live.lines, runs, opened, logsVm::open, logsVm::close, logsVm::delete, logsVm::refresh)
                    }
                    else -> {
                        val s by settingsVm.state.collectAsStateWithLifecycle()
                        SettingsScreen(
                            s,
                            settingsVm::setTheme,
                            { context.startActivity(BatteryOptimization.requestIntent(context).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) },
                            settingsVm::logout,
                            onRequestExactAlarms = { context.startActivity(StartScheduler.requestIntent(context).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) },
                        )
                    }
                }
            }
        }
    }
}

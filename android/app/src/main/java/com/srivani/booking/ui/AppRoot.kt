package com.srivani.booking.ui

import android.content.Intent
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.NavigationBarItemDefaults
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.unit.sp
import androidx.compose.ui.platform.LocalContext
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
import com.srivani.booking.service.BatteryOptimization
import com.srivani.booking.service.StartScheduler
/** Bottom navigation: glyph and label per tab. */
private val TABS = listOf("Overview" to "▦", "Run" to "▶", "Pilgrims" to "☷", "History" to "≡", "Settings" to "⚙")
private const val TAB_OVERVIEW = 0
private const val TAB_RUN = 1
private const val TAB_PILGRIMS = 2
private const val TAB_HISTORY = 3

@Composable
fun AppRoot() {
    val settingsVm: SettingsViewModel = viewModel()
    val runVm: RunViewModel = viewModel()
    val logsVm: LogsViewModel = viewModel()
    val overviewVm: OverviewViewModel = viewModel()
    val theme by settingsVm.theme.collectAsStateWithLifecycle()
    var tab by rememberSaveable { mutableIntStateOf(TAB_OVERVIEW) }
    // Account and Quota open from Overview: 0 = none, 1 = Account, 2 = Quota.
    var sub by rememberSaveable { mutableIntStateOf(0) }
    val context = LocalContext.current
    val owner = LocalLifecycleOwner.current
    DisposableEffect(owner) {
        val obs = LifecycleEventObserver { _, e ->
            if (e == Lifecycle.Event.ON_RESUME) {
                settingsVm.refresh()
                runVm.refreshSession()
                runVm.refreshSchedule()
                overviewVm.refresh()
            }
        }
        owner.lifecycle.addObserver(obs)
        onDispose { owner.lifecycle.removeObserver(obs) }
    }
    val form by runVm.form.collectAsStateWithLifecycle()
    val run by runVm.run.collectAsStateWithLifecycle()
    val effective by runVm.settings.collectAsStateWithLifecycle()
    val runActions = RunActions(
        onUsername = runVm::setUsername,
        onLoadUsernames = runVm::loadUsernames,
        onTab = runVm::selectTab,
        onGateway = runVm::setGateway,
        onRefreshPreview = runVm::refreshPreview,
        onLogin = runVm::login,
        onLogout = runVm::logout,
        onStart = runVm::start,
        onStop = runVm::stop,
        onCancelScheduled = runVm::cancelScheduled,
        onAllowExactAlarms = { context.startActivity(StartScheduler.requestIntent(context).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) },
        onStartNow = runVm::startNow,
        onNewBooking = runVm::newBooking,
        onShowAadhaar = runVm::setShowAadhaar,
        onViewLog = { logsVm.openLatest(); tab = TAB_HISTORY },
    )
    AppTheme(theme) {
        val c = Ui.colors
        Scaffold(
            containerColor = c.bg,
            bottomBar = {
                NavigationBar(containerColor = c.navBg) {
                    TABS.forEachIndexed { i, (label, glyph) ->
                        NavigationBarItem(
                            selected = tab == i,
                            onClick = { tab = i; sub = 0 },
                            icon = { Text(glyph, fontSize = 15.sp) },
                            label = { Text(label, fontSize = 10.sp) },
                            alwaysShowLabel = true,
                            modifier = Modifier.testTag("nav-$label"),
                            colors = NavigationBarItemDefaults.colors(
                                selectedIconColor = c.text, selectedTextColor = c.text,
                                unselectedIconColor = c.muted, unselectedTextColor = c.muted,
                                indicatorColor = c.soft,
                            ),
                        )
                    }
                }
            },
        ) { padding ->
            Box(Modifier.padding(padding).fillMaxSize().background(c.bg)) {
                when (tab) {
                    TAB_OVERVIEW -> {
                        val data by overviewVm.data.collectAsStateWithLifecycle()
                        val userStats by runVm.userStats.collectAsStateWithLifecycle()
                        when (sub) {
                            1 -> {
                                LaunchedEffect(Unit) { runVm.refreshUserStats() }
                                AccountScreen(form, run.running, userStats, runActions, runVm::releaseLock, { sub = 0 })
                            }
                            2 -> QuotaScreen(form, run, effective, { runVm.refreshSession(); overviewVm.refresh() }, { sub = 0 })
                            else -> OverviewScreen(
                                form, run, effective, data.stats, data.lastRun,
                                OverviewActions(
                                    onOpenRun = { tab = TAB_RUN },
                                    onOpenPilgrims = { tab = TAB_PILGRIMS },
                                    onOpenHistory = { tab = TAB_HISTORY },
                                    onOpenAccount = { sub = 1 },
                                    onOpenQuota = { sub = 2 },
                                ),
                            )
                        }
                    }
                    TAB_RUN -> RunScreen(form, run, runActions)
                    TAB_PILGRIMS -> PilgrimsScreen(form, runActions)
                    TAB_HISTORY -> {
                        // Runs saved since the app started (or while this tab is open) must show up.
                        LaunchedEffect(run.runId, run.finished) { logsVm.refresh() }
                        val runs by logsVm.runs.collectAsStateWithLifecycle()
                        val opened by logsVm.opened.collectAsStateWithLifecycle()
                        val stats by logsVm.stats.collectAsStateWithLifecycle()
                        val log = opened
                        if (log != null) LogsScreen(log, logsVm::close, logsVm::delete)
                        else HistoryScreen(runs, stats, logsVm::open)
                    }
                    else -> {
                        val s by settingsVm.state.collectAsStateWithLifecycle()
                        val stored by settingsVm.settings.collectAsStateWithLifecycle()
                        SettingsScreen(
                            stored, s, settingsVm::save, settingsVm::resetDefaults, settingsVm::setTheme,
                            { context.startActivity(BatteryOptimization.requestIntent(context).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) },
                            { context.startActivity(StartScheduler.requestIntent(context).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) },
                        )
                    }
                }
            }
        }
    }
}

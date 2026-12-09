package com.srivani.booking.service

import android.app.Notification
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.wifi.WifiManager
import android.os.IBinder
import android.os.PowerManager
import com.srivani.booking.App
import com.srivani.booking.MainActivity
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull

/**
 * Foreground service (type dataSync) that keeps the process alive while an engine run or TTD login
 * is active. The CPU and Wi-Fi locks are held only between the run starting and ending; the service
 * stops itself when the run is over. The engine itself lives in [com.srivani.booking.AppGraph].
 */
class RunService : Service() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private var watcher: Job? = null
    private var wakeLock: PowerManager.WakeLock? = null
    private var wifiLock: WifiManager.WifiLock? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val graph = (application as App).graph
        val foreground = try {
            startForeground(NOTIFICATION_ID, notification("Starting"), ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
            true
        } catch (e: RuntimeException) {
            // Android 14+/15 refuse the start when the daily dataSync budget is used up or the start is not
            // allowed (ForegroundServiceStartNotAllowedException is an IllegalStateException; SecurityException
            // for a missing permission). The run still happens in this process while the app is on screen.
            if (e !is IllegalStateException && e !is SecurityException) throw e
            Notices.post(this, Notices.ID_RUN_ALERT, TimeoutPolicy.MSG_BUDGET)
            false
        }
        if (intent?.action == ACTION_STOP) {
            graph.scope.launch { graph.controller.stop() }
            if (watcher == null) stopSelf()
            return START_NOT_STICKY
        }
        if (watcher == null) {
            val scheduled = intent?.action == ACTION_SCHEDULED
            watcher = scope.launch {
                val state = graph.controller.state
                if (scheduled) {
                    // Alarm start: log in again if the session expired, then start the run (the engine is
                    // invoked once). Hold the locks from here so the CPU stays up during the re-login.
                    acquireLocks()
                    val fired = graph.scope.async { graph.controller.fireScheduled() }.await()
                    if (!fired.ok) {
                        Notices.post(this@RunService, Notices.ID_RUN_ALERT, fired.error ?: "Scheduled start failed")
                    }
                }
                // The caller starts the service just before or after the controller marks the run running.
                val started = withTimeoutOrNull(START_GRACE_MS) { state.first { it.running } }
                if (started != null) {
                    acquireLocks()
                    state.map { it.summary.latest.ifBlank { "Running" } }.distinctUntilChanged().let { flow ->
                        val updates = launch { flow.collect { updateNotification(it) } }
                        state.first { !it.running }
                        updates.cancel()
                    }
                }
                releaseLocks()
                stopForeground(STOP_FOREGROUND_REMOVE)
                stopSelf()
            }
        }
        if (!foreground) updateNotification("Running")
        return START_NOT_STICKY
    }

    /** Android 14 overload (short services); a dataSync timeout arrives in the two-argument form. */
    override fun onTimeout(startId: Int) = handleTimeout()

    /** Android 15: the dataSync budget (6 h per 24 h) ran out. */
    override fun onTimeout(startId: Int, fgsType: Int) = handleTimeout()

    private fun handleTimeout() {
        val graph = (application as App).graph
        val st = graph.controller.state.value
        when (TimeoutPolicy.decide(graph.controller.isRunning, st.bookingPostSent)) {
            TimeoutPolicy.Decision.STOP_SERVICE -> {
                stopForeground(STOP_FOREGROUND_REMOVE)
                stopSelf()
            }
            TimeoutPolicy.Decision.STOP_RUN -> {
                // Same as the Stop button (exit 130, username released). No booking POST was sent yet.
                // Runs in the process scope: the watcher stops this service (and its scope) as soon as the run ends.
                val app = applicationContext
                graph.scope.launch {
                    withTimeoutOrNull(STOP_WAIT_MS) { graph.controller.stop() }
                    Notices.post(app, Notices.ID_RUN_ALERT, TimeoutPolicy.MSG_STOPPED)
                }
            }
            TimeoutPolicy.Decision.KEEP_RUN_DETACHED -> {
                // The booking POST was sent: never cancel. Leave the notification and end the service so the
                // process can finish the payment through the visible checkout screen.
                Notices.post(this, Notices.ID_RUN_ALERT, TimeoutPolicy.MSG_DETACHED)
                stopForeground(STOP_FOREGROUND_DETACH)
                stopSelf()
            }
        }
    }

    override fun onDestroy() {
        releaseLocks()
        scope.cancel()
        super.onDestroy()
    }

    private fun acquireLocks() {
        if (wakeLock == null) {
            wakeLock = getSystemService(PowerManager::class.java)
                .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "srivani:run").apply { acquire(MAX_LOCK_MS) }
        }
        if (wifiLock == null) {
            @Suppress("DEPRECATION")
            wifiLock = applicationContext.getSystemService(WifiManager::class.java)
                .createWifiLock(WifiManager.WIFI_MODE_FULL_LOW_LATENCY, "srivani:run").apply { acquire() }
        }
    }

    private fun releaseLocks() {
        wakeLock?.let { if (it.isHeld) it.release() }
        wakeLock = null
        wifiLock?.let { if (it.isHeld) it.release() }
        wifiLock = null
    }

    private fun updateNotification(text: String) {
        getSystemService(android.app.NotificationManager::class.java).notify(NOTIFICATION_ID, notification(text))
    }

    private fun notification(text: String): Notification {
        val open = PendingIntent.getActivity(
            this, 0, Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val stop = PendingIntent.getService(
            this, 2, Intent(this, RunService::class.java).setAction(ACTION_STOP),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        return Notification.Builder(this, App.CHANNEL_RUN)
            .setSmallIcon(android.R.drawable.ic_popup_sync)
            .setContentTitle("Srivani booking")
            .setContentText(text.take(120))
            .setContentIntent(open)
            .setOngoing(true)
            .addAction(Notification.Action.Builder(null, "Stop", stop).build())
            .build()
    }

    companion object {
        const val NOTIFICATION_ID = 7
        const val ACTION_STOP = "com.srivani.booking.STOP"
        const val ACTION_SCHEDULED = "com.srivani.booking.SCHEDULED"
        private const val STOP_WAIT_MS = 4_000L
        private const val START_GRACE_MS = 15_000L
        private const val MAX_LOCK_MS = 6 * 60 * 60 * 1000L

        /** Call from the foreground app right before or after starting a run or login. */
        fun start(context: Context) {
            context.startForegroundService(Intent(context, RunService::class.java))
        }

        /** From the start alarm: starts the service, which fires the persisted schedule. */
        fun startScheduled(context: Context) {
            context.startForegroundService(Intent(context, RunService::class.java).setAction(ACTION_SCHEDULED))
        }
    }
}

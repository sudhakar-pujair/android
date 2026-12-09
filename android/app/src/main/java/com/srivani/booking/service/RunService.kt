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
        startForeground(NOTIFICATION_ID, notification("Starting"), ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
        if (intent?.action == ACTION_STOP) {
            graph.scope.launch { graph.controller.stop() }
            if (watcher == null) stopSelf()
            return START_NOT_STICKY
        }
        if (watcher == null) {
            watcher = scope.launch {
                val state = graph.controller.state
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
        return START_NOT_STICKY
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
        private const val START_GRACE_MS = 15_000L
        private const val MAX_LOCK_MS = 6 * 60 * 60 * 1000L

        /** Call from the foreground app right before or after starting a run or login. */
        fun start(context: Context) {
            context.startForegroundService(Intent(context, RunService::class.java))
        }
    }
}

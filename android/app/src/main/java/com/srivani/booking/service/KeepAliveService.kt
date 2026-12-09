package com.srivani.booking.service

import android.app.Notification
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import com.srivani.booking.App
import kotlinx.coroutines.launch

/**
 * Short-lived foreground service (type shortService, at most about 3 minutes) that sends one TTD
 * session keep-alive ping while a scheduled start is waiting. [onTimeout] stops it.
 */
class KeepAliveService : Service() {
    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val graph = (application as App).graph
        val n = Notification.Builder(this, App.CHANNEL_RUN)
            .setSmallIcon(android.R.drawable.ic_popup_sync)
            .setContentTitle("Srivani booking")
            .setContentText("Keeping the TTD session alive")
            .build()
        try {
            if (Build.VERSION.SDK_INT >= 34) {
                startForeground(Notices.ID_KEEPALIVE, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_SHORT_SERVICE)
            } else {
                startForeground(Notices.ID_KEEPALIVE, n)
            }
        } catch (_: IllegalStateException) {
            // start not allowed right now: the ping still runs in the process
        } catch (_: SecurityException) {
        }
        graph.scope.launch {
            try {
                val r = graph.controller.keepSessionAlive()
                if (r.expired) Notices.post(this@KeepAliveService, Notices.ID_KEEPALIVE + 100, TimeoutPolicy.MSG_SESSION_EXPIRED)
            } finally {
                stopForeground(STOP_FOREGROUND_REMOVE)
                stopSelf(startId)
            }
        }
        return START_NOT_STICKY
    }

    override fun onTimeout(startId: Int) {
        stopSelf(startId)
    }

    override fun onTimeout(startId: Int, fgsType: Int) {
        stopSelf(startId)
    }

    companion object {
        fun start(context: Context) {
            context.startForegroundService(Intent(context, KeepAliveService::class.java))
        }
    }
}

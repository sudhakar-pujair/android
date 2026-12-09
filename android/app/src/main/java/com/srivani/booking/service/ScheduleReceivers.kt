package com.srivani.booking.service

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import com.srivani.booking.App

/** The start alarm: starts the dataSync [RunService] (the alarm-clock exemption allows it) when a schedule exists. */
class StartAlarmReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val graph = (context.applicationContext as App).graph
        if (graph.scheduleStore.read() != null) RunService.startScheduled(context)
    }
}

/** Keep-alive alarm: a short foreground service pings TTD once; the next ping is armed only while a schedule exists. */
class KeepAliveReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val graph = (context.applicationContext as App).graph
        val s = graph.scheduleStore.read() ?: return
        val now = System.currentTimeMillis()
        if (now >= s.fireAtMs) return // the start alarm takes over
        KeepAliveService.start(context)
        val next = graph.keepAliveMs()
        // Never ping after the start alarm is due; the run itself keeps the session warm.
        if (now + next < s.fireAtMs) graph.scheduler.armKeepAlive(next)
    }
}

/** Re-arms the alarms after a reboot or an app update (AlarmManager forgets them). Never starts a dataSync service from boot. */
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val action = intent.action
        if (action != Intent.ACTION_BOOT_COMPLETED && action != Intent.ACTION_MY_PACKAGE_REPLACED) return
        val graph = (context.applicationContext as App).graph
        val s = graph.scheduleStore.read() ?: return
        val now = System.currentTimeMillis()
        when {
            s.fireAtMs > now && graph.scheduler.canScheduleExact() -> {
                graph.scheduler.arm(s.fireAtMs)
                val next = graph.keepAliveMs()
                if (now + next < s.fireAtMs) graph.scheduler.armKeepAlive(next)
            }
            s.releaseEpochMs > now -> {
                graph.scheduleStore.clear()
                Notices.post(context, Notices.ID_BOOT, TimeoutPolicy.MSG_MISSED)
            }
            else -> graph.scheduleStore.clear()
        }
    }
}

package com.srivani.booking.service

import android.app.AlarmManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Build
import com.srivani.booking.MainActivity

/**
 * Exact alarms for a scheduled start. The start alarm is an alarm clock (`setAlarmClock`), which also
 * exempts the foreground-service start at fire time; the keep-alive chain uses `setExactAndAllowWhileIdle`.
 */
class StartScheduler(context: Context) {
    private val ctx = context.applicationContext
    private val alarms = ctx.getSystemService(AlarmManager::class.java)

    fun canScheduleExact(): Boolean = Build.VERSION.SDK_INT < Build.VERSION_CODES.S || alarms.canScheduleExactAlarms()

    fun arm(fireAtMs: Long) {
        val show = PendingIntent.getActivity(
            ctx, 0, Intent(ctx, MainActivity::class.java), PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        alarms.setAlarmClock(AlarmManager.AlarmClockInfo(fireAtMs, show), startIntent())
    }

    fun cancel() {
        alarms.cancel(startIntent())
        cancelKeepAlive()
    }

    fun armKeepAlive(inMs: Long) {
        alarms.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, System.currentTimeMillis() + inMs, keepAliveIntent())
    }

    fun cancelKeepAlive() {
        alarms.cancel(keepAliveIntent())
    }

    companion object {
        /** Settings screen where the user allows exact alarms for this app (API 31+). */
        fun requestIntent(context: Context): Intent =
            Intent(android.provider.Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM, android.net.Uri.parse("package:${context.packageName}"))
    }

    private fun startIntent() = PendingIntent.getBroadcast(
        ctx, 1, Intent(ctx, StartAlarmReceiver::class.java), PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )

    private fun keepAliveIntent() = PendingIntent.getBroadcast(
        ctx, 2, Intent(ctx, KeepAliveReceiver::class.java), PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )
}

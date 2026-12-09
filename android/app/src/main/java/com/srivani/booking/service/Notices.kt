package com.srivani.booking.service

import android.app.Notification
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import com.srivani.booking.App
import com.srivani.booking.MainActivity

/** One-off user-visible messages (not the ongoing run notification). */
object Notices {
    const val ID_RUN_ALERT = 8
    const val ID_KEEPALIVE = 9
    const val ID_BOOT = 10

    fun post(context: Context, id: Int, text: String) {
        val open = PendingIntent.getActivity(
            context, 0, Intent(context, MainActivity::class.java),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val n = Notification.Builder(context, App.CHANNEL_ALERT)
            .setSmallIcon(android.R.drawable.ic_dialog_info)
            .setContentTitle("Srivani booking")
            .setContentText(text)
            .setStyle(Notification.BigTextStyle().bigText(text))
            .setContentIntent(open)
            .setAutoCancel(true)
            .build()
        try {
            context.getSystemService(NotificationManager::class.java).notify(id, n)
        } catch (_: SecurityException) {
            // notifications not permitted
        }
    }
}

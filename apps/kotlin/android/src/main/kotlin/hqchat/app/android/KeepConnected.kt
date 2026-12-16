package hqchat.app.android

import android.app.Notification
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder

/**
 * The fallback when FCM is late or absent (Doze, an OEM battery killer, a
 * build without Firebase): a foreground service that keeps the app's process,
 * and so the broker connection, alive, with a quiet ongoing notice. The user
 * turns it on in the app; it is never on by default.
 */
class KeepConnected : Service() {
    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        Notifier.createChannels(this)
        val notice =
            Notification.Builder(this, Notifier.CONNECTION)
                .setSmallIcon(R.drawable.ic_notification)
                .setContentTitle(getString(R.string.keep_connected_title))
                .setContentText(getString(R.string.keep_connected_text))
                .setOngoing(true)
                // The user just turned it on: show the notice now, not after Android's 10 s grace.
                .setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE)
                .setContentIntent(Notifier.openApp(this))
                .build()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            startForeground(NOTICE_ID, notice, ServiceInfo.FOREGROUND_SERVICE_TYPE_REMOTE_MESSAGING)
        } else {
            // Android 12 and 13 have no remote-messaging type, and need none.
            startForeground(NOTICE_ID, notice)
        }
        (application as? HQChatApp)?.wake()
        return START_STICKY
    }

    override fun onBind(intent: Intent?): IBinder? = null

    companion object {
        const val NOTICE_ID = 2

        fun start(context: Context) {
            context.startForegroundService(Intent(context, KeepConnected::class.java))
        }

        fun stop(context: Context) {
            context.stopService(Intent(context, KeepConnected::class.java))
        }
    }
}

package hqchat.app.android

import android.content.Context
import com.google.firebase.FirebaseApp
import com.google.firebase.FirebaseOptions
import com.google.firebase.messaging.FirebaseMessaging
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage
import hqchat.app.Push

/**
 * FCM, started by hand from this build's settings ([BuildConfig]'s
 * FIREBASE_*), not from a google-services.json: a build without them has no
 * FCM, and the app still runs. Auto-init is off in the manifest, so nothing
 * reaches Firebase before [start].
 */
object Fcm {
    val configured: Boolean
        get() =
            listOf(BuildConfig.FIREBASE_APP_ID, BuildConfig.FIREBASE_API_KEY, BuildConfig.FIREBASE_PROJECT_ID, BuildConfig.FIREBASE_SENDER_ID)
                .all { it.isNotEmpty() }

    /** Starts FCM and returns it; null when this build has no Firebase settings. */
    fun start(context: Context): FirebaseMessaging? {
        if (!configured) return null
        if (FirebaseApp.getApps(context).isEmpty()) {
            val options =
                FirebaseOptions.Builder()
                    .setApplicationId(BuildConfig.FIREBASE_APP_ID)
                    .setApiKey(BuildConfig.FIREBASE_API_KEY)
                    .setProjectId(BuildConfig.FIREBASE_PROJECT_ID)
                    .setGcmSenderId(BuildConfig.FIREBASE_SENDER_ID)
                    .build()
            FirebaseApp.initializeApp(context, options)
        }
        return FirebaseMessaging.getInstance().apply { isAutoInitEnabled = true }
    }
}

/** FCM's callbacks: a rotated token goes to the server, a wake shows and reconnects. */
class HQChatMessagingService : FirebaseMessagingService() {
    override fun onNewToken(token: String) {
        (application as? HQChatApp)?.pushToken(token)
    }

    override fun onMessageReceived(message: RemoteMessage) {
        // In the background the system shows the server's notification itself;
        // here the app is in front: show the same words, and reconnect.
        Notifier(this).showWake(Push.wakeNotice(message.data))
        (application as? HQChatApp)?.wake()
    }
}

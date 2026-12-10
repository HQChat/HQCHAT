package hqchat.app.android

import android.app.Application
import hqchat.app.Push
import java.util.concurrent.CopyOnWriteArrayList

/**
 * The process: makes the notification channels, starts FCM when this build
 * has it, and passes wakes and push tokens to whoever runs the core (the
 * profile's session, once open).
 */
class HQChatApp : Application() {
    private val wakeListeners = CopyOnWriteArrayList<() -> Unit>()
    private val tokenListeners = CopyOnWriteArrayList<(String) -> Unit>()

    @Volatile var lastToken: String? = null
        private set

    override fun onCreate() {
        super.onCreate()
        Notifier.createChannels(this)
        Fcm.start(this)?.token?.addOnSuccessListener { pushToken(it) }
    }

    /** Something should reconnect now: a push, or the keep-connected service starting. */
    fun wake() = wakeListeners.forEach { it() }

    /** FCM gave a token (first, or rotated); invalid ones are dropped by [Push.fcmToken] where they are sent. */
    fun pushToken(token: String) {
        lastToken = token
        tokenListeners.forEach { it(token) }
    }

    fun onWake(listener: () -> Unit): AutoCloseable {
        wakeListeners += listener
        return AutoCloseable { wakeListeners -= listener }
    }

    fun onPushToken(listener: (String) -> Unit): AutoCloseable {
        tokenListeners += listener
        lastToken?.let(listener)
        return AutoCloseable { tokenListeners -= listener }
    }
}

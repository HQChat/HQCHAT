package hqchat.app.android

import android.app.Activity
import android.app.Application
import android.os.Bundle
import android.os.Process
import androidx.activity.ComponentActivity
import java.lang.ref.WeakReference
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

    private var started = WeakReference<ComponentActivity>(null)

    /** The activity on screen, for the unlock prompt; null in the background. */
    fun currentActivity(): ComponentActivity? = started.get()

    val inForeground: Boolean get() = started.get() != null

    /** The app above the screens, made on first use (after the core check). */
    val model: AppModel by lazy { AppModel(this) }

    override fun onCreate() {
        super.onCreate()
        // The media sandbox's workers start this class in isolated processes,
        // which reach no system service: nothing of the app runs there.
        if (Process.isIsolated()) return
        registerActivityLifecycleCallbacks(
            object : ActivityLifecycleCallbacks {
                override fun onActivityStarted(activity: Activity) {
                    if (activity is ComponentActivity) started = WeakReference(activity)
                }

                override fun onActivityStopped(activity: Activity) {
                    if (started.get() === activity) started = WeakReference(null)
                }

                override fun onActivityCreated(
                    activity: Activity,
                    state: Bundle?,
                ) = Unit

                override fun onActivityResumed(activity: Activity) = Unit

                override fun onActivityPaused(activity: Activity) = Unit

                override fun onActivitySaveInstanceState(
                    activity: Activity,
                    state: Bundle,
                ) = Unit

                override fun onActivityDestroyed(activity: Activity) = Unit
            },
        )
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

// Push on a device: the messages channel, a wake that shows the same
// content-free words and replaces itself, the keep-connected service as the
// fallback when FCM is late or absent, and FCM off when this build has no
// Firebase settings.

package hqchat.app.android

import android.Manifest
import android.app.NotificationManager
import android.app.Notification
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.rule.GrantPermissionRule
import hqchat.app.Push
import org.junit.After
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

@RunWith(AndroidJUnit4::class)
class PushDeviceTest {
    @get:Rule
    val notifications: GrantPermissionRule = GrantPermissionRule.grant(Manifest.permission.POST_NOTIFICATIONS)

    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val manager = context.getSystemService(NotificationManager::class.java)

    @After
    fun clean() {
        KeepConnected.stop(context)
        manager.cancelAll()
    }

    private fun eventually(what: String, done: () -> Boolean) {
        repeat(50) {
            if (done()) return
            Thread.sleep(100)
        }
        check(done()) { "timed out waiting for $what" }
    }

    @Test
    fun theMessagesChannelIsLoud() {
        Notifier.createChannels(context)
        val channel = assertNotNull(manager.getNotificationChannel(Notifier.MESSAGES))
        assertEquals(NotificationManager.IMPORTANCE_HIGH, channel.importance)
    }

    @Test
    fun aWakeShowsOneContentFreeNotification() {
        val notifier = Notifier(context)
        notifier.showWake(Push.wakeNotice(mapOf("body" to "meet at 6")))
        notifier.showWake(Push.wakeNotice(emptyMap()))
        eventually("the wake") { manager.activeNotifications.any { it.tag == "new-message" } }
        val shown = manager.activeNotifications.filter { it.tag == "new-message" }
        assertEquals(1, shown.size, "a second wake replaces the first")
        val extras = shown.single().notification.extras
        assertEquals("New message", extras.getString(Notification.EXTRA_TITLE))
        assertEquals("You have a new message", extras.getString(Notification.EXTRA_TEXT))
        assertEquals(Notifier.MESSAGES, shown.single().notification.channelId)
        // On the lock screen, only the title: a channel's lock-screen setting is the user's, the notification's is ours.
        val notification = shown.single().notification
        assertEquals(Notification.VISIBILITY_PRIVATE, notification.visibility)
        assertEquals(null, notification.publicVersion.extras.getString(Notification.EXTRA_TEXT))
    }

    @Test
    fun keepConnectedRunsInTheForegroundWithItsNoticeUntilStopped() {
        // The user turns it on from the app, which is in front: Android lets only that start it.
        androidx.test.core.app.ActivityScenario.launch(MainActivity::class.java).use {
            it.onActivity { activity -> KeepConnected.start(activity) }
        }
        eventually("the service's notice") { manager.activeNotifications.any { it.id == KeepConnected.NOTICE_ID } }
        val notice = manager.activeNotifications.single { it.id == KeepConnected.NOTICE_ID }
        assertTrue(notice.isOngoing)
        KeepConnected.stop(context)
        eventually("the notice to go") { manager.activeNotifications.none { it.id == KeepConnected.NOTICE_ID } }
    }

    @Test
    fun withoutFirebaseSettingsFcmIsOffAndTheAppStillRuns() {
        // Test builds carry no Firebase settings (they come from the release build's properties).
        assertFalse(Fcm.configured)
        assertEquals(null, Fcm.start(context))
    }
}

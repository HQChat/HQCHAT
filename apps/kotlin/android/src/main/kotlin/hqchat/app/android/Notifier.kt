package hqchat.app.android

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import hqchat.app.Push

/** The app's notifications: content-free wakes, and the keep-connected notice. */
class Notifier(private val context: Context) {
    private val manager = context.getSystemService(NotificationManager::class.java)

    /** Shows a wake. Its words are [Push.wakeNotice]'s, whatever the push carried; a new one replaces the last. */
    fun showWake(notice: Push.Notice) {
        createChannels(context)
        if (!manager.areNotificationsEnabled()) return
        val public =
            Notification.Builder(context, MESSAGES)
                .setSmallIcon(R.drawable.ic_notification)
                .setContentTitle(notice.title)
                .build()
        val notification =
            Notification.Builder(context, MESSAGES)
                .setSmallIcon(R.drawable.ic_notification)
                .setContentTitle(notice.title)
                .setContentText(notice.body)
                .setCategory(Notification.CATEGORY_MESSAGE)
                .setVisibility(Notification.VISIBILITY_PRIVATE)
                .setPublicVersion(public)
                .setAutoCancel(true)
                .setContentIntent(openApp(context))
                .build()
        manager.notify(notice.tag, WAKE_ID, notification)
    }

    /** A message from a friend, while the app is not in front: their name, never the text. */
    fun showMessage(from: String) = show(context.getString(R.string.notice_message_title), context.getString(R.string.notice_message_from, from), "message:$from")

    /** A first contact whose sender is not proven yet: it names no one. */
    fun showFirstContact() = show(context.getString(R.string.notice_message_title), context.getString(R.string.notice_first_contact), "first-contact")

    fun showInvite(from: String) = show(context.getString(R.string.notice_invite_title), context.getString(R.string.notice_invite_from, from), "invite:$from")

    /** Something written in a group: its name when it has one here, never who wrote it nor the text. */
    fun showGroupMessage(group: String) =
        show(group.ifEmpty { context.getString(R.string.notice_message_title) }, context.getString(R.string.notice_group_message), "group:$group")

    fun showGroupInvite(from: String) = show(context.getString(R.string.notice_group_invite_title), context.getString(R.string.notice_group_invite_from, from), "group-invite:$from")

    private fun show(
        title: String,
        text: String,
        tag: String,
    ) = showWake(Push.Notice(title, text, tag))

    companion object {
        const val MESSAGES = "messages"
        const val CONNECTION = "connection"
        private const val WAKE_ID = 1

        /** The channels, made once; Android keeps the user's changes to them. */
        fun createChannels(context: Context) {
            val manager = context.getSystemService(NotificationManager::class.java)
            manager.createNotificationChannel(
                NotificationChannel(MESSAGES, context.getString(R.string.channel_messages), NotificationManager.IMPORTANCE_HIGH).apply {
                    lockscreenVisibility = Notification.VISIBILITY_PRIVATE
                },
            )
            manager.createNotificationChannel(
                NotificationChannel(CONNECTION, context.getString(R.string.channel_connection), NotificationManager.IMPORTANCE_MIN).apply {
                    setShowBadge(false)
                },
            )
        }

        fun openApp(context: Context): PendingIntent =
            PendingIntent.getActivity(
                context,
                0,
                Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP),
                PendingIntent.FLAG_IMMUTABLE,
            )
    }
}

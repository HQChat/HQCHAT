package hqchat.app

import hqchat.core.PushToken

/** Push on Android: FCM tokens, when to register them, and what a wake shows. */
object Push {
    private val TOKEN = Regex("^[A-Za-z0-9_:-]{100,4096}$")

    /** The token as the engine registers it, or null when the server would refuse it (POST /push/token's rule). */
    fun fcmToken(raw: String): PushToken? = if (TOKEN.matches(raw)) PushToken.Fcm(raw) else null

    /** The words of a wake notification. */
    data class Notice(val title: String, val body: String, val tag: String)

    private val WAKE = Notice(title = "New message", body = "You have a new message", tag = "new-message")

    /**
     * What a wake shows: always the same words, never anything from the
     * payload. The server's wake is content-free; a payload is data a
     * compromised relay could fill, so none of it reaches the screen.
     */
    @Suppress("UNUSED_PARAMETER")
    fun wakeNotice(payload: Map<String, String>): Notice = WAKE

    /** Remembers what this session registered: a token is sent when new or rotated, and again after each sign-in. */
    class Registry {
        private var sent: String? = null

        @Synchronized
        fun shouldRegister(token: String): Boolean = token != sent

        @Synchronized
        fun registered(token: String) {
            sent = token
        }

        @Synchronized
        fun signedIn() {
            sent = null
        }
    }
}

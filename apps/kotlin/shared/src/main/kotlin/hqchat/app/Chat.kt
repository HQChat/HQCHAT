package hqchat.app

import hqchat.core.UnlockReason
import kotlinx.coroutines.flow.StateFlow

/**
 * What the screens need of a profile's conversations: its state, and the
 * actions they take. [ChatStore] is the real one; tests and the demo give a
 * fixed one, so the screens run without a server or a device key.
 */
interface Chat {
    val state: StateFlow<ChatState>

    suspend fun unlock(reason: UnlockReason = UnlockReason.READ): Boolean

    fun open(peer: String)

    fun safetyNumber(peer: String): String?

    suspend fun send(
        text: String,
        peer: String,
    )

    suspend fun retry(msgId: String)

    suspend fun invite(username: String)

    suspend fun accept(peer: String)

    suspend fun cancel(contact: Contact)

    suspend fun remove(contact: Contact)

    suspend fun block(peer: String)

    suspend fun unblock(peer: String)

    suspend fun report(
        peer: String,
        category: String,
        note: String?,
        msgId: String?,
        block: Boolean,
    )

    suspend fun markRead(peer: String)

    suspend fun setVerified(
        peer: String,
        verified: Boolean,
    )

    /** Starts the secure session with [peer] again; they are asked to accept, or theirs is accepted. */
    suspend fun resetSession(peer: String) {}

    /** Accepts the reset [peer] asked for. */
    suspend fun acceptReset(peer: String) {}

    /** Declines the reset [peer] asked for; the session stands. */
    suspend fun declineReset(peer: String) {}
}

package hqchat.app

import hqchat.core.MediaKind
import hqchat.core.OutgoingFile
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

    // Media

    /** Allows or stops one type of media from [peer]; allowing fetches what recently came, video excepted. */
    suspend fun setMediaAllowed(
        peer: String,
        kind: MediaKind,
        allowed: Boolean,
    ) {}

    /** Brings a message's file here: a video tapped, or a fetch that failed. */
    suspend fun fetchMedia(
        peer: String,
        msgId: String,
    ) {}

    /** Sends a file already converted in the media sandbox. */
    suspend fun sendFile(
        peer: String,
        file: OutgoingFile,
    ) {}

    /** A message's file, opened from its sealed copy here; null until it is here. Decode it only in the sandbox. */
    fun mediaContent(
        peer: String,
        msgId: String,
    ): ByteArray? = null

    // Groups

    fun openGroup(group: String) {}

    suspend fun sendToGroup(
        text: String,
        group: String,
    ) {}

    /**
     * Makes a group, invites [inviting] to it, and says which group it made. Once the group is
     * made it is returned whatever becomes of the invitations: those that did not go are said on
     * the group's screen ([ChatState.groupNotices]).
     */
    suspend fun createGroup(
        name: String,
        inviting: List<String> = emptyList(),
    ): String = ""

    /** The admin read the notice on [group]'s screen. */
    fun dismissGroupNotice(group: String) {}

    suspend fun renameGroup(
        group: String,
        name: String,
    ) {}

    suspend fun inviteToGroup(
        group: String,
        peer: String,
    ) {}

    suspend fun cancelGroupInvite(
        group: String,
        peer: String,
    ) {}

    suspend fun acceptGroup(group: String) {}

    suspend fun declineGroup(group: String) {}

    suspend fun removeFromGroup(
        group: String,
        member: String,
    ) {}

    suspend fun handOverGroup(
        group: String,
        to: String,
    ) {}

    suspend fun leaveGroup(group: String) {}

    suspend fun forgetGroup(group: String) {}

    suspend fun markGroupRead(group: String) {}

    suspend fun fetchGroupMedia(
        group: String,
        msgId: String,
    ) {}

    suspend fun sendFileToGroup(
        group: String,
        file: OutgoingFile,
    ) {}

    fun groupMediaContent(
        group: String,
        msgId: String,
    ): ByteArray? = null

    suspend fun reportInGroup(
        group: String,
        member: String,
        category: String,
        note: String?,
        msgId: String?,
        block: Boolean,
    ) {}

    /** A file can be handed in with a report: this build carries the moderation key. */
    val canReportFiles: Boolean get() = false
}

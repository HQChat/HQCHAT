package hqchat.app

import hqchat.core.MediaKind
import hqchat.core.MediaRange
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

    /**
     * Streams a video: the parts covering [ranges] are fetched and checked,
     * and the rest follows in the background. True once they are here, false
     * if the video could not be fetched (its state then says why).
     */
    suspend fun streamMedia(
        peer: String,
        msgId: String,
        ranges: List<MediaRange>,
    ): Boolean = false

    /** The parts of a video covering [ranges], as a sandbox job takes its file; null if they are not here. */
    fun mediaParts(
        peer: String,
        msgId: String,
        ranges: List<MediaRange>,
    ): ByteArray? = null

    /** A file can be handed in with a report: this build carries the moderation key. */
    val canReportFiles: Boolean get() = false
}

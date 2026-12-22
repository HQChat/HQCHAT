// A profile's conversations in memory, as the Apple UI tests' DEMO_MODE seeds
// them: the screens run their real flows with no server and no device key.

package hqchat.app.android

import hqchat.app.AppError
import hqchat.app.Chat
import hqchat.app.ChatState
import hqchat.app.Contact
import hqchat.app.MediaState
import hqchat.core.Attachment
import hqchat.core.ConnState
import hqchat.core.Delivery
import hqchat.core.MediaKind
import hqchat.core.MediaSummary
import hqchat.core.Message
import hqchat.core.UnlockReason
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.update

class DemoChat(
    unlocked: Boolean = true,
    private val unlockAccepted: Boolean = true,
    /** The media types Milo's files are accepted in. */
    miloAllows: Set<MediaKind> = emptySet(),
    override val canReportFiles: Boolean = false,
    /** Files already here, as if fetched. */
    ready: Set<String> = emptySet(),
    /** Sarah's conversation ends with a message of ours that was not sent. */
    failed: Boolean = false,
    /** What every file holds: one byte for the fake media, a real file for the real one. */
    private val content: ByteArray = byteArrayOf(1),
) : Chat {
    data class Report(val peer: String, val category: String, val note: String?, val block: Boolean, val msgId: String? = null)

    val reports = mutableListOf<Report>()
    val sent = mutableListOf<Pair<String, String>>()
    val allowed = mutableListOf<Triple<String, MediaKind, Boolean>>()
    val fetched = mutableListOf<String>()
    private var clock = 1_700_000_000_000L

    private val history =
        mutableMapOf(
            SARAH to
                listOf(
                    message(SARAH, "Are you on site?", outgoing = false),
                    message(SARAH, "On my way", outgoing = true, delivery = Delivery.DELIVERED),
                    message(SARAH, "Standing by 👍", outgoing = false),
                ) + if (failed) listOf(message(SARAH, "Are you there?", outgoing = true, delivery = Delivery.FAILED)) else emptyList(),
            MILO to
                listOf(
                    file(MILO, PHOTO_ID, MediaKind.IMAGE),
                    file(MILO, VIDEO_ID, MediaKind.VIDEO),
                ),
        )

    private val _state =
        MutableStateFlow(
            ChatState(
                contacts =
                    listOf(
                        Contact(SARAH, "sarah_k", Contact.Kind.FRIEND, online = true, unread = 1u, lastMessage = history.getValue(SARAH).last(), hasKey = true),
                        Contact(MILO, "milo", Contact.Kind.FRIEND, hasKey = true, mediaAllowed = miloAllows),
                        Contact(JORDAN, "jordan", Contact.Kind.INVITE_RECEIVED),
                        Contact("riley", "riley", Contact.Kind.INVITE_SENT),
                    ),
                connection = ConnState.CONNECTED,
                unlocked = unlocked,
                myId = "e".repeat(64),
                media = ready.associateWith { MediaState.Ready },
            ),
        )
    override val state: StateFlow<ChatState> = _state

    private fun message(
        peer: String,
        text: String,
        outgoing: Boolean,
        delivery: Delivery? = null,
    ) = Message(msgId = "m${clock++}", peer = peer, outgoing = outgoing, text = text, at = clock, delivery = delivery)

    private fun file(
        peer: String,
        id: String,
        kind: MediaKind,
    ) = Message(
        msgId = id,
        peer = peer,
        outgoing = false,
        text = "",
        at = clock++,
        delivery = null,
        attachment = Attachment.Media(MediaSummary(kind, 640u, 480u, 0u, 2_400_000u, ByteArray(0), "")),
    )

    private fun contacts(change: (List<Contact>) -> List<Contact>) = _state.update { it.copy(contacts = change(it.contacts)) }

    private fun contact(
        peer: String,
        change: (Contact) -> Contact,
    ) = contacts { list -> list.map { if (it.id == peer) change(it) else it } }

    override suspend fun unlock(reason: UnlockReason): Boolean {
        if (!unlockAccepted) {
            _state.update { it.copy(unlockDeclined = true) }
            return false
        }
        _state.update { it.copy(unlocked = true, unlockDeclined = false) }
        return true
    }

    override fun open(peer: String) {
        if (!_state.value.unlocked) return _state.update { it.copy(conversations = it.conversations + (peer to emptyList())) }
        _state.update { it.copy(conversations = it.conversations + (peer to history[peer].orEmpty())) }
    }

    override fun safetyNumber(peer: String): String = "37462 01948 55120 93841 20476 66013"

    override suspend fun send(
        text: String,
        peer: String,
    ) {
        if (!_state.value.unlocked && !unlock(UnlockReason.SEND)) throw AppError.locked
        sent += peer to text
        val m = message(peer, text, outgoing = true, delivery = Delivery.SENT)
        history[peer] = history[peer].orEmpty() + m
        _state.update { it.copy(conversations = it.conversations + (peer to history.getValue(peer))) }
        contact(peer) { it.copy(lastMessage = m) }
    }

    override suspend fun retry(msgId: String) = Unit

    override suspend fun invite(username: String) {
        if (username == "nobody") throw AppError(AppError.Kind.SERVER, "No account with that username.", "USER_NOT_FOUND")
        contacts { it + Contact(username, username, Contact.Kind.INVITE_SENT) }
    }

    override suspend fun accept(peer: String) = contact(peer) { it.copy(kind = Contact.Kind.FRIEND, hasKey = true) }

    override suspend fun cancel(contact: Contact) = contacts { list -> list.filterNot { it.id == contact.id } }

    override suspend fun remove(contact: Contact) = contacts { list -> list.filterNot { it.id == contact.id } }

    override suspend fun block(peer: String) = contact(peer) { it.copy(blocked = true) }

    override suspend fun unblock(peer: String) = contact(peer) { it.copy(blocked = false) }

    override suspend fun report(
        peer: String,
        category: String,
        note: String?,
        msgId: String?,
        block: Boolean,
    ) {
        reports += Report(peer, category, note, block, msgId)
        if (block) block(peer)
    }

    override suspend fun markRead(peer: String) = contact(peer) { it.copy(unread = 0u) }

    override suspend fun setVerified(
        peer: String,
        verified: Boolean,
    ) = contact(peer) { it.copy(verified = verified) }

    override suspend fun setMediaAllowed(
        peer: String,
        kind: MediaKind,
        allowed: Boolean,
    ) {
        this.allowed += Triple(peer, kind, allowed)
        contact(peer) { it.copy(mediaAllowed = if (allowed) it.mediaAllowed + kind else it.mediaAllowed - kind) }
    }

    override suspend fun fetchMedia(
        peer: String,
        msgId: String,
    ) {
        fetched += msgId
        _state.update { it.copy(media = it.media + (msgId to MediaState.Fetching)) }
    }

    /** Every file is here. */
    override fun mediaContent(
        peer: String,
        msgId: String,
    ): ByteArray = content

    companion object {
        const val PHOTO_ID = "milo-photo"
        const val VIDEO_ID = "milo-video"
        val SARAH = "5".repeat(64)
        val MILO = "6".repeat(64)
        val JORDAN = "7".repeat(64)
    }
}

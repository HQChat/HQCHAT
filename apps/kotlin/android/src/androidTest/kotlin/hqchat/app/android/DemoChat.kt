// A profile's conversations in memory, as the Apple UI tests' DEMO_MODE seeds
// them: the screens run their real flows with no server and no device key.

package hqchat.app.android

import hqchat.app.AppError
import hqchat.app.Chat
import hqchat.app.ChatState
import hqchat.app.Contact
import hqchat.app.GroupChat
import hqchat.app.MediaState
import hqchat.app.Presentation
import hqchat.core.Attachment
import hqchat.core.ConnState
import hqchat.core.Delivery
import hqchat.core.GroupInviteView
import hqchat.core.GroupInviteeView
import hqchat.core.GroupMemberView
import hqchat.core.MediaKind
import hqchat.core.MediaSummary
import hqchat.core.Message
import hqchat.core.UnlockReason
import kotlinx.coroutines.CompletableDeferred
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
    /** The profile is in groups: one it runs, one it was invited to. */
    groups: Boolean = false,
    /** The profile runs the group; otherwise Sarah does. */
    admin: Boolean = true,
    /** Milo's conversation ends with a photo of ours on its way up, this far. */
    uploading: Float? = null,
) : Chat {
    data class Report(val peer: String, val category: String, val note: String?, val block: Boolean, val msgId: String? = null)

    val reports = mutableListOf<Report>()
    val sent = mutableListOf<Pair<String, String>>()
    val allowed = mutableListOf<Triple<String, MediaKind, Boolean>>()
    val fetched = mutableListOf<String>()

    /** What was done to a group, in words: `invite:<peer>`, `remove:<member>`, `leave`. */
    val groupActions = mutableListOf<String>()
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
                ) + if (uploading != null) listOf(file(MILO, OWN_PHOTO_ID, MediaKind.IMAGE, outgoing = true)) else emptyList(),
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
                myId = ME,
                media = ready.associateWith { MediaState.Ready },
                uploading = if (uploading != null) mapOf(OWN_PHOTO_ID to uploading) else emptyMap(),
                groups = if (groups) listOf(hike(admin)) else emptyList(),
                groupInvites = if (groups) listOf(GroupInviteView(group = BOOKS, from = JORDAN, fromUsername = "jordan", members = 5u, sentAt = 1_700_000_000_000L)) else emptyList(),
            ),
        )

    /** Our photo is through, as the engine would report it. */
    fun uploaded() = _state.update { it.copy(uploading = emptyMap()) }

    /** The link, as the engine would report it. */
    fun connection(state: ConnState) = _state.update { it.copy(connection = state) }

    private val groupHistory =
        mutableMapOf(
            HIKE to
                listOf(
                    inGroup(SARAH, "Who brings the stove?"),
                    inGroup(PAVEL, "I can"),
                    inGroup(PAVEL, "and the map"),
                    inGroup(ME, "Great, see you at 8", outgoing = true, delivered = 1u, recipients = 2u),
                    inGroup(SARAH, "leaving now").copy(missed = 2u),
                ),
        )

    private fun hike(admin: Boolean) =
        GroupChat(
            id = HIKE,
            name = "Weekend hike",
            admin = if (admin) ME else SARAH,
            members =
                listOf(
                    GroupMemberView(id = ME, username = "me", me = true, friend = false, verified = false),
                    GroupMemberView(id = SARAH, username = "sarah_k", me = false, friend = true, verified = false),
                    GroupMemberView(id = PAVEL, username = "pavel_k", me = false, friend = false, verified = false),
                ),
            invited = if (admin) listOf(GroupInviteeView(id = MILO, username = "milo", sentAt = 1_700_000_000_000L)) else emptyList(),
            unread = 2u,
            lastMessage = Message(msgId = "g-last", peer = SARAH, outgoing = false, text = "leaving now", at = 1_700_000_100_000L, delivery = null, group = HIKE),
        )

    private fun inGroup(
        from: String,
        text: String,
        outgoing: Boolean = false,
        delivered: UInt = 0u,
        recipients: UInt = 0u,
    ) = Message(
        msgId = "g${clock++}",
        peer = from,
        outgoing = outgoing,
        text = text,
        at = clock,
        delivery = if (outgoing) Delivery.SENT else null,
        group = HIKE,
        delivered = delivered,
        recipients = recipients,
    )

    private fun group(
        id: String,
        change: (GroupChat) -> GroupChat,
    ) = _state.update { s -> s.copy(groups = s.groups.map { if (it.id == id) change(it) else it }) }

    private fun member(
        id: String,
        change: (GroupMemberView) -> GroupMemberView,
    ) = _state.update { s -> s.copy(groups = s.groups.map { g -> g.copy(members = g.members.map { if (it.id == id) change(it) else it }) }) }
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
        outgoing: Boolean = false,
    ) = Message(
        msgId = id,
        peer = peer,
        outgoing = outgoing,
        text = "",
        at = clock++,
        delivery = if (outgoing) Delivery.SENDING else null,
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

    /** While set, the answers to requests and invitations wait for it, as on a slow link. */
    var held: CompletableDeferred<Unit>? = null

    /** What was asked of requests, in order, answered or not. */
    val asked = mutableListOf<String>()

    override suspend fun accept(peer: String) {
        asked += "accept:$peer"
        held?.await()
        contact(peer) { it.copy(kind = Contact.Kind.FRIEND, hasKey = true) }
    }

    override suspend fun cancel(contact: Contact) {
        asked += "cancel:${contact.username}"
        held?.await()
        contacts { list -> list.filterNot { it.id == contact.id } }
    }

    override suspend fun remove(contact: Contact) = contacts { list -> list.filterNot { it.id == contact.id } }

    override suspend fun block(peer: String) {
        contact(peer) { it.copy(blocked = true) }
        member(peer) { it.copy(blocked = true) }
    }

    override suspend fun unblock(peer: String) {
        contact(peer) { it.copy(blocked = false) }
        member(peer) { it.copy(blocked = false) }
    }

    override suspend fun report(
        peer: String,
        category: String,
        note: String?,
        msgId: String?,
        block: Boolean,
    ) {
        held?.await()
        reports += Report(peer, category, note, block, msgId)
        if (block) block(peer)
    }

    override suspend fun markRead(peer: String) = contact(peer) { it.copy(unread = 0u) }

    override suspend fun setVerified(
        peer: String,
        verified: Boolean,
    ) {
        contact(peer) { it.copy(verified = verified) }
        member(peer) { it.copy(verified = verified) }
    }

    override suspend fun setMediaAllowed(
        peer: String,
        kind: MediaKind,
        allowed: Boolean,
    ) {
        this.allowed += Triple(peer, kind, allowed)
        contact(peer) { it.copy(mediaAllowed = if (allowed) it.mediaAllowed + kind else it.mediaAllowed - kind) }
        member(peer) { it.copy(mediaAllowed = if (allowed) it.mediaAllowed + kind else it.mediaAllowed - kind) }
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

    // Groups

    override fun openGroup(group: String) {
        val shown = if (_state.value.unlocked) groupHistory[group].orEmpty() else emptyList()
        _state.update { it.copy(groupConversations = it.groupConversations + (group to shown)) }
    }

    override suspend fun sendToGroup(
        text: String,
        group: String,
    ) {
        sent += group to text
        val m = inGroup(ME, text, outgoing = true, recipients = 2u).copy(group = group)
        groupHistory[group] = groupHistory[group].orEmpty() + m
        _state.update { it.copy(groupConversations = it.groupConversations + (group to groupHistory.getValue(group))) }
        group(group) { it.copy(lastMessage = m) }
    }

    override suspend fun createGroup(
        name: String,
        inviting: List<String>,
    ): String {
        if (name == "refused") throw AppError(AppError.Kind.SERVER, "You're in as many groups as an account can be.", "GROUP_LIMIT")
        groupActions += "create:$name:" + inviting.joinToString(",") { peer -> _state.value.contacts.first { it.id == peer }.username }
        val made =
            GroupChat(
                id = MADE,
                name = name,
                admin = ME,
                members = listOf(GroupMemberView(id = ME, username = "me", me = true, friend = false, verified = false)),
                invited = inviting.map { peer -> GroupInviteeView(id = peer, username = _state.value.contacts.first { it.id == peer }.username, sentAt = clock) },
            )
        _state.update { it.copy(groups = it.groups + made) }
        if (name == "half") _state.update { it.copy(groupNotices = mapOf(MADE to Presentation.notInvited(1, 1, "This group is full."))) }
        return MADE
    }

    override fun dismissGroupNotice(group: String) = _state.update { it.copy(groupNotices = it.groupNotices - group) }

    override suspend fun renameGroup(
        group: String,
        name: String,
    ) {
        groupActions += "rename:$name"
        group(group) { it.copy(name = name) }
    }

    override suspend fun inviteToGroup(
        group: String,
        peer: String,
    ) {
        groupActions += "invite:$peer"
        group(group) { g -> g.copy(invited = g.invited + GroupInviteeView(id = peer, username = _state.value.contacts.firstOrNull { it.id == peer }?.username, sentAt = clock)) }
    }

    override suspend fun cancelGroupInvite(
        group: String,
        peer: String,
    ) {
        groupActions += "withdraw:$peer"
        group(group) { g -> g.copy(invited = g.invited.filterNot { it.id == peer }) }
    }

    override suspend fun acceptGroup(group: String) {
        groupActions += "accept:$group"
        held?.await()
        _state.update { it.copy(groupInvites = it.groupInvites.filterNot { i -> i.group == group }) }
    }

    override suspend fun declineGroup(group: String) {
        groupActions += "decline:$group"
        _state.update { it.copy(groupInvites = it.groupInvites.filterNot { i -> i.group == group }) }
    }

    override suspend fun removeFromGroup(
        group: String,
        member: String,
    ) {
        groupActions += "remove:$member"
        group(group) { g -> g.copy(members = g.members.filterNot { it.id == member }) }
    }

    override suspend fun handOverGroup(
        group: String,
        to: String,
    ) {
        groupActions += "hand-over:$to"
        group(group) { it.copy(admin = to, invited = emptyList()) }
    }

    override suspend fun leaveGroup(group: String) {
        groupActions += "leave"
        group(group) { it.copy(left = true) }
    }

    override suspend fun forgetGroup(group: String) {
        groupActions += "forget"
        _state.update { it.copy(groups = it.groups.filterNot { g -> g.id == group }, groupConversations = it.groupConversations - group) }
    }

    override suspend fun markGroupRead(group: String) = group(group) { it.copy(unread = 0u) }

    override suspend fun reportInGroup(
        group: String,
        member: String,
        category: String,
        note: String?,
        msgId: String?,
        block: Boolean,
    ) {
        reports += Report(member, category, note, block, msgId)
        if (block) block(member)
    }

    companion object {
        val ME = "e".repeat(64)
        val PAVEL = "8".repeat(64)
        val HIKE = "a".repeat(64)
        val BOOKS = "b".repeat(64)
        val MADE = "c".repeat(64)
        const val PHOTO_ID = "milo-photo"
        const val OWN_PHOTO_ID = "own-photo"
        const val VIDEO_ID = "milo-video"
        val SARAH = "5".repeat(64)
        val MILO = "6".repeat(64)
        val JORDAN = "7".repeat(64)
    }
}

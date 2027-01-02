package hqchat.app

import hqchat.core.Action
import hqchat.core.ConnState
import hqchat.core.CoreException
import hqchat.core.Delivery
import hqchat.core.Effect
import hqchat.core.Engine
import hqchat.core.FriendView
import hqchat.core.GroupInviteView
import hqchat.core.GroupInviteeView
import hqchat.core.GroupMemberView
import hqchat.core.GroupView
import hqchat.core.InviteView
import hqchat.core.MediaFailure
import hqchat.core.MediaKind
import hqchat.core.Message
import hqchat.core.OutgoingFile
import hqchat.core.PushToken
import hqchat.core.ReportInput
import hqchat.core.SentInviteView
import hqchat.core.UnlockReason
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withTimeoutOrNull

/** A friend, a request either way, or an identity kept read-only, as the lists show it. */
data class Contact(
    /** The friend's or requester's id; for a request sent, the username it went to. */
    val id: String,
    val username: String,
    val kind: Kind,
    val online: Boolean = false,
    val unread: UInt = 0u,
    val lastMessage: Message? = null,
    val hasKey: Boolean = false,
    val verified: Boolean = false,
    val blocked: Boolean = false,
    /** Their account is gone: kept read-only until forgotten. */
    val vanished: Boolean = false,
    /** The media types this user accepts from them; none until allowed. */
    val mediaAllowed: Set<MediaKind> = emptySet(),
) {
    enum class Kind { FRIEND, INVITE_RECEIVED, INVITE_SENT }

    /** Nothing can be sent: blocked, or the account is gone. */
    val readOnly: Boolean get() = blocked || vanished

    companion object {
        /**
         * A group's member who is not a contact, in the shape the screens made
         * for a contact take (the safety number, a report, a file's opt-in).
         * They have no conversation, no presence and no session of their own.
         */
        fun of(m: GroupMemberView) =
            Contact(
                id = m.id,
                username = m.username?.takeIf { it.isNotEmpty() } ?: m.id.take(8),
                kind = Kind.FRIEND,
                hasKey = true,
                verified = m.verified,
                blocked = m.blocked,
                mediaAllowed = m.mediaAllowed.toSet(),
            )

        internal fun of(
            f: FriendView,
            last: Message?,
        ) = Contact(
            id = f.id,
            username = f.username ?: f.id.take(8),
            kind = Kind.FRIEND,
            online = f.online,
            unread = f.unread,
            lastMessage = last,
            hasKey = f.hasKey,
            verified = f.verified,
            blocked = f.blockedAt != null,
            vanished = f.vanishedAt != null,
            mediaAllowed = f.mediaAllowed.toSet(),
        )

        internal fun of(i: InviteView) = Contact(i.id, i.username, Kind.INVITE_RECEIVED)

        internal fun of(s: SentInviteView) = Contact(s.to, s.to, Kind.INVITE_SENT)
    }
}

/** A group as the list and its screens read it. */
data class GroupChat(
    val id: String,
    /** The name its admin sealed; none until the first roster arrives. */
    val name: String?,
    /** None once the admin's account is gone. */
    val admin: String?,
    val members: List<GroupMemberView>,
    /** Whom the admin invited and who has not answered. */
    val invited: List<GroupInviteeView> = emptyList(),
    val unread: UInt = 0u,
    val lastMessage: Message? = null,
    /** The user left it or was removed: its history stays and nothing is written to it. */
    val left: Boolean = false,
    /** It has no admin any more: nobody can change who is in it. */
    val frozen: Boolean = false,
) {
    val title: String get() = Presentation.groupTitle(name)

    /** Nobody administers a group they left. */
    val iAmAdmin: Boolean get() = !left && admin != null && members.any { it.me && it.id == admin }

    /** This user blocked the admin: the admin's changes no longer reach them. */
    val adminIsBlocked: Boolean get() = members.any { it.id == admin && it.blocked && !it.me }

    /** Invitations, removals and the hand-over are possible at all. */
    val canChange: Boolean get() = iAmAdmin && !frozen

    val canWrite: Boolean get() = !left

    fun member(id: String): GroupMemberView? = members.firstOrNull { it.id == id }

    /** What a member is called: their username, else the start of their id (also for someone no longer in it). */
    fun nameOf(member: String): String = member(member)?.username?.takeIf { it.isNotEmpty() } ?: member.take(8)

    companion object {
        /** The most members a group holds, pending invitations included. */
        const val MEMBER_LIMIT = 32

        /** A name the protocol takes: something to show, in at most 64 bytes, with no control character. */
        fun isValidName(name: String): Boolean {
            val trimmed = name.trim()
            return trimmed.isNotEmpty() && trimmed.toByteArray(Charsets.UTF_8).size <= 64 && trimmed.none { it.isISOControl() }
        }

        internal fun of(
            g: GroupView,
            last: Message?,
        ) = GroupChat(
            id = g.id,
            name = g.name,
            admin = g.admin,
            members = g.members,
            invited = g.invited,
            unread = g.unread,
            lastMessage = last,
            left = g.left,
            frozen = g.frozen,
        )
    }
}

/** The engine's reads, which need no shell: the lists, the history, the safety number. */
interface CoreReads {
    fun friends(): List<FriendView>

    fun invites(): List<InviteView>

    fun sentInvites(): List<SentInviteView>

    /** The last [limit] messages with [peer], oldest first; throws while locked. */
    fun history(
        peer: String,
        limit: UInt,
    ): List<Message>

    fun myId(): String?

    fun fingerprint(peer: String): String?

    /** A message's file, opened from its sealed copy here; null until it is here. */
    fun mediaContent(
        peer: String,
        msgId: String,
    ): ByteArray? = null

    fun groups(): List<GroupView> = emptyList()

    fun groupInvites(): List<GroupInviteView> = emptyList()

    /** The last [limit] messages of [group], oldest first, whoever wrote them; throws while locked. */
    fun groupHistory(
        group: String,
        limit: UInt,
    ): List<Message> = emptyList()

    fun groupMediaContent(
        group: String,
        msgId: String,
    ): ByteArray? = null
}

class EngineReads(private val engine: Engine) : CoreReads {
    override fun friends() = engine.friends()

    override fun invites() = engine.invites()

    override fun sentInvites() = engine.sentInvites()

    override fun history(
        peer: String,
        limit: UInt,
    ) = engine.history(peer, null, limit)

    override fun myId() = engine.myId()

    override fun fingerprint(peer: String) = engine.fingerprint(peer)

    override fun mediaContent(
        peer: String,
        msgId: String,
    ): ByteArray? =
        try {
            engine.mediaContent(peer, msgId)
        } catch (_: CoreException) {
            null
        }

    override fun groups() = engine.groups()

    override fun groupInvites() = engine.groupInvites()

    override fun groupHistory(
        group: String,
        limit: UInt,
    ) = engine.groupHistory(group, null, limit)

    override fun groupMediaContent(
        group: String,
        msgId: String,
    ): ByteArray? =
        try {
            engine.groupMediaContent(group, msgId)
        } catch (_: CoreException) {
            null
        }
}

/** Where a message's file stands, as the engine last said. */
sealed interface MediaState {
    /** Asked for and on its way. */
    data object Fetching : MediaState

    /** Here and checked: read it with [Chat.mediaContent]. */
    data object Ready : MediaState

    /** It could not be fetched. */
    data class Failed(val reason: MediaFailure) : MediaState
}

/** What the screens read; one value, replaced whole on every change. */
data class ChatState(
    val contacts: List<Contact> = emptyList(),
    val connection: ConnState = ConnState.OFFLINE,
    /** The core holds its keys: history can be read and messages sent. */
    val unlocked: Boolean = false,
    /** The user declined the unlock; screens offer to ask again. */
    val unlockDeclined: Boolean = false,
    /** The user said yes but the core could not open its keys (an invalidated key, a refused Keystore): why. */
    val unlockFailed: String? = null,
    /** Messages of the conversations opened so far, oldest first, by peer. */
    val conversations: Map<String, List<Message>> = emptyMap(),
    val myId: String? = null,
    /** Friends who asked to reset the secure session, waiting for an answer. */
    val resetRequests: Set<String> = emptySet(),
    /**
     * Friends whose keys for this week are not live on this device's clock:
     * the clock is likely wrong. Cleared once a message to or from them gets through.
     */
    val clockSkew: Set<String> = emptySet(),
    /** Files fetched or failing in this run, by message id; a file kept from before shows as absent. */
    val media: Map<String, MediaState> = emptyMap(),
    /** How far the upload of an outgoing message's file is, from 0 to 1, by message id; none once it is through or has failed. */
    val uploading: Map<String, Float> = emptyMap(),
    val groups: List<GroupChat> = emptyList(),
    /** Invitations to groups the user has not answered. */
    val groupInvites: List<GroupInviteView> = emptyList(),
    /** The groups that are open, by group id; a message is whoever's `peer` says. */
    val groupConversations: Map<String, List<Message>> = emptyMap(),
    /** Something to tell the admin on a group's screen, by group: invitations that did not go when it was made. */
    val groupNotices: Map<String, String> = emptyMap(),
) {
    val unread: UInt get() = contacts.filter { it.kind == Contact.Kind.FRIEND }.fold(0u) { sum, c -> sum + c.unread }

    /** Counted apart from [unread]: a badge counts only what a screen can show and clear. */
    val groupsUnread: UInt get() = groups.fold(0u) { sum, g -> sum + g.unread }
}

/** What the admin is told when the core refuses a change to their group (it froze, they left). */
private const val GROUP_REFUSED = "That can't be done in this group any more."

/** How long an invitation waits before going once more, after the server said the group had just changed. */
private const val STALE_RETRY_MS = 700L

/** How many answers with nobody waiting for them yet are kept; the oldest goes first. */
private const val EARLY_KEPT = 32

/**
 * The open profile's conversations as the screens read them, and every action
 * they take (the Apple ChatStore). Effects come in through [apply] and become
 * [state]; taps become engine commands, run by the shell, and an action that
 * the server answers waits for that answer. Nothing here touches key material.
 */
class ChatStore(
    private val reads: CoreReads,
    private val commands: Commands,
    /** Asks the user to unlock (biometrics or the device credential); true to go ahead. */
    private val askToUnlock: suspend (UnlockReason) -> Boolean,
    private val notices: Notices,
    private val answerTimeoutMs: Long = 30_000,
    /** The build carries the moderation key, so a file can be reported with the file. */
    override val canReportFiles: Boolean = false,
    /** Told of a failure there is nobody to tell on the screen: what was tried, and what it threw (the log). */
    private val note: (String, Throwable) -> Unit = { _, _ -> },
) : Chat, AutoCloseable {
    /** One engine command, by name (the log, tests) and body. */
    class Command(val name: String, val body: (Engine, Long) -> List<Effect>)

    /** Runs commands on the shell's thread; a [CoreException] comes back as thrown. */
    fun interface Commands {
        suspend fun run(command: Command): List<Effect>
    }

    /** The notifications the store raises itself (in front; FCM covers the background). */
    interface Notices {
        fun message(from: String)

        fun firstContact()

        fun invite(from: String)

        /** Something was written in [group] (its name, empty if it has none here); never who wrote it. */
        fun groupMessage(group: String) {}

        /** [from] invited the user to a group. */
        fun groupInvite(from: String) {}
    }

    private val _state = MutableStateFlow(ChatState(myId = runCatching { reads.myId() }.getOrNull()))
    override val state: StateFlow<ChatState> = _state.asStateFlow()

    /** The profile's username, for the greeting a new friend gets. */
    @Volatile var username: String? = null

    var onAccountDeleted: (() -> Unit)? = null
    var onLegacyIdentity: (() -> Unit)? = null
    var onEffect: ((Effect) -> Unit)? = null

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    private val lock = Any()

    private val lastMessages = HashMap<String, Message>()
    private val lastGroupMessages = HashMap<String, Message>()

    /** An action under way: the number the core gave its command, and which action. */
    private data class Ask(val ask: ULong, val action: Action)

    private val waiting = HashMap<Ask, CompletableDeferred<Unit>>()

    /** Answers that came before anyone waited for them, oldest first; null is an accepted one. */
    private val early = LinkedHashMap<Ask, AppError?>()
    private val toGreet = HashSet<String>()

    /** Requests already announced; null until the server's first list. */
    private var knownInvites: Set<String>? = null

    /** The same for invitations to groups, by group. */
    private var knownGroupInvites: Set<String>? = null

    // Unlocking

    /** One unlock at a time: the launch and the return to the front both ask, and the user sees one prompt. */
    private val unlocking = Mutex()

    /** Asks the user, then opens the core's keys; false if declined or it failed. */
    override suspend fun unlock(reason: UnlockReason): Boolean = unlocking.withLock { unlockNow(reason) }

    private suspend fun unlockNow(reason: UnlockReason): Boolean {
        if (_state.value.unlocked) return true
        if (!askToUnlock(reason)) {
            _state.update { it.copy(unlockDeclined = true) }
            return false
        }
        try {
            commands.run(Command("unlock") { e, now -> e.unlock(now) })
        } catch (e: CoreException.LegacyIdentity) {
            onLegacyIdentity?.invoke()
            return false
        } catch (e: CoreException) {
            _state.update { it.copy(unlockDeclined = false, unlockFailed = AppError.of(e).message) }
            return false
        }
        _state.update { it.copy(unlocked = true, unlockDeclined = false, unlockFailed = null, myId = reads.myId()) }
        synchronized(lock) {
            reloadContacts()
            _state.value.conversations.keys.forEach(::loadConversation)
            _state.value.groupConversations.keys.forEach(::loadGroupConversation)
            reloadGroups()
        }
        return true
    }

    /** Makes the identity of a new profile; needs no prompt (sealed to the device key's public half). */
    suspend fun createIdentity() {
        run(Command("createIdentity") { e, now -> e.createIdentity(now) })
        _state.update { it.copy(unlocked = true, myId = reads.myId()) }
    }

    /**
     * Back in front (the Apple app's enterForeground): online again, and the
     * unlock that opens what arrived while away. The core keeps those frames
     * sealed until an unlock and never asks for one itself.
     */
    suspend fun enterForeground() {
        noting("setPresence") { commands.run(Command("setPresence") { e, now -> e.setPresence(true, now) }) }
        unlock(UnlockReason.READ)
    }

    /** Leaving the front: offline, so the server's push wakes this device, and the keys are dropped. */
    suspend fun enterBackground() {
        noting("setPresence") { commands.run(Command("setPresence") { e, now -> e.setPresence(false, now) }) }
        lock()
    }

    /** Drops the keys and every text on screen. */
    suspend fun lock() {
        noting("lock") { commands.run(Command("lock") { e, _ -> e.lock() }) }
        synchronized(lock) {
            lastMessages.clear()
            lastGroupMessages.clear()
            _state.update { s ->
                s.copy(
                    unlocked = false,
                    conversations = s.conversations.mapValues { emptyList() },
                    groupConversations = s.groupConversations.mapValues { emptyList() },
                    media = emptyMap(),
                    uploading = emptyMap(),
                    contacts = s.contacts.map { it.copy(lastMessage = null) },
                    groups = s.groups.map { it.copy(lastMessage = null) },
                )
            }
        }
    }

    // Reads

    /** Loads (or reloads) a conversation; it follows new messages from then on. */
    override fun open(peer: String) = synchronized(lock) { loadConversation(peer) }

    override fun safetyNumber(peer: String): String? = reads.fingerprint(peer)

    // Actions

    override suspend fun send(
        text: String,
        peer: String,
    ) {
        if (!_state.value.unlocked && !unlock(UnlockReason.SEND)) throw AppError.locked
        run(Command("sendText") { e, now -> e.sendText(peer, text, now) })
    }

    override suspend fun retry(msgId: String) {
        noting("retry") { commands.run(Command("retry") { e, now -> e.retry(msgId, now) }) }
    }

    override suspend fun invite(username: String) = perform(Action.INVITE, Command("invite") { e, _ -> e.invite(username) })

    override suspend fun accept(peer: String) {
        synchronized(lock) { toGreet += peer }
        perform(Action.ACCEPT, Command("accept") { e, _ -> e.accept(peer) })
    }

    /** Withdraws a request sent, or declines one received. */
    override suspend fun cancel(contact: Contact) = perform(Action.CANCEL, Command("cancel") { e, _ -> e.cancel(contact.id) })

    override suspend fun remove(contact: Contact) {
        if (contact.vanished) {
            run(Command("forget") { e, _ -> e.forget(contact.id) })
        } else {
            perform(Action.REMOVE, Command("remove") { e, _ -> e.remove(contact.id) })
        }
        synchronized(lock) {
            lastMessages.remove(contact.id)
            _state.update { it.copy(conversations = it.conversations - contact.id) }
        }
    }

    override suspend fun block(peer: String) = perform(Action.BLOCK, Command("block") { e, _ -> e.block(peer) })

    override suspend fun unblock(peer: String) = perform(Action.UNBLOCK, Command("unblock") { e, _ -> e.unblock(peer) })

    override suspend fun report(
        peer: String,
        category: String,
        note: String?,
        msgId: String?,
        block: Boolean,
    ) {
        val input = ReportInput(peer = peer, reason = category, msgId = msgId, note = note, block = block)
        val ask = performNumbered(Action.REPORT, Command("report") { e, _ -> e.report(input) })
        // The block follows the report, under the report's number; its answer refreshes the list.
        if (block) answer(Action.BLOCK, ask)
    }

    suspend fun setUsername(name: String) {
        perform(Action.SET_USERNAME, Command("setUsername") { e, _ -> e.setUsername(name) })
        username = name
    }

    suspend fun deleteAccount() = perform(Action.DELETE_ACCOUNT, Command("deleteAccount") { e, _ -> e.deleteAccount() })

    suspend fun registerPush(token: PushToken) = noting("registerPush") { commands.run(Command("registerPush") { e, _ -> e.registerPush(token) }) }

    override suspend fun markRead(peer: String) {
        val unread = _state.value.contacts.any { it.id == peer && it.unread > 0u }
        if (!_state.value.unlocked || !unread) return
        noting("markRead") { commands.run(Command("markRead") { e, _ -> e.markRead(peer) }) }
    }

    override suspend fun setVerified(
        peer: String,
        verified: Boolean,
    ) = run(Command("setVerified") { e, _ -> e.setVerified(peer, verified) })

    suspend fun rotateKeys(peer: String) {
        if (!_state.value.unlocked && !unlock(UnlockReason.SEND)) throw AppError.locked
        run(Command("rotateKeys") { e, _ -> e.rotateKeys(peer) })
    }

    override suspend fun resetSession(peer: String) {
        if (!_state.value.unlocked && !unlock(UnlockReason.SEND)) throw AppError.locked
        run(Command("resetSession") { e, now -> e.resetSession(peer, now) })
        _state.update { it.copy(resetRequests = it.resetRequests - peer) }
    }

    override suspend fun acceptReset(peer: String) {
        if (!_state.value.unlocked && !unlock(UnlockReason.SEND)) throw AppError.locked
        _state.update { it.copy(resetRequests = it.resetRequests - peer) }
        run(Command("acceptReset") { e, now -> e.acceptReset(peer, now) })
    }

    override suspend fun declineReset(peer: String) {
        _state.update { it.copy(resetRequests = it.resetRequests - peer) }
        run(Command("declineReset") { e, _ -> e.declineReset(peer) })
    }

    // Media

    override suspend fun setMediaAllowed(
        peer: String,
        kind: MediaKind,
        allowed: Boolean,
    ) = run(Command("setMediaAllowed") { e, now -> e.setMediaAllowed(peer, kind, allowed, now) })

    override suspend fun fetchMedia(
        peer: String,
        msgId: String,
    ) {
        if (!_state.value.unlocked && !unlock(UnlockReason.READ)) throw AppError.locked
        _state.update { it.copy(media = it.media + (msgId to MediaState.Fetching)) }
        try {
            run(Command("fetchMedia") { e, _ -> e.fetchMedia(peer, msgId) })
        } catch (e: AppError) {
            _state.update { it.copy(media = it.media - msgId) }
            throw e
        }
    }

    override suspend fun sendFile(
        peer: String,
        file: OutgoingFile,
    ) {
        try {
            if (!_state.value.unlocked && !unlock(UnlockReason.SEND)) throw AppError.locked
            run(Command("sendFile") { e, now -> e.sendFile(peer, file, now) })
        } finally {
            discard(file)
        }
    }

    /**
     * A video comes as its export on the disk, which the core reads a piece
     * at a time: the export goes once the core has had it, sent or not.
     */
    private fun discard(file: OutgoingFile) {
        file.path?.let { java.io.File(it).delete() }
    }

    override fun mediaContent(
        peer: String,
        msgId: String,
    ): ByteArray? = if (_state.value.unlocked) reads.mediaContent(peer, msgId) else null

    // Groups

    /** Loads (or reloads) a group's conversation; it follows new messages from then on. */
    override fun openGroup(group: String) = synchronized(lock) { loadGroupConversation(group) }

    override suspend fun sendToGroup(
        text: String,
        group: String,
    ) {
        unlockToWrite()
        run(Command("sendGroupText") { e, now -> e.sendGroupText(group, text, now) })
    }

    /**
     * Makes a group and invites [inviting] to it; says which group it made.
     * The name is sealed for the members, so it needs the keys.
     */
    override suspend fun createGroup(
        name: String,
        inviting: List<String>,
    ): String {
        unlockToWrite()
        val before = reads.groups().map { it.id }.toSet()
        perform(Action.GROUP_CREATE, Command("createGroup") { e, _ -> e.createGroup(name) })
        val made = reads.groups().firstOrNull { it.id !in before }?.id ?: throw AppError(AppError.Kind.OTHER, "The group was not made. Try again.")
        synchronized(lock) { reloadGroups() }
        // The group exists from here on: an invitation that does not go is said on the group,
        // and the group is returned all the same, so nobody makes it a second time.
        val refused =
            inviting.mapNotNull { peer ->
                try {
                    inviteToGroup(made, peer)
                    null
                } catch (e: AppError) {
                    e
                }
            }
        synchronized(lock) { reloadGroups() }
        refused.firstOrNull()?.let { first ->
            val notice = Presentation.notInvited(refused.size, inviting.size, first.message)
            _state.update { it.copy(groupNotices = it.groupNotices + (made to notice)) }
        }
        return made
    }

    /** The admin read what was said on [group]'s screen. */
    override fun dismissGroupNotice(group: String) = _state.update { it.copy(groupNotices = it.groupNotices - group) }

    override suspend fun renameGroup(
        group: String,
        name: String,
    ) {
        unlockToWrite()
        asAdmin(group) { run(Command("renameGroup") { e, now -> e.renameGroup(group, name, now) }) }
    }

    override suspend fun inviteToGroup(
        group: String,
        peer: String,
    ) = asAdmin(group) {
        val invite = Command("inviteToGroup") { e, _ -> e.inviteToGroup(group, peer) }
        try {
            perform(Action.GROUP_INVITE, invite)
        } catch (e: AppError) {
            if (e.code != "STALE_VERSION") throw e
            // The server orders a group's changes, and the one before this
            // (another invitation, a moment ago) had not come back yet. Once more.
            delay(STALE_RETRY_MS)
            perform(Action.GROUP_INVITE, invite)
        }
    }

    override suspend fun cancelGroupInvite(
        group: String,
        peer: String,
    ) = asAdmin(group) { perform(Action.GROUP_CANCEL, Command("cancelGroupInvite") { e, _ -> e.cancelGroupInvite(group, peer) }) }

    override suspend fun acceptGroup(group: String) = perform(Action.GROUP_ACCEPT, Command("acceptGroup") { e, _ -> e.acceptGroup(group) })

    override suspend fun declineGroup(group: String) = perform(Action.GROUP_DECLINE, Command("declineGroup") { e, _ -> e.declineGroup(group) })

    /** Removing, handing over and leaving each seal something for the members. */
    override suspend fun removeFromGroup(
        group: String,
        member: String,
    ) {
        unlockToWrite()
        asAdmin(group) { perform(Action.GROUP_REMOVE, Command("removeFromGroup") { e, _ -> e.removeFromGroup(group, member) }) }
    }

    override suspend fun handOverGroup(
        group: String,
        to: String,
    ) {
        unlockToWrite()
        asAdmin(group) { perform(Action.GROUP_HAND_OVER, Command("handOverGroup") { e, _ -> e.handOverGroup(group, to) }) }
    }

    /**
     * Runs an admin's action. The core refuses one from anyone else before the
     * server is asked, in words about stored state: when it does and this user
     * is not the admin, the refusal is said in the server's words, so both
     * read the same; the admin's own is said plainly.
     */
    private suspend fun asAdmin(
        group: String,
        action: suspend () -> Unit,
    ) {
        try {
            action()
        } catch (e: AppError) {
            if (e.cause !is CoreException.State) throw e
            val admin = _state.value.groups.firstOrNull { it.id == group }?.iAmAdmin ?: true
            throw if (admin) AppError(AppError.Kind.VALIDATION, GROUP_REFUSED) else AppError.of(Action.GROUP_INVITE, 403u, "NOT_ADMIN")
        }
    }

    override suspend fun leaveGroup(group: String) {
        unlockToWrite()
        perform(Action.GROUP_LEAVE, Command("leaveGroup") { e, now -> e.leaveGroup(group, now) })
    }

    /** Deletes what this device keeps of a group the user is no longer in. */
    override suspend fun forgetGroup(group: String) {
        run(Command("forgetGroup") { e, _ -> e.forgetGroup(group) })
        synchronized(lock) {
            lastGroupMessages.remove(group)
            _state.update { it.copy(groupConversations = it.groupConversations - group) }
            reloadGroups()
        }
    }

    override suspend fun markGroupRead(group: String) {
        val unread = _state.value.groups.any { it.id == group && it.unread > 0u }
        if (!_state.value.unlocked || !unread) return
        noting("markGroupRead") { commands.run(Command("markGroupRead") { e, _ -> e.markGroupRead(group) }) }
    }

    override suspend fun fetchGroupMedia(
        group: String,
        msgId: String,
    ) {
        if (!_state.value.unlocked && !unlock(UnlockReason.READ)) throw AppError.locked
        _state.update { it.copy(media = it.media + (msgId to MediaState.Fetching)) }
        try {
            run(Command("fetchGroupMedia") { e, _ -> e.fetchGroupMedia(group, msgId) })
        } catch (e: AppError) {
            _state.update { it.copy(media = it.media - msgId) }
            throw e
        }
    }

    override suspend fun sendFileToGroup(
        group: String,
        file: OutgoingFile,
    ) {
        try {
            unlockToWrite()
            run(Command("sendGroupFile") { e, now -> e.sendGroupFile(group, file, now) })
        } finally {
            discard(file)
        }
    }

    override fun groupMediaContent(
        group: String,
        msgId: String,
    ): ByteArray? = if (_state.value.unlocked) reads.groupMediaContent(group, msgId) else null

    /** Reports [member] for what they wrote in [group]; they need not be a friend. */
    override suspend fun reportInGroup(
        group: String,
        member: String,
        category: String,
        note: String?,
        msgId: String?,
        block: Boolean,
    ) {
        val input = ReportInput(peer = member, reason = category, msgId = msgId, note = note, block = block, group = group)
        val ask = performNumbered(Action.REPORT, Command("report") { e, _ -> e.report(input) })
        // The block follows the report, as for a friend.
        if (block) answer(Action.BLOCK, ask)
    }

    private suspend fun unlockToWrite() {
        if (!_state.value.unlocked && !unlock(UnlockReason.SEND)) throw AppError.locked
    }

    // Effects

    /** Turns one effect into state; called on the shell's thread for every effect. */
    fun apply(effect: Effect) {
        synchronized(lock) { applyLocked(effect) }
        onEffect?.invoke(effect)
    }

    /** The shell's word on an upload: the bytes of [msgId]'s file that have left, and of how many. */
    fun uploadProgress(msgId: String, sent: Long, total: Long) {
        if (total <= 0) return
        val fraction = (sent.toDouble() / total).coerceIn(0.0, 1.0).toFloat()
        // Only for an upload under way: a late word must not bring the bar back.
        _state.update { if (msgId in it.uploading) it.copy(uploading = it.uploading + (msgId to fraction)) else it }
    }

    private fun applyLocked(effect: Effect) {
        when (effect) {
            is Effect.MessageAdded -> {
                val m = effect.message
                // A group's message belongs to the group, never to the friend who wrote it.
                m.group?.let { return groupMessageAdded(it, m) }
                _state.update { s ->
                    val open = s.conversations[m.peer] ?: return@update s
                    // Seen again (a status, an edit of the same id): updated where it is.
                    val next = if (open.any { it.msgId == m.msgId }) open.map { if (it.msgId == m.msgId) m else it } else open + m
                    s.copy(conversations = s.conversations + (m.peer to next))
                }
                lastMessages[m.peer] = m
                if (!m.outgoing || m.delivery?.gotThrough() == true) clearClockSkew(m.peer)
                reloadContacts()
            }
            is Effect.MessageStatus -> {
                _state.update { s ->
                    s.copy(
                        // Sent, or failed: the upload is over either way.
                        uploading = if (effect.status == Delivery.SENDING) s.uploading else s.uploading - effect.msgId,
                        conversations =
                            s.conversations.mapValues { (_, list) ->
                                list.map { if (it.msgId == effect.msgId) it.copy(delivery = effect.status) else it }
                            },
                    )
                }
                for ((peer, m) in lastMessages.entries.toList()) {
                    if (m.msgId == effect.msgId) lastMessages[peer] = m.copy(delivery = effect.status)
                }
                updateGroupMessage(effect.msgId) { it.copy(delivery = effect.status) }
                if (effect.status.gotThrough()) {
                    val peer =
                        lastMessages.entries.firstOrNull { it.value.msgId == effect.msgId }?.key
                            ?: _state.value.conversations.entries.firstOrNull { (_, list) -> list.any { it.msgId == effect.msgId } }?.key
                    peer?.let(::clearClockSkew)
                }
            }
            is Effect.ClockSkew -> _state.update { it.copy(clockSkew = it.clockSkew + effect.peer) }
            is Effect.FriendsChanged -> {
                reloadContacts()
                greetNewFriends()
                // A member's name, and whether they are a friend, come from the friends.
                if (_state.value.groups.isNotEmpty()) reloadGroups()
            }
            is Effect.GroupsChanged -> reloadGroups()
            is Effect.GroupInvitesChanged -> reloadGroupInvites()
            is Effect.MessageReceipts ->
                updateGroupMessage(effect.msgId) { it.copy(delivered = effect.delivered, recipients = effect.recipients) }
            is Effect.NotifyGroup -> notices.groupMessage(_state.value.groups.firstOrNull { it.id == effect.group }?.name.orEmpty())
            is Effect.InvitesChanged -> {
                reloadContacts()
                if (knownInvites == null) knownInvites = received()
            }
            is Effect.PresenceChanged ->
                _state.update { s ->
                    s.copy(contacts = s.contacts.map { if (it.id == effect.peer) it.copy(online = effect.online) else it })
                }
            is Effect.Connection -> {
                _state.update { it.copy(connection = effect.state) }
                // Signed in and synced: from here on a new request is announced.
                if (effect.state == ConnState.CONNECTED && knownInvites == null) knownInvites = received()
                if (effect.state == ConnState.CONNECTED && knownGroupInvites == null) {
                    knownGroupInvites = _state.value.groupInvites.map { it.group }.toSet()
                }
            }
            is Effect.Notify -> {
                // No peer: a first contact that arrived while locked, whose sender is not proven yet.
                val peer = effect.peer
                if (peer == null) {
                    notices.firstContact()
                } else {
                    notices.message(_state.value.contacts.firstOrNull { it.id == peer }?.username ?: peer.take(8))
                }
            }
            is Effect.ResetRequested -> {
                _state.update { it.copy(resetRequests = it.resetRequests + effect.peer) }
                // The held init carries a message: bring them to the conversation.
                notices.message(_state.value.contacts.firstOrNull { it.id == effect.peer }?.username ?: effect.peer.take(8))
            }
            is Effect.ActionDone -> settle(Ask(effect.ask, effect.action), null)
            is Effect.ActionFailed -> settle(Ask(effect.ask, effect.action), AppError.of(effect.action, effect.status, effect.code))
            is Effect.AccountDeleted -> onAccountDeleted?.invoke()
            // A message's file starts its way up; a file that is no message's shows nowhere.
            is Effect.Upload -> effect.msgId?.let { id -> _state.update { it.copy(uploading = it.uploading + (id to 0f)) } }
            is Effect.MediaReady -> _state.update { it.copy(media = it.media + (effect.msgId to MediaState.Ready)) }
            is Effect.MediaFailed -> _state.update { it.copy(media = it.media + (effect.msgId to MediaState.Failed(effect.reason))) }
            else -> Unit
        }
    }

    private fun clearClockSkew(peer: String) {
        _state.update { if (peer in it.clockSkew) it.copy(clockSkew = it.clockSkew - peer) else it }
    }

    private fun Delivery.gotThrough(): Boolean = this == Delivery.QUEUED || this == Delivery.SENT || this == Delivery.DELIVERED

    private fun received(): Set<String> = _state.value.contacts.filter { it.kind == Contact.Kind.INVITE_RECEIVED }.map { it.id }.toSet()

    private fun reloadContacts() {
        val unlocked = _state.value.unlocked
        val friends =
            reads.friends().map { f ->
                if (lastMessages[f.id] == null && unlocked) {
                    noting("history") { reads.history(f.id, 1u).lastOrNull() }?.let { lastMessages[f.id] = it }
                }
                Contact.of(f, lastMessages[f.id])
            }
        val known = friends.map { it.id }.toSet()
        val received = reads.invites().map(Contact::of).filterNot { it.id in known }
        val sent = reads.sentInvites().map(Contact::of)
        // A request that arrives while the app runs is announced; those there at launch are not.
        knownInvites?.let { before ->
            received.filterNot { it.id in before }.forEach { notices.invite(it.username) }
            knownInvites = received.map { it.id }.toSet()
        }
        _state.update { it.copy(contacts = friends + received + sent) }
    }

    private fun groupMessageAdded(
        group: String,
        m: Message,
    ) {
        var shown: List<Message>? = null
        _state.update { s ->
            val open = s.groupConversations[group] ?: return@update s
            // Seen again (a status, the same id): updated where it is.
            val next = if (open.any { it.msgId == m.msgId }) open.map { if (it.msgId == m.msgId) m else it } else open + m
            shown = next
            s.copy(groupConversations = s.groupConversations + (group to next))
        }
        val before = lastGroupMessages[group]
        val last = shown?.lastOrNull() ?: if (before == null || before.msgId == m.msgId || m.at >= before.at) m else before
        lastGroupMessages[group] = last
        reloadGroups()
    }

    /** Changes one message of a group wherever it is shown: its conversation, its group's preview. */
    private fun updateGroupMessage(
        msgId: String,
        change: (Message) -> Message,
    ) {
        for ((group, m) in lastGroupMessages.entries.toList()) {
            if (m.msgId == msgId) lastGroupMessages[group] = change(m)
        }
        _state.update { s ->
            s.copy(
                groupConversations = s.groupConversations.mapValues { (_, list) -> list.map { if (it.msgId == msgId) change(it) else it } },
                groups = s.groups.map { g -> if (g.lastMessage?.msgId == msgId) g.copy(lastMessage = g.lastMessage.let(change)) else g },
            )
        }
    }

    private fun reloadGroups() {
        val unlocked = _state.value.unlocked
        val groups =
            reads.groups().map { g ->
                if (lastGroupMessages[g.id] == null && unlocked) {
                    noting("groupHistory") { reads.groupHistory(g.id, 1u).lastOrNull() }?.let { lastGroupMessages[g.id] = it }
                }
                GroupChat.of(g, lastGroupMessages[g.id])
            }
        _state.update { it.copy(groups = groups) }
    }

    private fun reloadGroupInvites() {
        val invites = reads.groupInvites()
        // One that arrives while the app runs is announced; those there at launch are not.
        knownGroupInvites?.let { before ->
            invites.filterNot { it.group in before }.forEach { notices.groupInvite(it.fromUsername ?: it.from.take(8)) }
        }
        knownGroupInvites = invites.map { it.group }.toSet()
        _state.update { it.copy(groupInvites = invites) }
    }

    private fun loadGroupConversation(group: String) {
        if (group.isEmpty()) return
        val page = noting("groupHistory") { reads.groupHistory(group, 500u) }
        _state.update { s ->
            if (page == null) {
                if (s.groupConversations.containsKey(group)) s else s.copy(groupConversations = s.groupConversations + (group to emptyList()))
            } else {
                s.copy(groupConversations = s.groupConversations + (group to page))
            }
        }
        page?.lastOrNull()?.let { lastGroupMessages[group] = it }
    }

    private fun loadConversation(peer: String) {
        if (peer.isEmpty()) return
        val page = noting("history") { reads.history(peer, 500u) }
        _state.update { s ->
            if (page == null) {
                if (s.conversations.containsKey(peer)) s else s.copy(conversations = s.conversations + (peer to emptyList()))
            } else {
                s.copy(conversations = s.conversations + (peer to page))
            }
        }
        page?.lastOrNull()?.let { lastMessages[peer] = it }
    }

    /** A friend accepted here is greeted once their key is pinned, if the conversation is empty. */
    private fun greetNewFriends() {
        for (peer in toGreet.toList()) {
            val c = _state.value.contacts.firstOrNull { it.id == peer && it.kind == Contact.Kind.FRIEND } ?: continue
            if (!c.hasKey || c.readOnly) continue
            toGreet -= peer
            if (c.lastMessage != null || !_state.value.unlocked) continue
            val me = username ?: "someone"
            scope.launch { noting("greeting") { send("hello @${c.username}, i'm @$me.", peer) } }
        }
    }

    // Waiting for the server

    private suspend fun run(command: Command) {
        try {
            commands.run(command)
        } catch (e: CoreException) {
            throw AppError.of(e)
        }
    }

    /**
     * Runs [body] when a failure has nobody to be told: [note] gets it, and null comes back.
     * Locked keys are no failure: what was asked waits for the unlock.
     */
    private inline fun <T> noting(
        what: String,
        body: () -> T,
    ): T? =
        try {
            body()
        } catch (e: CancellationException) {
            throw e
        } catch (e: CoreException.Locked) {
            null
        } catch (e: Exception) {
            if ((e as? AppError)?.kind != AppError.Kind.LOCKED) note(what, e)
            null
        }

    /** Runs [command] and waits for the server's answer to [action]. */
    private suspend fun perform(
        action: Action,
        command: Command,
    ) {
        performNumbered(action, command)
    }

    /**
     * [perform], and the number the core gave the command ([Effect.ActionStarted]). The answer
     * carries it, so two actions of one kind under way at once each get their own; what the
     * command leads to (a report that also blocks) is answered under the same number.
     */
    private suspend fun performNumbered(
        action: Action,
        command: Command,
    ): ULong {
        val effects =
            try {
                commands.run(command)
            } catch (e: CoreException) {
                throw AppError.of(e)
            }
        val ask =
            effects.firstNotNullOfOrNull { e -> (e as? Effect.ActionStarted)?.takeIf { it.action == action }?.ask }
                ?: throw AppError.noAnswer
        answer(action, ask)
        return ask
    }

    /** Waits for the answer to [action] under the number [ask]; it may be in already. */
    private suspend fun answer(
        action: Action,
        ask: ULong,
    ) {
        val key = Ask(ask, action)
        val waiter =
            synchronized(lock) {
                if (key in early) {
                    early.remove(key)?.let { throw it }
                    return
                }
                CompletableDeferred<Unit>().also { waiting[key] = it }
            }
        // An answer that never comes (the link is down and stays down) must not leave a screen waiting.
        if (withTimeoutOrNull(answerTimeoutMs) { waiter.await() } == null) {
            synchronized(lock) { waiting.remove(key) }
            throw AppError.noAnswer
        }
    }

    /** An answer came: it goes to whoever waits for it, or is kept for whoever will. */
    private fun settle(
        key: Ask,
        error: AppError?,
    ) {
        val waiter = waiting.remove(key)
        if (waiter != null) {
            if (error == null) waiter.complete(Unit) else waiter.completeExceptionally(error)
            return
        }
        // What the core did on its own is nobody's to wait for.
        if (key.ask == 0uL) return
        early[key] = error
        if (early.size > EARLY_KEPT) early.remove(early.keys.first())
    }

    override fun close() = scope.cancel()
}

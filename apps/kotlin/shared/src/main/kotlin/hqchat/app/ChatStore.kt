package hqchat.app

import hqchat.core.Action
import hqchat.core.ConnState
import hqchat.core.CoreException
import hqchat.core.Delivery
import hqchat.core.Effect
import hqchat.core.Engine
import hqchat.core.FriendView
import hqchat.core.InviteView
import hqchat.core.MediaFailure
import hqchat.core.MediaKind
import hqchat.core.MediaRange
import hqchat.core.Message
import hqchat.core.OutgoingFile
import hqchat.core.PushToken
import hqchat.core.ReportInput
import hqchat.core.SentInviteView
import hqchat.core.UnlockReason
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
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

    internal companion object {
        fun of(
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

        fun of(i: InviteView) = Contact(i.id, i.username, Kind.INVITE_RECEIVED)

        fun of(s: SentInviteView) = Contact(s.to, s.to, Kind.INVITE_SENT)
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

    /** A video's parts covering [ranges], checked; null if they are not here. */
    fun mediaParts(
        peer: String,
        msgId: String,
        ranges: List<MediaRange>,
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

    override fun mediaParts(
        peer: String,
        msgId: String,
        ranges: List<MediaRange>,
    ): ByteArray? =
        try {
            engine.mediaParts(peer, msgId, ranges)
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
) {
    val unread: UInt get() = contacts.filter { it.kind == Contact.Kind.FRIEND }.fold(0u) { sum, c -> sum + c.unread }
}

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

    /** Streams waiting for their parts, by ticket: the message, and who waits. */
    private val streams = java.util.concurrent.ConcurrentHashMap<ULong, Pair<String, CompletableDeferred<Boolean>>>()
    private val nextTicket = java.util.concurrent.atomic.AtomicLong(1)
    private val lastMessages = HashMap<String, Message>()
    private val waiters = HashMap<Action, ArrayDeque<CompletableDeferred<Unit>>>()
    private val toGreet = HashSet<String>()

    /** Requests already announced; null until the server's first list. */
    private var knownInvites: Set<String>? = null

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
        runCatching { commands.run(Command("setPresence") { e, now -> e.setPresence(true, now) }) }
        unlock(UnlockReason.READ)
    }

    /** Leaving the front: offline, so the server's push wakes this device, and the keys are dropped. */
    suspend fun enterBackground() {
        runCatching { commands.run(Command("setPresence") { e, now -> e.setPresence(false, now) }) }
        lock()
    }

    /** Drops the keys and every text on screen. */
    suspend fun lock() {
        runCatching { commands.run(Command("lock") { e, _ -> e.lock() }) }
        // The engine dropped its streams with its keys: nothing more will come.
        streams.values.forEach { it.second.complete(false) }
        synchronized(lock) {
            lastMessages.clear()
            _state.update { s ->
                s.copy(
                    unlocked = false,
                    conversations = s.conversations.mapValues { emptyList() },
                    media = emptyMap(),
                    contacts = s.contacts.map { it.copy(lastMessage = null) },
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
        runCatching { commands.run(Command("retry") { e, now -> e.retry(msgId, now) }) }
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
        if (!block) return perform(Action.REPORT, Command("report") { e, _ -> e.report(input) })
        // The block follows the report; its answer refreshes the list.
        val blocked = waiter(Action.BLOCK)
        perform(Action.REPORT, Command("report") { e, _ -> e.report(input) })
        await(Action.BLOCK, blocked)
    }

    suspend fun setUsername(name: String) {
        perform(Action.SET_USERNAME, Command("setUsername") { e, _ -> e.setUsername(name) })
        username = name
    }

    suspend fun deleteAccount() = perform(Action.DELETE_ACCOUNT, Command("deleteAccount") { e, _ -> e.deleteAccount() })

    suspend fun registerPush(token: PushToken) = runCatching { commands.run(Command("registerPush") { e, _ -> e.registerPush(token) }) }

    override suspend fun markRead(peer: String) {
        val unread = _state.value.contacts.any { it.id == peer && it.unread > 0u }
        if (!_state.value.unlocked || !unread) return
        runCatching { commands.run(Command("markRead") { e, _ -> e.markRead(peer) }) }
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
        if (!_state.value.unlocked && !unlock(UnlockReason.SEND)) throw AppError.locked
        run(Command("sendFile") { e, now -> e.sendFile(peer, file, now) })
    }

    override fun mediaContent(
        peer: String,
        msgId: String,
    ): ByteArray? = if (_state.value.unlocked) reads.mediaContent(peer, msgId) else null

    override suspend fun streamMedia(
        peer: String,
        msgId: String,
        ranges: List<MediaRange>,
    ): Boolean {
        if (!_state.value.unlocked && !unlock(UnlockReason.READ)) throw AppError.locked
        val ticket = nextTicket.getAndIncrement().toULong()
        val done = CompletableDeferred<Boolean>()
        streams[ticket] = msgId to done
        return try {
            run(Command("streamMedia") { e, _ -> e.streamMedia(peer, msgId, ticket, ranges) })
            done.await()
        } catch (_: AppError) {
            false
        } finally {
            streams.remove(ticket)
        }
    }

    override fun mediaParts(
        peer: String,
        msgId: String,
        ranges: List<MediaRange>,
    ): ByteArray? = if (_state.value.unlocked) reads.mediaParts(peer, msgId, ranges) else null

    // Effects

    /** Turns one effect into state; called on the shell's thread for every effect. */
    fun apply(effect: Effect) {
        synchronized(lock) { applyLocked(effect) }
        onEffect?.invoke(effect)
    }

    private fun applyLocked(effect: Effect) {
        when (effect) {
            is Effect.MessageAdded -> {
                val m = effect.message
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
                        conversations =
                            s.conversations.mapValues { (_, list) ->
                                list.map { if (it.msgId == effect.msgId) it.copy(delivery = effect.status) else it }
                            },
                    )
                }
                for ((peer, m) in lastMessages.entries.toList()) {
                    if (m.msgId == effect.msgId) lastMessages[peer] = m.copy(delivery = effect.status)
                }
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
            }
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
            is Effect.ActionDone -> resume(effect.action, null)
            is Effect.ActionFailed -> resume(effect.action, AppError.of(effect.action, effect.status, effect.code))
            is Effect.AccountDeleted -> onAccountDeleted?.invoke()
            is Effect.MediaReady -> _state.update { it.copy(media = it.media + (effect.msgId to MediaState.Ready)) }
            is Effect.MediaFailed -> {
                _state.update { it.copy(media = it.media + (effect.msgId to MediaState.Failed(effect.reason))) }
                streams.values.filter { it.first == effect.msgId }.forEach { it.second.complete(false) }
            }
            is Effect.MediaRangesReady -> streams[effect.ticket]?.second?.complete(true)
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
                    runCatching { reads.history(f.id, 1u).lastOrNull() }.getOrNull()?.let { lastMessages[f.id] = it }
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

    private fun loadConversation(peer: String) {
        if (peer.isEmpty()) return
        val page = runCatching { reads.history(peer, 500u) }.getOrNull()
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
            scope.launch { runCatching { send("hello @${c.username}, i'm @$me.", peer) } }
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

    private suspend fun perform(
        action: Action,
        command: Command,
    ) {
        val answer = waiter(action)
        try {
            commands.run(command)
        } catch (e: CoreException) {
            drop(action, answer)
            throw AppError.of(e)
        }
        await(action, answer)
    }

    private fun waiter(action: Action): CompletableDeferred<Unit> =
        CompletableDeferred<Unit>().also { synchronized(lock) { waiters.getOrPut(action) { ArrayDeque() }.addLast(it) } }

    private suspend fun await(
        action: Action,
        answer: CompletableDeferred<Unit>,
    ) {
        if (withTimeoutOrNull(answerTimeoutMs) { answer.await() } == null) {
            drop(action, answer)
            throw AppError.noAnswer
        }
    }

    private fun drop(
        action: Action,
        answer: CompletableDeferred<Unit>,
    ) = synchronized(lock) { waiters[action]?.remove(answer) }

    private fun resume(
        action: Action,
        error: AppError?,
    ) {
        val waiter = waiters[action]?.removeFirstOrNull() ?: return
        if (error == null) waiter.complete(Unit) else waiter.completeExceptionally(error)
    }

    override fun close() = scope.cancel()
}

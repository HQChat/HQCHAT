// The active profile's conversations as the screens read them, and the
// actions they take (the Apple ChatStore's behaviour): effects in, state out;
// taps in, engine commands out, each action waiting for the server's answer.
// The engine's reads and the shell are fakes, so every case is exact.

package hqchat.app

import hqchat.core.Action
import hqchat.core.ConnState
import hqchat.core.CoreException
import hqchat.core.Delivery
import hqchat.core.Effect
import hqchat.core.FriendView
import hqchat.core.InviteView
import hqchat.core.MediaFailure
import hqchat.core.MediaKind
import hqchat.core.Message
import hqchat.core.OutgoingFile
import hqchat.core.SentInviteView
import hqchat.core.UnlockReason
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class ChatStoreTest {
    private val alice = "a".repeat(64)
    private val bob = "b".repeat(64)
    private val carol = "c".repeat(64)

    private class Reads : CoreReads {
        var friends = listOf<FriendView>()
        var invites = listOf<InviteView>()
        var sent = listOf<SentInviteView>()
        var history = mutableMapOf<String, List<Message>>()
        var locked = true

        override fun friends() = friends

        override fun invites() = invites

        override fun sentInvites() = sent

        override fun history(peer: String, limit: UInt): List<Message> {
            if (locked) throw CoreException.Locked()
            return history[peer].orEmpty().takeLast(limit.toInt())
        }

        override fun myId(): String? = "m".repeat(64)

        override fun fingerprint(peer: String): String? = "12345 67890"

        var content: ByteArray? = null

        override fun mediaContent(peer: String, msgId: String): ByteArray? = content
    }

    private class Shell : ChatStore.Commands {
        val ran = mutableListOf<String>()
        var answer: (String) -> List<Effect> = { emptyList() }
        var fail: CoreException? = null

        override suspend fun run(command: ChatStore.Command): List<Effect> {
            synchronized(ran) { ran += command.name }
            fail?.let { throw it }
            return answer(command.name)
        }
    }

    private class Notices : ChatStore.Notices {
        val shown = mutableListOf<String>()

        override fun message(from: String) {
            shown += "message:$from"
        }

        override fun firstContact() {
            shown += "first-contact"
        }

        override fun invite(from: String) {
            shown += "invite:$from"
        }
    }

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    private val reads = Reads()
    private val shell = Shell()
    private val notices = Notices()
    private var prompt: (UnlockReason) -> Boolean = { true }

    private fun store(timeoutMs: Long = 2_000) =
        ChatStore(reads, shell, { prompt(it) }, notices, timeoutMs).also { s ->
            shell.answer = { name -> if (name == "unlock") listOf(Effect.FriendsChanged) else emptyList() }
            s.username = "me"
        }

    @AfterTest
    fun stop() = scope.cancel()

    private fun friend(id: String, name: String, unread: UInt = 0u, hasKey: Boolean = true) =
        FriendView(id = id, username = name, online = false, hasSession = hasKey, unread = unread, blockedAt = null, vanishedAt = null, hasKey = hasKey, verified = false)

    private fun message(peer: String, id: String, text: String, outgoing: Boolean = false, delivery: Delivery? = null) =
        Message(msgId = id, peer = peer, outgoing = outgoing, text = text, at = 1_000, delivery = delivery)

    @Test
    fun contactsAreFriendsThenRequestsEitherWay() {
        val s = store()
        reads.friends = listOf(friend(alice, "alice", unread = 2u))
        reads.invites = listOf(InviteView(bob, "bob"), InviteView(alice, "alice"))
        reads.sent = listOf(SentInviteView(to = "carol", at = 5))
        s.apply(Effect.FriendsChanged)
        val contacts = s.state.value.contacts
        assertEquals(listOf("alice", "bob", "carol"), contacts.map { it.username })
        assertEquals(listOf(Contact.Kind.FRIEND, Contact.Kind.INVITE_RECEIVED, Contact.Kind.INVITE_SENT), contacts.map { it.kind })
        assertEquals(2u, contacts.first().unread)
        assertEquals(2u, s.state.value.unread)
    }

    @Test
    fun anOpenConversationFollowsItsMessagesAndStatuses() =
        runBlocking {
            val s = store()
            reads.locked = false
            reads.history[alice] = listOf(message(alice, "1", "hi"))
            s.open(alice)
            s.apply(Effect.MessageAdded(message(alice, "2", "how are you", outgoing = true, delivery = Delivery.SENDING)))
            s.apply(Effect.MessageStatus("2", Delivery.DELIVERED))
            s.apply(Effect.MessageAdded(message(alice, "1", "hi")))
            val convo = s.state.value.conversations.getValue(alice)
            assertEquals(listOf("1", "2"), convo.map { it.msgId }, "a message seen again is not repeated")
            assertEquals(Delivery.DELIVERED, convo.last().delivery)
        }

    @Test
    fun aMessageInAConversationNotOpenOnlyMovesItsPreview() {
        val s = store()
        reads.friends = listOf(friend(alice, "alice"))
        s.apply(Effect.MessageAdded(message(alice, "9", "later")))
        assertNull(s.state.value.conversations[alice])
        assertEquals("later", s.state.value.contacts.single().lastMessage?.text)
    }

    @Test
    fun aGroupsMessageIsNotShownUnderTheFriendWhoWroteIt() =
        runBlocking {
            val s = store()
            reads.locked = false
            reads.friends = listOf(friend(alice, "alice"))
            reads.history[alice] = listOf(message(alice, "1", "hi"))
            s.open(alice)
            s.apply(Effect.FriendsChanged)
            s.apply(Effect.MessageAdded(message(alice, "g1", "to the group").copy(group = "c".repeat(64))))
            assertEquals(listOf("1"), s.state.value.conversations.getValue(alice).map { it.msgId })
            assertEquals("1", s.state.value.contacts.single().lastMessage?.msgId, "nor as that chat's preview")
            s.apply(Effect.GroupsChanged)
            s.apply(Effect.NotifyGroup("c".repeat(64)))
            s.apply(Effect.MessageReceipts("g1", 1u, 2u))
            assertEquals(listOf("1"), s.state.value.conversations.getValue(alice).map { it.msgId })
        }

    @Test
    fun theConnectionAndPresenceFollowTheEngine() {
        val s = store()
        reads.friends = listOf(friend(alice, "alice"))
        s.apply(Effect.FriendsChanged)
        s.apply(Effect.Connection(ConnState.CONNECTED))
        s.apply(Effect.PresenceChanged(alice, true))
        assertEquals(ConnState.CONNECTED, s.state.value.connection)
        assertTrue(s.state.value.contacts.single().online)
    }

    @Test
    fun aResetRequestIsShownUntilAnswered() =
        runBlocking {
            val s = store()
            reads.friends = listOf(friend(alice, "alice"))
            s.apply(Effect.FriendsChanged)
            s.apply(Effect.ResetRequested(alice))
            assertEquals(setOf(alice), s.state.value.resetRequests)
            assertEquals(listOf("message:alice"), notices.shown)
            s.declineReset(alice)
            assertTrue(s.state.value.resetRequests.isEmpty())
            assertTrue(shell.ran.contains("declineReset"))
        }

    @Test
    fun aClockWarningStaysUntilAMessageGetsThrough() =
        runBlocking {
            val s = store()
            s.apply(Effect.ClockSkew(alice))
            assertEquals(setOf(alice), s.state.value.clockSkew)
            // Still waiting: the warning stands.
            s.apply(Effect.MessageAdded(message(alice, "m1", "hi", outgoing = true, delivery = Delivery.SENDING)))
            assertEquals(setOf(alice), s.state.value.clockSkew)
            s.apply(Effect.MessageStatus("m1", Delivery.QUEUED))
            assertTrue(s.state.value.clockSkew.isEmpty())

            s.apply(Effect.ClockSkew(alice))
            s.apply(Effect.MessageAdded(message(alice, "m2", "back")))
            assertTrue(s.state.value.clockSkew.isEmpty(), "a message from them clears it too")
        }

    @Test
    fun anActionWaitsForTheServersAnswer() =
        runBlocking {
            val s = store()
            val invite = scope.async { s.invite("bob") }
            while (shell.ran.none { it == "invite" }) delay(5)
            assertFalse(invite.isCompleted)
            s.apply(Effect.ActionDone(Action.INVITE))
            invite.await()
        }

    @Test
    fun aRefusedActionThrowsItsWords() =
        runBlocking {
            val s = store()
            val invite = scope.async { s.invite("nobody") }
            while (shell.ran.none { it == "invite" }) delay(5)
            s.apply(Effect.ActionFailed(Action.INVITE, 404u, "USER_NOT_FOUND"))
            val e = assertFailsWith<AppError> { invite.await() }
            assertEquals("No account with that username.", e.message)
        }

    @Test
    fun anActionTheServerNeverAnswersTimesOut() =
        runBlocking {
            val s = store(timeoutMs = 100)
            val e = assertFailsWith<AppError> { s.invite("bob") }
            assertEquals(AppError.Kind.NETWORK, e.kind)
        }

    @Test
    fun comingBackToTheFrontOpensWhatArrivedWhileAway() =
        runBlocking {
            val s = store()
            reads.locked = false
            assertTrue(s.unlock())
            s.enterBackground()
            assertFalse(s.state.value.unlocked, "the keys go with the app")
            assertEquals(listOf("unlock", "setPresence", "lock"), shell.ran)
            val asked = mutableListOf<UnlockReason>()
            prompt = { asked += it; true }
            s.enterForeground()
            assertTrue(s.state.value.unlocked, "frames that came while away stay sealed until an unlock")
            assertEquals(listOf(UnlockReason.READ), asked)
            assertEquals(listOf("setPresence", "unlock"), shell.ran.drop(3))
        }

    @Test
    fun anUnlockDeclinedAtLaunchIsAskedAgainOnReturn() =
        runBlocking {
            val s = store()
            prompt = { false }
            assertFalse(s.unlock())
            prompt = { true }
            s.enterForeground()
            assertTrue(s.state.value.unlocked)
            assertFalse(s.state.value.unlockDeclined)
        }

    @Test
    fun comingBackStillUnlockedAsksNothing() =
        runBlocking {
            val s = store()
            assertTrue(s.unlock())
            var asked = 0
            prompt = { asked++; true }
            s.enterForeground()
            assertEquals(0, asked)
            assertTrue(s.state.value.unlocked)
        }

    @Test
    fun twoUnlocksAtOnceAskOnce() =
        runBlocking {
            val s = store()
            var asked = 0
            prompt = {
                asked++
                Thread.sleep(200)
                true
            }
            val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
            val launch = scope.async { s.unlock() }
            val back = scope.async { s.enterForeground() }
            assertTrue(launch.await())
            back.await()
            scope.cancel()
            assertEquals(1, asked, "the launch and the return to the front each asked")
            assertEquals(1, shell.ran.count { it == "unlock" })
        }

    @Test
    fun aDeclinedUnlockRunsNothingAndSaysSo() =
        runBlocking {
            val s = store()
            prompt = { false }
            assertFalse(s.unlock())
            assertTrue(s.state.value.unlockDeclined)
            assertFalse("unlock" in shell.ran)
        }

    @Test
    fun anUnlockTheCoreRefusesSaysWhyAndASuccessClearsIt() =
        runBlocking {
            val s = store()
            shell.fail = CoreException.Vault("the device key was invalidated: the screen lock or the biometrics changed")
            assertFalse(s.unlock())
            val why = s.state.value.unlockFailed
            assertTrue(why != null && "invalidated" in why, why)
            assertFalse(s.state.value.unlockDeclined, "the user said yes; the key said no")
            shell.fail = null
            assertTrue(s.unlock())
            assertNull(s.state.value.unlockFailed)
        }

    @Test
    fun anAcceptedUnlockOpensTheCoreAndReloads() =
        runBlocking {
            val s = store()
            reads.friends = listOf(friend(alice, "alice"))
            reads.locked = false
            assertTrue(s.unlock())
            assertTrue(s.state.value.unlocked)
            assertEquals(listOf("alice"), s.state.value.contacts.map { it.username })
        }

    @Test
    fun sendingWhileLockedAsksFirstAndRefusesIfDeclined() =
        runBlocking {
            val s = store()
            prompt = { false }
            val e = assertFailsWith<AppError> { s.send("hi", alice) }
            assertEquals(AppError.Kind.LOCKED, e.kind)
            assertFalse("sendText" in shell.ran)
        }

    @Test
    fun theCoresRefusalToSendIsWords() =
        runBlocking {
            val s = store()
            s.unlock()
            shell.fail = CoreException.NotAFriend()
            val e = assertFailsWith<AppError> { s.send("hi", carol) }
            assertEquals("Nothing can be sent to this contact.", e.message)
        }

    @Test
    fun lockingForgetsEveryTextOnScreen() =
        runBlocking {
            val s = store()
            reads.locked = false
            reads.friends = listOf(friend(alice, "alice"))
            reads.history[alice] = listOf(message(alice, "1", "secret"))
            s.unlock()
            s.open(alice)
            s.lock()
            assertFalse(s.state.value.unlocked)
            assertTrue(s.state.value.conversations.values.all { it.isEmpty() })
            assertTrue(s.state.value.contacts.all { it.lastMessage == null })
        }

    @Test
    fun aNotificationNamesTheFriendOrNoOne() {
        val s = store()
        reads.friends = listOf(friend(alice, "alice"))
        s.apply(Effect.FriendsChanged)
        s.apply(Effect.Notify(alice))
        s.apply(Effect.Notify(null))
        assertEquals(listOf("message:alice", "first-contact"), notices.shown)
    }

    @Test
    fun onlyRequestsArrivingWhileConnectedAreAnnounced() {
        val s = store()
        reads.invites = listOf(InviteView(bob, "bob"))
        s.apply(Effect.InvitesChanged)
        s.apply(Effect.Connection(ConnState.CONNECTED))
        reads.invites = listOf(InviteView(bob, "bob"), InviteView(carol, "carol"))
        s.apply(Effect.InvitesChanged)
        assertEquals(listOf("invite:carol"), notices.shown)
    }

    @Test
    fun anAcceptedFriendIsGreetedOnceTheirKeyIsKnown() =
        runBlocking {
            val s = store()
            reads.locked = false
            s.unlock()
            reads.invites = listOf(InviteView(bob, "bob"))
            s.apply(Effect.InvitesChanged)
            val accept = scope.async { s.accept(bob) }
            while (shell.ran.none { it == "accept" }) delay(5)
            s.apply(Effect.ActionDone(Action.ACCEPT))
            accept.await()
            reads.invites = emptyList()
            reads.friends = listOf(friend(bob, "bob", hasKey = false))
            s.apply(Effect.FriendsChanged)
            assertFalse("sendText" in shell.ran, "no key yet: nothing to greet with")
            reads.friends = listOf(friend(bob, "bob", hasKey = true))
            s.apply(Effect.FriendsChanged)
            while (shell.ran.none { it == "sendText" }) delay(5)
            s.apply(Effect.FriendsChanged)
            delay(50)
            assertEquals(1, shell.ran.count { it == "sendText" }, "greeted once")
        }

    @Test
    fun aFriendsAllowedMediaTypesReachTheirContact() {
        val s = store()
        reads.friends = listOf(friend(alice, "alice").copy(mediaAllowed = listOf(MediaKind.IMAGE)), friend(bob, "bob"))
        s.apply(Effect.FriendsChanged)
        val byName = s.state.value.contacts.associateBy { it.username }
        assertEquals(setOf(MediaKind.IMAGE), byName.getValue("alice").mediaAllowed)
        assertEquals(emptySet(), byName.getValue("bob").mediaAllowed, "none until allowed")
    }

    @Test
    fun aFilesStateFollowsTheEngineAndALockForgetsIt() =
        runBlocking {
            val s = store()
            reads.locked = false
            s.unlock()
            s.fetchMedia(alice, "v1")
            assertEquals("fetchMedia", shell.ran.last())
            assertEquals(MediaState.Fetching, s.state.value.media["v1"])
            s.apply(Effect.MediaReady(alice, "v1"))
            s.apply(Effect.MediaFailed(alice, "p2", MediaFailure.GONE))
            assertEquals(MediaState.Ready, s.state.value.media["v1"])
            assertEquals(MediaState.Failed(MediaFailure.GONE), s.state.value.media["p2"])
            s.lock()
            assertTrue(s.state.value.media.isEmpty(), "nothing of a file is kept on screen once locked")
        }

    @Test
    fun aFetchTheEngineRefusesLeavesNoSpinner() =
        runBlocking {
            val s = store()
            reads.locked = false
            s.unlock()
            shell.fail = CoreException.NotAFriend()
            assertFailsWith<AppError> { s.fetchMedia(alice, "v1") }
            assertNull(s.state.value.media["v1"])
        }

    @Test
    fun mediaCommandsGoToTheEngineAndAFileIsReadOnlyUnlocked() =
        runBlocking {
            val s = store()
            reads.locked = false
            reads.content = byteArrayOf(1, 2, 3)
            assertNull(s.mediaContent(alice, "p1"), "locked: no file is read")
            s.unlock()
            assertContentEquals(byteArrayOf(1, 2, 3), s.mediaContent(alice, "p1"))
            s.setMediaAllowed(alice, MediaKind.IMAGE, true)
            s.sendFile(alice, OutgoingFile(MediaKind.IMAGE, byteArrayOf(9), byteArrayOf(), 1u, 1u, 0u, ""))
            assertEquals(listOf("setMediaAllowed", "sendFile"), shell.ran.takeLast(2))
        }

    @Test
    fun aDeletedAccountIsReported() {
        val s = store()
        var deleted = false
        s.onAccountDeleted = { deleted = true }
        s.apply(Effect.AccountDeleted)
        assertTrue(deleted)
    }
}

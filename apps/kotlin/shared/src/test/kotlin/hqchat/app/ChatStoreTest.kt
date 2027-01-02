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
import hqchat.core.GroupInviteView
import hqchat.core.GroupMemberView
import hqchat.core.GroupView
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

        var groups = listOf<GroupView>()
        var groupInvites = listOf<GroupInviteView>()
        var groupHistory = mutableMapOf<String, List<Message>>()

        override fun groups() = groups

        override fun groupInvites() = groupInvites

        override fun groupHistory(group: String, limit: UInt): List<Message> {
            if (locked) throw CoreException.Locked()
            return groupHistory[group].orEmpty().takeLast(limit.toInt())
        }

        override fun groupMediaContent(group: String, msgId: String): ByteArray? = content
    }

    private class Shell : ChatStore.Commands {
        val ran = mutableListOf<String>()
        var answer: (String) -> List<Effect> = { emptyList() }
        var fail: CoreException? = null

        /** The number each command that takes up an action was given, as the core gives them. */
        private val asks = mutableListOf<Pair<String, ULong>>()

        /** The number the latest [name] was given. */
        fun ask(name: String): ULong = synchronized(ran) { asks.last { it.first == name }.second }

        override suspend fun run(command: ChatStore.Command): List<Effect> {
            fail?.let {
                synchronized(ran) { ran += command.name }
                throw it
            }
            val started =
                synchronized(ran) {
                    val action = ACTIONS[command.name]
                    val ask = (asks.size + 1).toULong()
                    if (action != null) asks += command.name to ask
                    ran += command.name
                    action?.let { Effect.ActionStarted(it, ask) }
                }
            return listOfNotNull(started) + answer(command.name)
        }

        private companion object {
            val ACTIONS =
                mapOf(
                    "invite" to Action.INVITE,
                    "accept" to Action.ACCEPT,
                    "cancel" to Action.CANCEL,
                    "remove" to Action.REMOVE,
                    "block" to Action.BLOCK,
                    "unblock" to Action.UNBLOCK,
                    "report" to Action.REPORT,
                    "setUsername" to Action.SET_USERNAME,
                    "deleteAccount" to Action.DELETE_ACCOUNT,
                    "createGroup" to Action.GROUP_CREATE,
                    "inviteToGroup" to Action.GROUP_INVITE,
                    "cancelGroupInvite" to Action.GROUP_CANCEL,
                    "acceptGroup" to Action.GROUP_ACCEPT,
                    "declineGroup" to Action.GROUP_DECLINE,
                    "removeFromGroup" to Action.GROUP_REMOVE,
                    "handOverGroup" to Action.GROUP_HAND_OVER,
                    "leaveGroup" to Action.GROUP_LEAVE,
                )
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

        override fun groupMessage(group: String) {
            shown += "group:$group"
        }

        override fun groupInvite(from: String) {
            shown += "group-invite:$from"
        }
    }

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    private val reads = Reads()
    private val shell = Shell()
    private val notices = Notices()
    private var prompt: (UnlockReason) -> Boolean = { true }
    private val noted = java.util.concurrent.CopyOnWriteArrayList<Pair<String, Throwable>>()

    private fun store(timeoutMs: Long = 2_000) =
        ChatStore(reads, shell, { prompt(it) }, notices, timeoutMs, note = { what, e -> noted += what to e }).also { s ->
            shell.answer = { name -> if (name == "unlock") listOf(Effect.FriendsChanged) else emptyList() }
            s.username = "me"
        }

    @AfterTest
    fun stop() = scope.cancel()

    private fun friend(id: String, name: String, unread: UInt = 0u, hasKey: Boolean = true) =
        FriendView(id = id, username = name, online = false, hasSession = hasKey, unread = unread, blockedAt = null, vanishedAt = null, hasKey = hasKey, verified = false)

    private fun message(peer: String, id: String, text: String, outgoing: Boolean = false, delivery: Delivery? = null) =
        Message(msgId = id, peer = peer, outgoing = outgoing, text = text, at = 1_000, delivery = delivery)

    private val trio = "9".repeat(64)
    private val me = "m".repeat(64)

    private fun member(id: String, name: String?, friend: Boolean = true) =
        GroupMemberView(id = id, username = name, me = id == me, friend = friend && id != me, verified = false, blocked = false)

    private fun group(
        id: String = trio,
        name: String? = "trio",
        admin: String? = alice,
        unread: UInt = 0u,
        left: Boolean = false,
    ) = GroupView(
        id = id,
        name = name,
        admin = admin,
        members = listOf(member(alice, "alice"), member(bob, null, friend = false), member(me, "me")),
        invited = emptyList(),
        unread = unread,
        left = left,
        frozen = false,
    )

    private fun groupMessage(from: String, id: String, text: String, outgoing: Boolean = false, group: String = trio) =
        message(from, id, text, outgoing = outgoing).copy(group = group)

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
            s.apply(Effect.MessageAdded(groupMessage(alice, "g1", "to the group")))
            assertEquals(listOf("1"), s.state.value.conversations.getValue(alice).map { it.msgId })
            assertEquals("1", s.state.value.contacts.single().lastMessage?.msgId, "nor as that chat's preview")
            s.apply(Effect.MessageReceipts("g1", 1u, 2u))
            assertEquals(listOf("1"), s.state.value.conversations.getValue(alice).map { it.msgId })
        }

    @Test
    fun groupsAreListedWithTheirLastMessageAndTheirOwnUnreadCount() =
        runBlocking {
            val s = store()
            reads.locked = false
            assertTrue(s.unlock())
            reads.friends = listOf(friend(alice, "alice", unread = 2u))
            reads.groups = listOf(group(unread = 3u), group(id = "8".repeat(64), name = null, left = true))
            reads.groupHistory[trio] = listOf(groupMessage(bob, "1", "first"), groupMessage(alice, "2", "last"))
            s.apply(Effect.FriendsChanged)
            s.apply(Effect.GroupsChanged)
            val groups = s.state.value.groups
            assertEquals(listOf("trio", null), groups.map { it.name })
            assertEquals("last", groups.first().lastMessage?.text)
            assertEquals(3u, groups.first().unread)
            assertTrue(groups.first().canWrite)
            assertFalse(groups.last().canWrite, "nothing is written to a group the user left")
            assertEquals(3u, s.state.value.groupsUnread)
            assertEquals(2u, s.state.value.unread, "the chats' count is the chats' alone until groups have a screen")
        }

    @Test
    fun aGroupSaysWhoItsAdminIsAndNamesItsMembers() {
        val s = store()
        reads.groups = listOf(group(admin = me), group(id = "8".repeat(64), admin = alice))
        s.apply(Effect.GroupsChanged)
        val (mine, theirs) = s.state.value.groups
        assertTrue(mine.iAmAdmin)
        assertFalse(theirs.iAmAdmin)
        assertEquals("alice", mine.nameOf(alice))
        assertEquals(bob.take(8), mine.nameOf(bob), "a member with no username is named by the start of their id")
        assertEquals(carol.take(8), mine.nameOf(carol), "and so is someone who is no longer a member")
    }

    @Test
    fun anOpenGroupFollowsItsMessagesWhoeverWroteThem() =
        runBlocking {
            val s = store()
            reads.locked = false
            reads.groups = listOf(group())
            reads.groupHistory[trio] = listOf(groupMessage(bob, "1", "hello"))
            s.openGroup(trio)
            s.apply(Effect.MessageAdded(groupMessage(alice, "2", "hi bob")))
            s.apply(Effect.MessageAdded(groupMessage(me, "3", "hi both", outgoing = true)))
            s.apply(Effect.MessageAdded(groupMessage(alice, "2", "hi bob")))
            val convo = s.state.value.groupConversations.getValue(trio)
            assertEquals(listOf("1", "2", "3"), convo.map { it.msgId }, "a message seen again is not repeated")
            assertEquals(listOf(bob, alice, me), convo.map { it.peer })
            assertTrue(s.state.value.conversations.isEmpty(), "nothing of it under a friend")
            assertEquals("3", s.state.value.groups.single().lastMessage?.msgId)
        }

    @Test
    fun aMessageInAGroupNotOpenOnlyMovesItsPreview() {
        val s = store()
        reads.groups = listOf(group())
        s.apply(Effect.GroupsChanged)
        s.apply(Effect.MessageAdded(groupMessage(bob, "7", "later")))
        assertNull(s.state.value.groupConversations[trio])
        assertEquals("later", s.state.value.groups.single().lastMessage?.text)
    }

    @Test
    fun membersReceiptsAndTheStatusFoldIntoTheMessage() =
        runBlocking {
            val s = store()
            reads.locked = false
            reads.groups = listOf(group())
            s.openGroup(trio)
            s.apply(Effect.MessageAdded(groupMessage(me, "5", "to all", outgoing = true).copy(delivery = Delivery.SENDING, recipients = 2u)))
            s.apply(Effect.MessageStatus("5", Delivery.SENT))
            s.apply(Effect.MessageReceipts("5", 1u, 2u))
            val shown = s.state.value.groupConversations.getValue(trio).single()
            assertEquals(Delivery.SENT, shown.delivery)
            assertEquals(1u to 2u, shown.delivered to shown.recipients)
            val preview = s.state.value.groups.single().lastMessage
            assertEquals(1u to 2u, preview?.delivered to preview?.recipients)
            assertEquals(Delivery.SENT, preview?.delivery)
        }

    @Test
    fun anInvitationToAGroupIsListedAndANewOneIsAnnouncedOnce() {
        val s = store()
        reads.groupInvites = listOf(GroupInviteView(group = trio, from = alice, fromUsername = "alice", members = 2u, sentAt = 1))
        s.apply(Effect.GroupInvitesChanged)
        assertEquals(listOf(trio), s.state.value.groupInvites.map { it.group })
        assertTrue(notices.shown.isEmpty(), "those there at launch are not announced")
        val other = "7".repeat(64)
        reads.groupInvites += GroupInviteView(group = other, from = bob, fromUsername = null, members = 5u, sentAt = 2)
        s.apply(Effect.GroupInvitesChanged)
        s.apply(Effect.GroupInvitesChanged)
        assertEquals(listOf("group-invite:${bob.take(8)}"), notices.shown)
    }

    @Test
    fun theFirstInvitationToAGroupAfterSigningInIsAnnouncedToo() {
        val s = store()
        s.apply(Effect.Connection(ConnState.CONNECTED))
        reads.groupInvites = listOf(GroupInviteView(group = trio, from = alice, fromUsername = "alice", members = 2u, sentAt = 1))
        s.apply(Effect.GroupInvitesChanged)
        assertEquals(listOf("group-invite:alice"), notices.shown)
    }

    @Test
    fun aGroupsNotificationNamesTheGroupAndNeverAWriter() {
        val s = store()
        reads.groups = listOf(group(), group(id = "8".repeat(64), name = null))
        s.apply(Effect.GroupsChanged)
        s.apply(Effect.NotifyGroup(trio))
        s.apply(Effect.NotifyGroup("8".repeat(64)))
        s.apply(Effect.NotifyGroup("6".repeat(64)))
        assertEquals(listOf("group:trio", "group:", "group:"), notices.shown, "a group with no name yet, or not held, is announced without one")
    }

    @Test
    fun anActionOnAGroupWaitsForTheServerAndARefusalSaysWhy() =
        runBlocking {
            val s = store()
            shell.answer = { name ->
                if (name == "createGroup") reads.groups = listOf(group(admin = me))
                emptyList()
            }
            val created = scope.async { s.createGroup("trio") }
            while (shell.ran.none { it == "createGroup" }) delay(5)
            assertFalse(created.isCompleted)
            s.apply(Effect.ActionDone(Action.GROUP_CREATE, shell.ask("createGroup")))
            created.await()

            val refusals =
                mapOf(
                    "GROUP_FULL" to "This group is full.",
                    "GROUP_LIMIT" to "You're in as many groups as an account can be.",
                    "NOT_ADMIN" to "Only the group's admin can do that.",
                    "STALE_VERSION" to "The group just changed. Try again.",
                    "GROUP_FROZEN" to "This group has no admin any more, so it can't change.",
                    "ALREADY_MEMBER" to "They're already in the group.",
                    "NOT_FRIENDS" to "Only a contact of yours can be invited.",
                    "NO_INVITATION" to "That invitation is no longer there.",
                    "NO_SUCH_MEMBER" to "They're not in the group any more.",
                    "NOT_FOUND" to "That group is no longer there.",
                )
            for ((code, words) in refusals) {
                val before = shell.ran.count { it == "inviteToGroup" }
                val invite = scope.async { s.inviteToGroup(trio, bob) }
                while (shell.ran.count { it == "inviteToGroup" } == before) delay(5)
                s.apply(Effect.ActionFailed(Action.GROUP_INVITE, 409u, code, shell.ask("inviteToGroup")))
                if (code == "STALE_VERSION") {
                    // Sent once more by itself; refused again, it is said.
                    while (shell.ran.count { it == "inviteToGroup" } == before + 1) delay(5)
                    s.apply(Effect.ActionFailed(Action.GROUP_INVITE, 409u, code, shell.ask("inviteToGroup")))
                }
                assertEquals(words, assertFailsWith<AppError> { invite.await() }.message)
            }
        }

    @Test
    fun aNewGroupSaysWhichItIsAndInvitesWhoWasPicked() =
        runBlocking {
            val s = store()
            reads.locked = false
            assertTrue(s.unlock())
            reads.groups = listOf(group(id = "8".repeat(64), name = "old"))
            s.apply(Effect.GroupsChanged)
            // The server makes the group while the command runs; the store hears of it as an effect.
            shell.answer = { name ->
                if (name == "createGroup") reads.groups = reads.groups + group(admin = me)
                emptyList()
            }
            val answered = scope.async { s.createGroup("trio", listOf(alice, bob)) }
            while (shell.ran.none { it == "createGroup" }) delay(5)
            s.apply(Effect.ActionDone(Action.GROUP_CREATE, shell.ask("createGroup")))
            while (shell.ran.count { it == "inviteToGroup" } < 1) delay(5)
            s.apply(Effect.ActionDone(Action.GROUP_INVITE, shell.ask("inviteToGroup")))
            while (shell.ran.count { it == "inviteToGroup" } < 2) delay(5)
            s.apply(Effect.ActionDone(Action.GROUP_INVITE, shell.ask("inviteToGroup")))
            assertEquals(trio, answered.await())
            assertEquals(listOf("8".repeat(64), trio), s.state.value.groups.map { it.id })
        }

    @Test
    fun aGroupWhoseInvitationsDoNotAllGoIsStillTheGroupThatWasMade() =
        runBlocking {
            val s = store()
            reads.locked = false
            assertTrue(s.unlock())
            shell.answer = { name ->
                if (name == "createGroup") reads.groups = listOf(group(admin = me))
                emptyList()
            }
            val answered = scope.async { s.createGroup("trio", listOf(alice, bob)) }
            while (shell.ran.none { it == "createGroup" }) delay(5)
            s.apply(Effect.ActionDone(Action.GROUP_CREATE, shell.ask("createGroup")))
            // The first invitation is refused; the second still goes.
            while (shell.ran.count { it == "inviteToGroup" } < 1) delay(5)
            s.apply(Effect.ActionFailed(Action.GROUP_INVITE, 403u, "NOT_FRIENDS", shell.ask("inviteToGroup")))
            while (shell.ran.count { it == "inviteToGroup" } < 2) delay(5)
            s.apply(Effect.ActionDone(Action.GROUP_INVITE, shell.ask("inviteToGroup")))

            assertEquals(trio, answered.await(), "the group exists: it is returned, not made again")
            assertEquals(1, shell.ran.count { it == "createGroup" })
            assertEquals(
                "1 of 2 invitations didn't go: only a contact of yours can be invited. invite them again from the group's page.",
                s.state.value.groupNotices[trio],
            )
            s.dismissGroupNotice(trio)
            assertTrue(s.state.value.groupNotices.isEmpty())
        }

    @Test
    fun aGroupThatCouldNotBeMadeIsAFailureAndSaysNothingOnAnyGroup() =
        runBlocking {
            val s = store()
            reads.locked = false
            assertTrue(s.unlock())
            val answered = scope.async { runCatching { s.createGroup("trio", listOf(alice)) } }
            while (shell.ran.none { it == "createGroup" }) delay(5)
            s.apply(Effect.ActionFailed(Action.GROUP_CREATE, 409u, "GROUP_LIMIT", shell.ask("createGroup")))
            assertEquals("You're in as many groups as an account can be.", answered.await().exceptionOrNull()?.message)
            assertTrue(shell.ran.none { it == "inviteToGroup" })
            assertTrue(s.state.value.groupNotices.isEmpty())
        }

    @Test
    fun anInvitationRefusedBecauseTheGroupJustChangedIsSentOnceMore() =
        runBlocking {
            val s = store()
            reads.groups = listOf(group(admin = me))
            s.apply(Effect.GroupsChanged)
            val invite = scope.async { s.inviteToGroup(trio, bob) }
            while (shell.ran.count { it == "inviteToGroup" } < 1) delay(5)
            s.apply(Effect.ActionFailed(Action.GROUP_INVITE, 409u, "STALE_VERSION", shell.ask("inviteToGroup")))
            while (shell.ran.count { it == "inviteToGroup" } < 2) delay(5)
            s.apply(Effect.ActionDone(Action.GROUP_INVITE, shell.ask("inviteToGroup")))
            invite.await()
            assertEquals(2, shell.ran.count { it == "inviteToGroup" })
        }

    @Test
    fun whatTheCoreRefusesOfSomeoneWhoIsNotTheAdminIsSaidInTheServersWords() =
        runBlocking {
            val s = store()
            reads.locked = false
            assertTrue(s.unlock())
            reads.groups = listOf(group(admin = alice))
            s.apply(Effect.GroupsChanged)
            shell.fail = CoreException.State("only the admin changes a group")
            val calls: List<suspend () -> Unit> =
                listOf(
                    { s.inviteToGroup(trio, bob) },
                    { s.cancelGroupInvite(trio, bob) },
                    { s.removeFromGroup(trio, bob) },
                    { s.handOverGroup(trio, bob) },
                    { s.renameGroup(trio, "four") },
                )
            for (call in calls) {
                val refused = assertFailsWith<AppError> { call() }
                assertEquals("Only the group's admin can do that.", refused.message)
                assertEquals("NOT_ADMIN", refused.code)
            }
            // The admin's own action refused by the core (the group froze, they left): never "your data couldn't be read".
            reads.groups = listOf(group(admin = me))
            s.apply(Effect.GroupsChanged)
            assertEquals("That can't be done in this group any more.", assertFailsWith<AppError> { s.removeFromGroup(trio, bob) }.message)
        }

    @Test
    fun everyActionOnAGroupRunsItsCommandAndWaitsForItsOwnAnswer() =
        runBlocking {
            val s = store()
            reads.locked = false
            assertTrue(s.unlock())
            val actions: List<Triple<String, Action, suspend () -> Unit>> =
                listOf(
                    Triple("inviteToGroup", Action.GROUP_INVITE) { s.inviteToGroup(trio, bob) },
                    Triple("cancelGroupInvite", Action.GROUP_CANCEL) { s.cancelGroupInvite(trio, bob) },
                    Triple("acceptGroup", Action.GROUP_ACCEPT) { s.acceptGroup(trio) },
                    Triple("declineGroup", Action.GROUP_DECLINE) { s.declineGroup(trio) },
                    Triple("removeFromGroup", Action.GROUP_REMOVE) { s.removeFromGroup(trio, bob) },
                    Triple("handOverGroup", Action.GROUP_HAND_OVER) { s.handOverGroup(trio, bob) },
                    Triple("leaveGroup", Action.GROUP_LEAVE) { s.leaveGroup(trio) },
                )
            for ((name, action, call) in actions) {
                val done = scope.async { call() }
                while (shell.ran.none { it == name }) delay(5)
                s.apply(Effect.ActionDone(Action.INVITE, shell.ask(name)))
                delay(20)
                assertFalse(done.isCompleted, "$name is not answered by another action's answer")
                s.apply(Effect.ActionDone(action, shell.ask(name) + 100uL))
                delay(20)
                assertFalse(done.isCompleted, "$name is not answered by another command's answer")
                s.apply(Effect.ActionDone(action, shell.ask(name)))
                done.await()
            }
            s.renameGroup(trio, "four")
            assertTrue("renameGroup" in shell.ran)
        }

    @Test
    fun writingToAGroupUnlocksFirstAndIsRefusedWhileLocked() =
        runBlocking {
            val s = store()
            prompt = { false }
            assertEquals(AppError.Kind.LOCKED, assertFailsWith<AppError> { s.sendToGroup("hi", trio) }.kind)
            assertEquals(AppError.Kind.LOCKED, assertFailsWith<AppError> { s.createGroup("trio") }.kind)
            assertEquals(AppError.Kind.LOCKED, assertFailsWith<AppError> { s.renameGroup(trio, "four") }.kind)
            assertTrue(shell.ran.none { it in setOf("sendGroupText", "createGroup", "renameGroup") })
            prompt = { true }
            reads.locked = false
            s.sendToGroup("hi", trio)
            assertTrue("sendGroupText" in shell.ran)
        }

    @Test
    fun lockingDropsEveryTextOfAGroupAndUnlockingBringsItBack() =
        runBlocking {
            val s = store()
            reads.locked = false
            assertTrue(s.unlock())
            reads.groups = listOf(group())
            reads.groupHistory[trio] = listOf(groupMessage(bob, "1", "secret"))
            s.openGroup(trio)
            s.apply(Effect.GroupsChanged)
            assertEquals("secret", s.state.value.groups.single().lastMessage?.text)
            reads.content = byteArrayOf(1)
            s.lock()
            assertTrue(s.state.value.groupConversations.getValue(trio).isEmpty())
            assertNull(s.state.value.groups.single().lastMessage)
            s.apply(Effect.GroupsChanged)
            assertNull(s.state.value.groups.single().lastMessage, "a change to the list brings no text back while locked")
            assertNull(s.groupMediaContent(trio, "1"), "nor a file, while locked")
            assertTrue(s.unlock())
            assertEquals(listOf("1"), s.state.value.groupConversations.getValue(trio).map { it.msgId })
            assertEquals("secret", s.state.value.groups.single().lastMessage?.text)
        }

    @Test
    fun aGroupIsMarkedReadOnlyWhenItHasSomethingUnread() =
        runBlocking {
            val s = store()
            reads.locked = false
            assertTrue(s.unlock())
            reads.groups = listOf(group(unread = 0u))
            s.apply(Effect.GroupsChanged)
            s.markGroupRead(trio)
            assertFalse("markGroupRead" in shell.ran)
            reads.groups = listOf(group(unread = 2u))
            s.apply(Effect.GroupsChanged)
            s.markGroupRead(trio)
            assertTrue("markGroupRead" in shell.ran)
        }

    @Test
    fun forgettingAGroupDropsItsConversation() =
        runBlocking {
            val s = store()
            reads.locked = false
            reads.groups = listOf(group(left = true))
            reads.groupHistory[trio] = listOf(groupMessage(bob, "1", "old"))
            s.openGroup(trio)
            s.apply(Effect.GroupsChanged)
            reads.groups = emptyList()
            s.forgetGroup(trio)
            assertTrue("forgetGroup" in shell.ran)
            assertNull(s.state.value.groupConversations[trio])
            assertTrue(s.state.value.groups.isEmpty())
        }

    @Test
    fun aFileOfAGroupIsFetchedSentAndReadByItsGroup() =
        runBlocking {
            val s = store()
            reads.locked = false
            assertTrue(s.unlock())
            s.fetchGroupMedia(trio, "9")
            assertEquals(MediaState.Fetching, s.state.value.media["9"])
            s.apply(Effect.MediaReady(bob, "9", trio))
            assertEquals(MediaState.Ready, s.state.value.media["9"])
            reads.content = byteArrayOf(1, 2)
            assertContentEquals(byteArrayOf(1, 2), s.groupMediaContent(trio, "9"))
            assertTrue("fetchGroupMedia" in shell.ran)
        }

    @Test
    fun aReportFromAGroupWaitsForTheServerAndForItsBlock() =
        runBlocking {
            val s = store()
            val report = scope.async { s.reportInGroup(trio, bob, "harassment", null, "5", block = true) }
            while (shell.ran.none { it == "report" }) delay(5)
            s.apply(Effect.ActionDone(Action.REPORT, shell.ask("report")))
            delay(20)
            assertFalse(report.isCompleted, "the block follows the report")
            s.apply(Effect.ActionDone(Action.BLOCK, shell.ask("report")))
            report.await()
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
            s.apply(Effect.ActionDone(Action.INVITE, shell.ask("invite")))
            invite.await()
        }

    @Test
    fun twoActionsOfOneKindEachGetTheirOwnAnswerWhenTheAnswersCross() =
        runBlocking {
            val s = store()
            val first = scope.async { runCatching { s.block(alice) } }
            while (shell.ran.count { it == "block" } < 1) delay(5)
            val one = shell.ask("block")
            val second = scope.async { runCatching { s.block(bob) } }
            while (shell.ran.count { it == "block" } < 2) delay(5)
            val two = shell.ask("block")
            // The server answers the second before the first.
            s.apply(Effect.ActionFailed(Action.BLOCK, 404u, "USER_NOT_FOUND", two))
            s.apply(Effect.ActionDone(Action.BLOCK, one))
            assertTrue(first.await().isSuccess, "the first block was accepted")
            assertEquals("No account with that username.", second.await().exceptionOrNull()?.message)
        }

    @Test
    fun anAnswerThatIsInBeforeTheCommandReturnsIsNotLost() =
        runBlocking {
            val s = store()
            // The shell hands the answer over while the command is still returning.
            shell.answer = { name ->
                if (name == "invite") s.apply(Effect.ActionDone(Action.INVITE, 1uL))
                if (name == "block") s.apply(Effect.ActionFailed(Action.BLOCK, 0u, "", 2uL))
                emptyList()
            }
            s.invite("bob")
            assertEquals(AppError.Kind.NETWORK, assertFailsWith<AppError> { s.block(bob) }.kind)
        }

    @Test
    fun anAnswerThatComesAfterItsWaiterGaveUpReachesNobodyElse() =
        runBlocking {
            val s = store(timeoutMs = 60)
            assertEquals(AppError.noAnswer, assertFailsWith<AppError> { s.accept(alice) })
            val late = shell.ask("accept")
            val next = scope.async { runCatching { s.accept(bob) } }
            while (shell.ran.count { it == "accept" } < 2) delay(5)
            s.apply(Effect.ActionFailed(Action.ACCEPT, 409u, "ALREADY_FRIENDS", late))
            s.apply(Effect.ActionDone(Action.ACCEPT, shell.ask("accept")))
            assertTrue(next.await().isSuccess, "the late refusal was the first accept's")
        }

    @Test
    fun answersNobodyWaitsForDoNotPileUpAndACommandThatStartedNothingFails() =
        runBlocking {
            val s = store(timeoutMs = 60)
            // What the core did on its own, and more answers than are kept.
            s.apply(Effect.ActionDone(Action.PUBLISH_PREKEYS, 0uL))
            for (ask in 1..40) s.apply(Effect.ActionFailed(Action.INVITE, 500u, "", (1000 + ask).toULong()))
            // None of them is this invite's.
            assertEquals(AppError.noAnswer, assertFailsWith<AppError> { s.invite("bob") })

            // A command that comes back without a number has no answer to wait for.
            val unnumbered = ChatStore(reads, { emptyList() }, { prompt(it) }, notices, 2_000)
            assertEquals(AppError.noAnswer, assertFailsWith<AppError> { unnumbered.invite("bob") })
        }

    @Test
    fun aRefusedActionThrowsItsWords() =
        runBlocking {
            val s = store()
            val invite = scope.async { s.invite("nobody") }
            while (shell.ran.none { it == "invite" }) delay(5)
            s.apply(Effect.ActionFailed(Action.INVITE, 404u, "USER_NOT_FOUND", shell.ask("invite")))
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
    fun aFailureWithNobodyToTellIsNotedAndLockedKeysAreNone() =
        runBlocking {
            val s = store()
            val broken = CoreException.Store("EIO")
            shell.fail = broken
            s.retry("m1")
            assertEquals(listOf<Pair<String, Throwable>>("retry" to broken), noted.toList())
            // The keys are locked: what was asked waits for the unlock, and nothing failed.
            shell.fail = CoreException.Locked()
            s.retry("m1")
            s.lock()
            assertEquals(1, noted.size)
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
            s.apply(Effect.ActionDone(Action.ACCEPT, shell.ask("accept")))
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
    fun anOutgoingFilesUploadIsFollowedUntilTheMessageIsSentOrFails() =
        runBlocking {
            val s = store()
            s.unlock()
            s.uploadProgress("f1", 10, 100)
            assertTrue(s.state.value.uploading.isEmpty(), "no bar for an upload that never started")
            s.apply(Effect.Upload(1u, "https://media.test/a", emptyList(), "media/aa/f1", "f1"))
            // A file that is no message's, a report's, shows nowhere.
            s.apply(Effect.Upload(2u, "https://media.test/b", emptyList(), "report/bb", null))
            assertEquals(mapOf("f1" to 0f), s.state.value.uploading)
            s.uploadProgress("f1", 25, 100)
            assertEquals(0.25f, s.state.value.uploading["f1"])
            s.uploadProgress("f1", 0, 0)
            s.uploadProgress("f1", 300, 100)
            assertEquals(1f, s.state.value.uploading["f1"], "never past the whole")
            s.apply(Effect.MessageStatus("f1", Delivery.SENDING))
            assertEquals(1f, s.state.value.uploading["f1"], "still on its way")
            s.apply(Effect.MessageStatus("f1", Delivery.SENT))
            assertTrue(s.state.value.uploading.isEmpty())
            s.uploadProgress("f1", 100, 100)
            assertTrue(s.state.value.uploading.isEmpty(), "a late word does not bring the bar back")
            // A failed one ends the same way, and a lock forgets what is left.
            s.apply(Effect.Upload(3u, "https://media.test/c", emptyList(), "media/aa/f2", "f2"))
            s.apply(Effect.MessageStatus("f2", Delivery.FAILED))
            assertTrue(s.state.value.uploading.isEmpty())
            s.apply(Effect.Upload(4u, "https://media.test/d", emptyList(), "media/aa/f3", "f3"))
            s.lock()
            assertTrue(s.state.value.uploading.isEmpty(), "nothing of a file is kept on screen once locked")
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
    fun aVideoSentFromTheDiskLeavesNoExportBehind() =
        runBlocking {
            val s = store()
            s.unlock()
            val dir = java.nio.file.Files.createTempDirectory("export-")
            try {
                fun export() = dir.resolve("video.mp4").toFile().apply { writeBytes(byteArrayOf(1, 2, 3)) }
                fun video(at: java.io.File) = OutgoingFile(MediaKind.VIDEO, ByteArray(0), byteArrayOf(), 1u, 1u, 1u, "", at.path)
                // Once the core has had it, to a friend or to a group.
                val toFriend = export()
                s.sendFile(alice, video(toFriend))
                assertFalse(toFriend.exists())
                val toGroup = export()
                s.sendFileToGroup("g1", video(toGroup))
                assertFalse(toGroup.exists())
                assertEquals(listOf("sendFile", "sendGroupFile"), shell.ran.takeLast(2))
                // And when it could not be sent.
                shell.fail = CoreException.State("no room for it")
                val refused = export()
                assertFailsWith<AppError> { s.sendFile(alice, video(refused)) }
                assertFalse(refused.exists())
                shell.fail = null
            } finally {
                dir.toFile().deleteRecursively()
            }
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

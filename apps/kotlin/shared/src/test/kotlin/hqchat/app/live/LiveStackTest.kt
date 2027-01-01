// The Android app's own store (the core, its shell, ChatStore), live against
// the local e2e stack, as apps/apple/e2e/hqn-live does for Swift: two users
// sign up, connect over hqn/1 through noise-gw, befriend each other, exchange
// messages and read them; a third, whose raw TCP is refused, falls back to
// WSS; the three hold a group, two of them not each other's contacts; and
// each meets the helper bot, which runs the same core in another shell
// (Node); and one in hide mode, who speaks through request bodies only, then
// chooses speed. Only the vault is a software one: the Keystore needs a device.
//
// Not part of `test`: run by `:shared:liveTest` (apps/kotlin/e2e/run-live.sh),
// which services/server/test/scenarios/run-local.sh calls with the stack's
// environment (TEST_BASE_URL, TEST_MQTT_URL, TEST_HQN_HOST, TEST_HQN_WS_URL,
// TEST_HIDE_URL, TEST_BOT_USERNAME).

package hqchat.app.live

import hqchat.app.AppError
import hqchat.app.ChatStore
import hqchat.app.Contact
import hqchat.app.CoreShell
import hqchat.app.EngineReads
import hqchat.app.FileStore
import hqchat.app.GroupChat
import hqchat.app.OkHttpCarrier
import hqchat.app.OkHttpPerformer
import hqchat.app.PinPolicy
import hqchat.app.PlatformConnections
import hqchat.app.SoftwareVault
import hqchat.app.httpClient
import hqchat.core.Config
import hqchat.core.ConnState
import hqchat.core.Delivery
import hqchat.core.Device
import hqchat.core.Effect
import hqchat.core.Endpoint
import hqchat.core.Engine
import hqchat.core.NetworkInfo
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import java.net.URI
import java.nio.file.Files
import java.util.UUID
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNotNull
import kotlin.test.assertTrue
import kotlin.test.fail

class LiveStackTest {
    private val env = System.getenv()
    private val base = env["TEST_BASE_URL"] ?: "http://127.0.0.1:8090"
    private val mqtt = env["TEST_MQTT_URL"] ?: "ws://127.0.0.1:8083/mqtt"
    private val hqnHost = env["TEST_HQN_HOST"]
    private val hqnWs = env["TEST_HQN_WS_URL"]

    /** The gateway's hide listener, where no web server fronts it. */
    private val hideAt = env["TEST_HIDE_URL"]
    private val botName = env["TEST_BOT_USERNAME"] ?: "helper"
    private val root = Files.createTempDirectory("hqchat-live-")

    /** How long a step that failed is watched on, to say whether it was only late. */
    private val lateWaitSeconds = 60

    /**
     * How long a message to an app in hide mode may take: an app nobody
     * touches fetches every 8 to 25 s, and a message waits for the next fetch.
     */
    private val idleWaitSeconds = 60

    private val users = mutableListOf<User>()

    private class Opened {
        val tcp = AtomicInteger()
        val wss = AtomicInteger()
    }

    private inner class User(val name: String, refuseTcp: Boolean, hide: Boolean) : AutoCloseable {
        val opened = Opened()

        /** How many times the engine came online. */
        val connects = AtomicInteger()

        /**
         * The broker confirmed this user's topics: the engine then tells the
         * server it follows the lanes, the first thing it does that shows.
         */
        val heard = AtomicBoolean()
        private val id = UUID.randomUUID().toString()
        private val engine = Engine(Config(base, id, Device.ANDROID, emptyList(), hide = hide), SoftwareVault(), FileStore(root.resolve(id)))
        private val client = httpClient(PinPolicy.SystemTrust, URI(base).host)
        private val platform = PlatformConnections(client)
        private val shell: CoreShell =
            CoreShell(
                engine,
                base,
                OkHttpPerformer(client),
                { endpoint, events ->
                    when (endpoint) {
                        is Endpoint.Tcp -> {
                            opened.tcp.incrementAndGet()
                            val to = if (refuseTcp) Endpoint.Tcp("127.0.0.1", 1u) else Endpoint.Tcp(hqnHost ?: endpoint.host, endpoint.port)
                            platform.open(to, events)
                        }
                        is Endpoint.Wss -> {
                            opened.wss.incrementAndGet()
                            // The broker's WebSocket is at /mqtt; any other path is the gateway's.
                            val brokers = java.net.URI(endpoint.url).path == "/mqtt"
                            platform.open(Endpoint.Wss(if (brokers) mqtt else hqnWs ?: endpoint.url), events)
                        }
                    }
                },
                carrier = OkHttpCarrier(client, hideAt),
                askToUnlock = { store.unlock(it); false },
                onEffect = {
                    if (it is Effect.Connection && it.state == ConnState.CONNECTED) connects.incrementAndGet()
                    if (it is Effect.Http && it.path == "/lanes") heard.set(true)
                    store.apply(it)
                },
            )
        val store = ChatStore(EngineReads(engine), { shell.perform(it.body) }, { true }, Silent)

        suspend fun start() {
            store.username = name
            store.createIdentity()
            shell.start(NetworkInfo(key = "live", expensive = false))
        }

        /** The person's switch: hide, or speed. */
        suspend fun choose(hide: Boolean) {
            shell.perform { engine, now -> engine.setMode(hide, now) }
        }

        /** The person is in the app, as after bringing it to the front. */
        suspend fun there() {
            shell.perform { engine, now -> engine.setPresence(true, now) }
        }

        fun contact(username: String): Contact? = store.state.value.contacts.firstOrNull { it.username == username }

        fun group(id: String): GroupChat? = store.state.value.groups.firstOrNull { it.id == id }

        override fun close() {
            shell.close()
            store.close()
            engine.close()
        }
    }

    private object Silent : ChatStore.Notices {
        override fun message(from: String) = Unit

        override fun firstContact() = Unit

        override fun invite(from: String) = Unit
    }

    private suspend fun user(
        name: String,
        refuseTcp: Boolean = false,
        hide: Boolean = false,
    ) = User(name, refuseTcp, hide).also {
        users += it
        it.start()
    }

    private suspend fun until(
        label: String,
        seconds: Int = 20,
        /** What each side holds, for the message of a failure. */
        holds: () -> String = { "" },
        condition: () -> Boolean,
    ) {
        repeat(seconds * 10) {
            if (condition()) return println("  ✓ $label")
            delay(100)
        }
        if (condition()) return println("  ✓ $label")
        val then = holds()
        // Whether it comes at all, and when, says which wait was the short one.
        var extra = 0
        while (extra < lateWaitSeconds * 10 && !condition()) {
            delay(100)
            extra++
        }
        val late = if (condition()) "met ${extra / 10} s later" else "not met $lateWaitSeconds s later: ${holds()}"
        fail("✗ $label\n    after $seconds s: $then\n    $late")
    }

    private fun check(
        label: String,
        ok: Boolean,
    ) {
        assertTrue(ok, "✗ $label")
        println("  ✓ $label")
    }

    @Test
    fun theAppsStoreLiveOverHqnAndWss() =
        runBlocking {
            try {
                scenario()
            } finally {
                users.forEach { it.close() }
                root.toFile().deleteRecursively()
            }
        }

    private suspend fun scenario() {
        val tag = UUID.randomUUID().toString().take(6)
        val (aliceName, bobName, carolName) = Triple("kt_a$tag", "kt_b$tag", "kt_c$tag")

        println("\nhqn/1 through noise-gw")
        val alice = user(aliceName)
        val bob = user(bobName)
        until("both stores sign in and connect") {
            alice.store.state.value.connection == ConnState.CONNECTED && bob.store.state.value.connection == ConnState.CONNECTED
        }
        check("over hqn/1, never touching WSS", listOf(alice, bob).all { it.opened.tcp.get() == 1 && it.opened.wss.get() == 0 })
        alice.store.setUsername(aliceName)
        bob.store.setUsername(bobName)
        check("usernames claimed", true)

        alice.store.invite(bobName)
        check("a sent request is listed", alice.contact(bobName)?.kind == Contact.Kind.INVITE_SENT)
        until("the request reaches bob") { bob.contact(aliceName)?.kind == Contact.Kind.INVITE_RECEIVED }
        bob.store.accept(assertNotNull(bob.contact(aliceName)).id)
        until("alice has bob as a friend, his key pinned") { alice.contact(bobName).let { it?.kind == Contact.Kind.FRIEND && it.hasKey } }
        val bobId = assertNotNull(alice.contact(bobName)).id
        val aliceId = assertNotNull(bob.contact(aliceName)).id

        // Accepting greets on the user's behalf; then a message each way.
        until("bob's greeting arrives") { alice.contact(bobName)?.lastMessage != null }
        alice.store.send("hello from kotlin", bobId)
        until("alice's message reaches bob") { bob.contact(aliceName)?.lastMessage?.text == "hello from kotlin" }
        until("it counts as unread") { (bob.contact(aliceName)?.unread ?: 0u) >= 1u }
        bob.store.open(aliceId)
        bob.store.markRead(aliceId)
        until("reading clears it") { bob.contact(aliceName)?.unread == 0u }
        alice.store.open(bobId)
        until("alice sees it delivered") {
            alice.store.state.value.conversations[bobId]?.lastOrNull { it.outgoing }?.delivery == Delivery.DELIVERED
        }
        bob.store.send("and back", aliceId)
        until("bob's reply reaches alice's open conversation") { alice.store.state.value.conversations[bobId]?.lastOrNull()?.text == "and back" }
        val number = alice.store.safetyNumber(bobId)
        check("both sides show the same safety number", number != null && number == bob.store.safetyNumber(aliceId))

        println("\nthe helper bot, the same core in Node")
        until("every new account has the helper as a friend, its key pinned") { alice.contact(botName)?.hasKey == true }
        // The server befriends an account before its app publishes prekeys, so
        // the bot's first welcome usually fails and goes again on its 15 s retry
        // timer (services/bot/src/bot.ts): wait out two of those.
        until("its greeting arrives", seconds = 45) { alice.contact(botName)?.lastMessage != null }
        val helper = assertNotNull(alice.contact(botName)).id
        val greeting = alice.contact(botName)?.lastMessage?.msgId
        alice.store.send("/help", helper)
        until("it answers a command") { alice.contact(botName)?.lastMessage.let { it != null && !it.outgoing && it.msgId != greeting } }

        println("\nWSS, the fallback path")
        val carol = user(carolName, refuseTcp = true)
        until("with hqn/1 refused, carol connects over WSS") { carol.store.state.value.connection == ConnState.CONNECTED }
        check("her engine moved to WSS after the refused attempt", carol.opened.wss.get() >= 1)
        carol.store.setUsername(carolName)
        carol.store.invite(aliceName)
        until("her request reaches alice") { alice.contact(carolName)?.kind == Contact.Kind.INVITE_RECEIVED }
        alice.store.accept(assertNotNull(alice.contact(carolName)).id)
        until("they are friends") { carol.contact(aliceName)?.hasKey == true }
        val carolId = assertNotNull(alice.contact(carolName)).id
        until("alice's greeting crosses from hqn/1 to WSS") { carol.contact(aliceName)?.lastMessage != null }
        carol.store.send("over websockets", assertNotNull(carol.contact(aliceName)).id)
        until("and carol's message crosses back") { alice.contact(carolName)?.lastMessage?.text == "over websockets" }

        println("\na group of three, two of whom are not contacts")
        val hikeName = "kt hike $tag"
        val hike = alice.store.createGroup(hikeName, listOf(bobId, carolId))
        check("the new group is listed, alice its admin", alice.group(hike)?.iAmAdmin == true)
        until("both invitations show as pending") { alice.group(hike)?.invited?.size == 2 }
        until("the invitation reaches bob and carol") { listOf(bob, carol).all { u -> u.store.state.value.groupInvites.any { it.group == hike } } }
        bob.store.acceptGroup(hike)
        carol.store.acceptGroup(hike)
        val held = {
            listOf(alice, bob, carol).joinToString("; ") { u ->
                val g = u.group(hike)
                val invites = u.store.state.value.groupInvites.count { it.group == hike }
                "${u.name} ${u.store.state.value.connection}: " + (g?.let { "${it.members.size} members, ${it.invited.size} invited, named '${it.name}'" } ?: "no group") + ", $invites invitation(s)"
            }
        }
        until("all three are members and read its name", holds = held) { listOf(alice, bob, carol).all { it.group(hike).let { g -> g?.members?.size == 3 && g.name == hikeName } } }
        check("an invitation answered is no longer listed", bob.store.state.value.groupInvites.none { it.group == hike })
        alice.store.openGroup(hike)
        bob.store.openGroup(hike)
        alice.store.sendToGroup("who brings the stove?", hike)
        until("alice's message reaches bob and carol") { listOf(bob, carol).all { it.group(hike)?.lastMessage?.text == "who brings the stove?" } }
        until("it counts as unread in the group, not under alice") { (carol.group(hike)?.unread ?: 0u) >= 1u }
        until("alice sees that it reached both") {
            alice.store.state.value.groupConversations[hike]?.lastOrNull { it.outgoing }.let { it != null && it.delivered == 2u && it.recipients == 2u }
        }
        carol.store.sendToGroup("i can", hike)
        until("carol's message reaches bob, who is not her contact") { bob.store.state.value.groupConversations[hike]?.lastOrNull()?.text == "i can" }
        check("bob sees carol as a member, not a contact", bob.group(hike)?.member(carolId)?.friend == false)
        until("two members who are not contacts show the same safety number") {
            bob.store.safetyNumber(carolId).let { it != null && it == carol.store.safetyNumber(bobId) }
        }
        val refused = assertFailsWith<AppError> { bob.store.removeFromGroup(hike, carolId) }
        check("only the admin removes a member, said in the app's words", refused.message == "Only the group's admin can do that.")
        alice.store.removeFromGroup(hike, carolId)
        until("removed, carol keeps what she has, read-only") { carol.group(hike)?.left == true }
        until("bob sees the two who are left") { bob.group(hike)?.members?.size == 2 }

        println("\nblocking")
        alice.store.block(carolId)
        until("a blocked friend is kept, read-only") { alice.contact(carolName)?.blocked == true }
        assertFailsWith<AppError> { alice.store.send("nope", carolId) }
        check("nothing is sent to a blocked friend", true)
        assertEquals(ConnState.CONNECTED, alice.store.state.value.connection)

        println("\nhide mode, through request bodies only")
        val daveName = "kt_d$tag"
        val dave = user(daveName, hide = true)
        until("a store in hide mode signs in and connects") { dave.store.state.value.connection == ConnState.CONNECTED }
        // Connected is the broker's answer to the session, not to his topics.
        // In hide mode the subscriptions ride the requests of the opening
        // page, about a second, and what is published to him before the
        // broker has them reaches nobody: a new account has no earlier
        // session to hold it. A person takes longer than that to invite.
        until("the broker confirmed his topics") { dave.heard.get() }
        dave.store.setUsername(daveName)
        dave.store.invite(bobName)
        until("his request reaches bob, who is in speed mode") { bob.contact(daveName)?.kind == Contact.Kind.INVITE_RECEIVED }
        bob.store.accept(assertNotNull(bob.contact(daveName)).id)
        until("dave has bob as a friend, his key pinned") { dave.contact(bobName).let { it?.kind == Contact.Kind.FRIEND && it.hasKey } }
        val bobForDave = assertNotNull(dave.contact(bobName)).id
        val daveId = assertNotNull(bob.contact(daveName)).id
        // Bob's store greets the moment it accepts, and the greeting can reach
        // dave before his list of friends names bob. His engine keeps it
        // until the list does, then has bob prove it, which takes one more of
        // dave's requests. Dave is in the app, so his requests follow closely.
        dave.there()
        until("bob's greeting arrives, though it came ahead of the friendship", seconds = idleWaitSeconds) { dave.contact(bobName)?.lastMessage != null }
        dave.store.send("from hide", bobForDave)
        until("dave's message reaches bob") { bob.contact(daveName)?.lastMessage?.text == "from hide" }
        bob.store.send("to hide", daveId)
        until("bob's reply reaches dave", seconds = idleWaitSeconds) { dave.contact(bobName)?.lastMessage?.text == "to hide" }
        // Longer than the gateway holds a request (60 s): one was held to its
        // end and another took its place, and the link never dropped.
        delay(65_000)
        check("the link outlives a request the gateway held to its end", dave.store.state.value.connection == ConnState.CONNECTED && dave.connects.get() == 1)
        bob.store.send("after the quiet", daveId)
        // Nobody touched dave's app for a minute: it reads at the pace of its fetches.
        until("and still delivers, at an idle app's pace", seconds = idleWaitSeconds) { dave.contact(bobName)?.lastMessage?.text == "after the quiet" }
        check("with no connection of his own, raw or WebSocket", dave.opened.tcp.get() == 0 && dave.opened.wss.get() == 0)
        dave.choose(hide = false)
        until("choosing speed opens a connection over hqn/1") {
            dave.opened.tcp.get() == 1 && dave.store.state.value.connection == ConnState.CONNECTED
        }
        bob.store.send("to speed", daveId)
        until("and messages keep arriving") { dave.contact(bobName)?.lastMessage?.text == "to speed" }
        dave.choose(hide = true)
        until("choosing hide again closes it and connects through bodies") { dave.store.state.value.connection == ConnState.CONNECTED }
        bob.store.send("to hide again", daveId)
        until("where messages arrive too", seconds = idleWaitSeconds) { dave.contact(bobName)?.lastMessage?.text == "to hide again" }
        check("still on the one connection he opened in speed mode", dave.opened.tcp.get() == 1 && dave.opened.wss.get() == 0)
        println("\n✅ the Android app's store live over hqn/1, WSS and the hide carrier, and with the helper bot")
    }
}

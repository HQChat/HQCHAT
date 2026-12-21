// The Android app's own store (the core, its shell, ChatStore), live against
// the local e2e stack, as apps/apple/e2e/hqn-live does for Swift: two users
// sign up, connect over hqn/1 through noise-gw, befriend each other, exchange
// messages and read them; a third, whose raw TCP is refused, falls back to
// WSS; and each meets the helper bot, which runs the same core in another
// shell (Node). Only the vault is a software one: the Keystore needs a device.
//
// Not part of `test`: run by `:shared:liveTest` (apps/kotlin/e2e/run-live.sh),
// which services/server/test/scenarios/run-local.sh calls with the stack's
// environment (TEST_BASE_URL, TEST_MQTT_URL, TEST_HQN_HOST, TEST_BOT_USERNAME).

package hqchat.app.live

import hqchat.app.AppError
import hqchat.app.ChatStore
import hqchat.app.Contact
import hqchat.app.CoreShell
import hqchat.app.EngineReads
import hqchat.app.FileStore
import hqchat.app.OkHttpPerformer
import hqchat.app.PinPolicy
import hqchat.app.PlatformConnections
import hqchat.app.SoftwareVault
import hqchat.app.httpClient
import hqchat.core.Config
import hqchat.core.ConnState
import hqchat.core.Delivery
import hqchat.core.Device
import hqchat.core.Endpoint
import hqchat.core.Engine
import hqchat.core.NetworkInfo
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import java.net.URI
import java.nio.file.Files
import java.util.UUID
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
    private val botName = env["TEST_BOT_USERNAME"] ?: "helper"
    private val root = Files.createTempDirectory("hqchat-live-")
    private val users = mutableListOf<User>()

    private class Opened {
        val tcp = AtomicInteger()
        val wss = AtomicInteger()
    }

    private inner class User(val name: String, refuseTcp: Boolean) : AutoCloseable {
        val opened = Opened()
        private val id = UUID.randomUUID().toString()
        private val engine = Engine(Config(base, id, Device.ANDROID, emptyList()), SoftwareVault(), FileStore(root.resolve(id)))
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
                            platform.open(Endpoint.Wss(mqtt), events)
                        }
                    }
                },
                askToUnlock = { store.unlock(it); false },
                onEffect = { store.apply(it) },
            )
        val store = ChatStore(EngineReads(engine), { shell.perform(it.body) }, { true }, Silent)

        suspend fun start() {
            store.username = name
            store.createIdentity()
            shell.start(NetworkInfo(key = "live", expensive = false))
        }

        fun contact(username: String): Contact? = store.state.value.contacts.firstOrNull { it.username == username }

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
    ) = User(name, refuseTcp).also {
        users += it
        it.start()
    }

    private suspend fun until(
        label: String,
        seconds: Int = 20,
        condition: () -> Boolean,
    ) {
        repeat(seconds * 10) {
            if (condition()) return println("  ✓ $label")
            delay(100)
        }
        if (!condition()) fail("✗ $label")
        println("  ✓ $label")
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

        println("\nblocking")
        alice.store.block(carolId)
        until("a blocked friend is kept, read-only") { alice.contact(carolName)?.blocked == true }
        assertFailsWith<AppError> { alice.store.send("nope", carolId) }
        check("nothing is sent to a blocked friend", true)
        assertEquals(ConnState.CONNECTED, alice.store.state.value.connection)
        println("\n✅ the Android app's store live over hqn/1 and WSS, and with the helper bot")
    }
}

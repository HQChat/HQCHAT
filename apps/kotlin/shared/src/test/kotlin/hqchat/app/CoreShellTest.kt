// The shell around the real engine: what it does with each effect
// (CoreShellTests.swift's cases, and the timer and connection paths).

package hqchat.app

import hqchat.core.Config
import hqchat.core.Device
import hqchat.core.Effect
import hqchat.core.Engine
import hqchat.core.Header
import hqchat.core.Method
import hqchat.core.NetworkInfo
import hqchat.core.UnlockReason
import kotlinx.coroutines.runBlocking
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

class CoreShellTest {
    private val config = Config(serverUrl = "https://hqchat.test", profileId = "p", device = Device.ANDROID, hqnPins = emptyList())
    private val network = NetworkInfo(key = "wifi", expensive = false)
    private val shells = mutableListOf<CoreShell>()

    @AfterTest
    fun stop() = shells.forEach { it.close() }

    private fun shell(engine: Engine, http: FakeHttp, prompts: Prompts): CoreShell =
        CoreShell(
            engine = engine,
            baseUrl = "https://hqchat.test",
            http = http,
            connections = NoConnections,
            askToUnlock = { prompts.ask(it) },
            onEffect = {},
        ).also { shells += it }

    @Test
    fun anUploadsProgressReachesTheAppOnlyForAMessagesFile() {
        val engine = Engine(config, SoftwareVault(), MapStore())
        val asked = java.util.concurrent.CopyOnWriteArrayList<String>()
        val heard = java.util.concurrent.CopyOnWriteArrayList<Triple<String, Long, Long>>()
        // Takes every upload, says it is halfway, and answers 200.
        val media =
            object : MediaTransfer {
                override suspend fun upload(url: String, headers: List<Header>, key: String, sent: (Long, Long) -> Unit): UShort {
                    sent(5, 10)
                    asked += key
                    return 200u
                }

                override suspend fun download(url: String, maxBytes: ULong) = HttpAnswer(0u, ByteArray(0))
            }
        val shell =
            CoreShell(
                engine = engine,
                baseUrl = "https://hqchat.test",
                http = FakeHttp(),
                connections = NoConnections,
                media = media,
                askToUnlock = { false },
                onEffect = {},
                onUploadProgress = { msgId, sent, total -> heard += Triple(msgId, sent, total) },
            ).also { shells += it }
        runBlocking {
            shell.perform { _, _ ->
                listOf(
                    Effect.Upload(1u, "https://media.test/a", emptyList(), "media/aa/m1", "m1"),
                    // A file that is no message's: a report's.
                    Effect.Upload(2u, "https://media.test/b", emptyList(), "report/bb", null),
                )
            }
        }
        eventually("both uploads") { asked.size == 2 }
        assertEquals(listOf(Triple("m1", 5L, 10L)), heard.toList())
    }

    @Test
    fun signInGoesToTheHomeServerWithoutABearer() {
        val engine = Engine(config, SoftwareVault(), MapStore())
        engine.createIdentity(System.currentTimeMillis())
        val http = FakeHttp()
        shell(engine, http, Prompts(answer = true)).start(network)
        eventually("the sign-in request") { http.requests.isNotEmpty() }
        val first = http.requests.first()
        assertEquals(Method.POST, first.method)
        assertEquals("https://hqchat.test/auth/init", first.url)
        assertNull(first.bearer)
    }

    @Test
    fun aLockedProfileAsksForTheUnlockThenSignsIn() {
        val vault = SoftwareVault()
        val store = MapStore()
        Engine(config, vault, store).use { it.createIdentity(System.currentTimeMillis()) }
        val restarted = Engine(config, vault, store)
        val prompts = Prompts(answer = true)
        val http = FakeHttp()
        shell(restarted, http, prompts).start(network)
        eventually("the sign-in after the unlock") { http.requests.isNotEmpty() }
        assertEquals(listOf(UnlockReason.SIGN_IN), prompts.asked)
        assertEquals("https://hqchat.test/auth/init", http.requests.first().url)
    }

    @Test
    fun aRefusedPromptSendsNothing() {
        val vault = SoftwareVault()
        val store = MapStore()
        Engine(config, vault, store).use { it.createIdentity(System.currentTimeMillis()) }
        val restarted = Engine(config, vault, store)
        val prompts = Prompts(answer = false)
        val http = FakeHttp()
        shell(restarted, http, prompts).start(network)
        eventually("the prompt") { prompts.asked.isNotEmpty() }
        Thread.sleep(100)
        assertTrue(http.requests.isEmpty(), "nothing leaves before the user unlocks")
    }

    @Test
    fun anUnreachableServerIsRetriedAtTheEnginesTimer() {
        val engine = Engine(config, SoftwareVault(), MapStore())
        engine.createIdentity(System.currentTimeMillis())
        val http = FakeHttp(status = 0u)
        var now = 0L
        val shell =
            CoreShell(
                engine = engine,
                baseUrl = "https://hqchat.test",
                http = http,
                connections = NoConnections,
                clock = { now },
                askToUnlock = { true },
                onEffect = {},
            ).also { shells += it }
        shell.start(network)
        eventually("the first sign-in") { http.requests.isNotEmpty() }
        // The engine backs off and sets a timer; the shell wakes it then.
        now = 10 * 60 * 1000L
        shell.timerFired()
        eventually("a second sign-in") { http.requests.size >= 2 }
    }

    // ── Hide bodies ─────────────────────────────────────────────────────────

    private fun hideShell(carrier: BodyCarrier?, http: FakeHttp): CoreShell =
        CoreShell(
            engine = Engine(config.copy(hide = true), SoftwareVault(), MapStore()),
            baseUrl = "https://hqchat.test",
            http = http,
            connections = NoConnections,
            carrier = carrier,
            askToUnlock = { true },
            onEffect = {},
        ).also { shells += it }

    @Test
    fun aBodyTheEngineAsksForGoesToTheCarrierOnTheServersPath() {
        val carrier = FakeCarrier()
        val http = FakeHttp()
        val shell = hideShell(carrier, http)
        val body = ByteArray(16_384) { 9 }
        runBlocking { shell.perform { _, _ -> listOf(Effect.Carry(7u, "/sync", body, 75_000u)) } }
        eventually("the body at the carrier") { carrier.carried.size == 1 }
        val one = carrier.carried.single()
        assertEquals("https://hqchat.test/sync", one.url)
        assertContentEquals(body, one.body)
        assertEquals(75_000u, one.waitMs)
        // Never through the API's client, which adds what the API needs.
        assertTrue(http.requests.isEmpty())
    }

    @Test
    fun aShellWithNoCarrierOrAPathThatIsNoUrlPostsNothing() {
        val http = FakeHttp()
        val without = hideShell(null, http)
        runBlocking { without.perform { _, _ -> listOf(Effect.Carry(7u, "/sync", byteArrayOf(1), 1_000u)) } }
        val carrier = FakeCarrier()
        val with = hideShell(carrier, http)
        runBlocking { with.perform { _, _ -> listOf(Effect.Carry(8u, "/a path", byteArrayOf(1), 1_000u)) } }
        Thread.sleep(50)
        assertTrue(http.requests.isEmpty())
        assertTrue(carrier.carried.isEmpty())
    }

    @Test
    fun choosingAModeGoesThroughTheShellAndChoosingItAgainDoesNothing() {
        val shell = hideShell(FakeCarrier(), FakeHttp())
        runBlocking {
            assertTrue(shell.perform { engine, now -> engine.setMode(true, now) }.isEmpty())
            shell.perform { engine, now -> engine.setMode(false, now) }
            assertTrue(shell.perform { engine, now -> engine.setMode(false, now) }.isEmpty())
        }
    }
}

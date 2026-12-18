// The shell around the real engine: what it does with each effect
// (CoreShellTests.swift's cases, and the timer and connection paths).

package hqchat.app

import hqchat.core.Config
import hqchat.core.Device
import hqchat.core.Engine
import hqchat.core.Method
import hqchat.core.NetworkInfo
import hqchat.core.UnlockReason
import kotlin.test.AfterTest
import kotlin.test.Test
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
}

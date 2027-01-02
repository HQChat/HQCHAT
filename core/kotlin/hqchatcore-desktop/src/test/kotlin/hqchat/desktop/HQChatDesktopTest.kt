// The desktop core as the desktop app drives it: the vault set up and
// unlocked through its bindings, the core's engine on it, both from the one
// library hqchat_desktop. The same case as core/hqchat-desktop/tests/desktop.rs.

package hqchat.desktop

import hqchat.core.Config
import hqchat.core.CoreException
import hqchat.core.Device
import hqchat.core.Effect
import hqchat.core.Engine
import hqchat.core.Store
import hqchat.core.Tier
import java.nio.file.Files
import java.util.concurrent.ConcurrentHashMap
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class MapStore : Store {
    private val blobs = ConcurrentHashMap<String, ByteArray>()

    override fun get(key: String): ByteArray? = blobs[key]

    override fun put(key: String, value: ByteArray) {
        blobs[key] = value
    }

    override fun append(key: String, value: ByteArray) {
        blobs[key] = (blobs[key] ?: ByteArray(0)) + value
    }

    override fun delete(key: String) {
        blobs.remove(key)
    }

    override fun list(prefix: String): List<String> = blobs.keys.filter { it.startsWith(prefix) }.sorted()
}

class HQChatDesktopTest {
    private val pass = "correct horse battery"
    private val config = Config(serverUrl = "https://hqchat.test", profileId = "p", device = Device.LINUX, hqnPins = emptyList())

    @Test
    fun anIdentityLivesOnTheDesktopVaultAcrossRestarts() {
        val dir = Files.createTempDirectory("hqchat-desktop").toString()
        val store = MapStore()

        val vault = DesktopVault.openWithoutTpm(dir)
        val setup = vault.setup()
        assertEquals(Needs.PASSPHRASE, setup.needs)
        assertEquals(Tier.SOFTWARE, setup.tier)
        assertFalse(vault.isSetUp())
        assertEquals(Tier.SOFTWARE, vault.create(pass))
        Engine(config, vault.keyVault(), store).use { engine ->
            assertEquals(listOf<Effect>(Effect.TierChanged(Tier.SOFTWARE)), engine.createIdentity(System.currentTimeMillis()))
        }

        val again = DesktopVault.openWithoutTpm(dir)
        assertTrue(again.isSetUp())
        Engine(config, again.keyVault(), store).use { engine ->
            assertFailsWith<CoreException> { engine.unlock(0) }
            assertFailsWith<DesktopVaultException.WrongSecret> { again.unlock("wrong passphrase") }
            again.unlock(pass)
            assertEquals(listOf<Effect>(Effect.FriendsChanged), engine.unlock(0))
        }
        again.lock()
    }

    @Test
    fun theShellIsToldWhatFailed() {
        val dir = Files.createTempDirectory("hqchat-desktop").toString()
        val vault = DesktopVault.openWithoutTpm(dir)
        assertFailsWith<DesktopVaultException.WeakSecret> { vault.create("short") }
        assertFailsWith<DesktopVaultException.NotSetUp> { vault.unlock(pass) }
        vault.create(pass)
        assertFailsWith<DesktopVaultException.AlreadySetUp> { vault.create(pass) }
    }
}

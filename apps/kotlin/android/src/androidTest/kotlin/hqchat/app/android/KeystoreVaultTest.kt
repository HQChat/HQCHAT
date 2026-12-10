// The core's KeyVault on the Android Keystore, on a device: the key never
// leaves the Keystore, every agreement needs the user, the tier is where the
// key really lives, and the core seals and opens its state through it.
//
// A screen lock is set for each test (a key cannot be bound to a user without
// one) and the device is unlocked through the lock screen where a test needs
// the user: for a credential-gated key that is the user's authentication.

package hqchat.app.android

import android.app.KeyguardManager
import android.view.KeyEvent
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import hqchat.app.KeyProtection
import hqchat.core.Config
import hqchat.core.CoreException
import hqchat.core.Device
import hqchat.core.Effect
import hqchat.core.Engine
import hqchat.core.VaultException
import org.junit.After
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.security.KeyStore
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertTrue

@RunWith(AndroidJUnit4::class)
class KeystoreVaultTest {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val context = instrumentation.targetContext
    private val keystore = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
    private val vaults = mutableListOf<KeystoreVault>()

    private fun shell(command: String): String =
        instrumentation.uiAutomation.executeShellCommand(command).use { fd ->
            java.io.FileInputStream(fd.fileDescriptor).readBytes().decodeToString()
        }

    private fun vault(profile: String = "vault-test") = KeystoreVault(context, profile).also { vaults += it }

    /** Turns the screen off and waits until Android counts the device as locked. */
    private fun lockScreen() {
        val keyguard = context.getSystemService(KeyguardManager::class.java)
        shell("input keyevent ${KeyEvent.KEYCODE_SLEEP}")
        repeat(100) {
            if (keyguard.isDeviceLocked) return
            Thread.sleep(100)
        }
        check(keyguard.isDeviceLocked) { "the device did not lock" }
    }

    /** Locks the screen, then unlocks it with the PIN: the user's authentication. */
    private fun unlockWithPin() {
        if (shell("locksettings get-disabled").trim() == "true" || !context.getSystemService(KeyguardManager::class.java).isDeviceSecure) {
            shell("input keyevent ${KeyEvent.KEYCODE_WAKEUP}")
            shell("wm dismiss-keyguard")
            return
        }
        val keyguard = context.getSystemService(KeyguardManager::class.java)
        lockScreen()
        // The lock screen takes its time to come up and to take input: try a few times.
        repeat(4) {
            shell("input keyevent ${KeyEvent.KEYCODE_WAKEUP}")
            Thread.sleep(500)
            shell("wm dismiss-keyguard")
            Thread.sleep(1200)
            shell("input text $PIN")
            shell("input keyevent ${KeyEvent.KEYCODE_ENTER}")
            repeat(30) {
                if (!keyguard.isDeviceLocked) return
                Thread.sleep(100)
            }
        }
        check(!keyguard.isDeviceLocked) { "the lock screen did not open" }
    }

    @Before
    fun setScreenLock() {
        shell("locksettings set-pin $PIN")
        // Locked as soon as the screen goes off, so the tests need not wait for the timeout.
        shell("settings put secure lock_screen_lock_after_timeout 0")
        unlockWithPin()
    }

    @After
    fun clean() {
        vaults.forEach { it.destroy() }
        // Leave the device as it was: awake, unlocked, no screen lock.
        unlockWithPin()
        shell("locksettings clear --old $PIN")
    }

    @Test
    fun theKeyIsMadeInTheKeystoreAndOnlyItsPublicHalfComesOut() {
        val v = vault()
        v.create()
        assertTrue(keystore.containsAlias(v.alias))
        val public = v.devicePublicKey()
        assertEquals(65, public.size)
        assertEquals(4.toByte(), public[0], "an uncompressed P-256 point")
        assertFalse(keystore.getKey(v.alias, null).encoded != null, "the private key has no exportable bytes")
    }

    @Test
    fun creatingTwiceKeepsTheKey() {
        val v = vault()
        v.create()
        val first = v.devicePublicKey()
        v.create()
        assertContentEquals(first, v.devicePublicKey())
    }

    @Test
    fun anAgreementWithoutTheUserIsLocked() {
        val v = vault()
        v.create()
        lockScreen()
        assertFailsWith<VaultException.Locked> { v.agree(peerPublicKey()) }
        assertFailsWith<VaultException.Locked> { v.stateSecret() }
    }

    @Test
    fun theTierIsWhereTheKeyReallyLives() {
        val v = vault()
        v.create()
        val residence = v.residence()
        assertTrue(residence != KeyProtection.Residence.UNKNOWN, "the Keystore reports where the key is")
        assertEquals(KeyProtection.tier(v.gate(), residence), v.tier())
    }

    @Test
    fun theStateSecretIsStableForAProfileAndApartFromOthers() {
        vault("a").create()
        vault("b").create()
        val a = vault("a").stateSecret()
        assertEquals(32, a.size)
        assertContentEquals(a, vault("a").stateSecret(), "the same profile reads the same secret")
        assertFalse(a.contentEquals(vault("b").stateSecret()), "another profile has its own")
    }

    @Test
    fun thePromptOffersExactlyWhatTheKeyAccepts() {
        // A prompt that asks for less than the key needs is an unlock the user
        // completes while every agreement stays refused.
        val biometric = android.hardware.biometrics.BiometricManager.Authenticators.BIOMETRIC_STRONG
        val credential = android.hardware.biometrics.BiometricManager.Authenticators.DEVICE_CREDENTIAL
        assertEquals(biometric, KeystoreVault.promptAuthenticators(KeyProtection.Gate.BIOMETRIC))
        assertEquals(biometric or credential, KeystoreVault.promptAuthenticators(KeyProtection.Gate.CREDENTIAL))
        assertEquals(
            android.security.keystore.KeyProperties.AUTH_BIOMETRIC_STRONG,
            KeystoreVault.keyAuthenticators(KeyProtection.Gate.BIOMETRIC),
        )
        assertEquals(UnlockPrompt.reasonText(hqchat.core.UnlockReason.SIGN_IN).isNotBlank(), true)
    }

    @Test
    fun withoutAScreenLockNoKeyIsMade() {
        shell("locksettings clear --old $PIN")
        val refused = assertFailsWith<VaultException.Unavailable> { vault().create() }
        assertTrue(refused.reason.contains("screen lock"), refused.reason)
        shell("locksettings set-pin $PIN")
        unlockWithPin()
    }

    @Test
    fun destroyingTheVaultTakesItsKeysAndSecret() {
        val v = vault()
        v.create()
        v.destroy()
        assertFalse(keystore.containsAlias(v.alias))
        assertFailsWith<VaultException.Missing> { v.devicePublicKey() }
    }

    @Test
    fun theCoreSealsToTheKeystoreAndOpensOnlyOnceTheUserUnlocks() {
        val profile = "vault-engine-test"
        val root = AppPaths.profile(context, profile)
        val config = Config(serverUrl = "https://hqchat.test", profileId = profile, device = Device.ANDROID, hqnPins = emptyList())
        try {
            val v = vault(profile)
            Engine(config, v, hqchat.app.FileStore(root)).use { engine ->
                assertEquals(listOf<Effect>(Effect.TierChanged(v.tier())), engine.createIdentity())
            }
            Engine(config, vault(profile), hqchat.app.FileStore(root)).use { restarted ->
                lockScreen()
                assertFailsWith<CoreException.Locked> { restarted.unlock(0) }
                unlockWithPin()
                assertEquals(listOf<Effect>(Effect.FriendsChanged), restarted.unlock(0))
            }
        } finally {
            root.toFile().deleteRecursively()
        }
    }

    /** Another P-256 public key, uncompressed, as the core's ECIES sends one. */
    private fun peerPublicKey(): ByteArray {
        val pair =
            java.security.KeyPairGenerator.getInstance("EC").apply {
                initialize(java.security.spec.ECGenParameterSpec("secp256r1"))
            }.generateKeyPair()
        return KeystoreVault.uncompressed(pair.public as java.security.interfaces.ECPublicKey)
    }

    private companion object {
        const val PIN = "1357"
    }
}

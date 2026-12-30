// Making a profile on a device, through the real core and the real Keystore
// (HQChatUITests.testCreatingProfileEntersTheApp): it lands in the app, a
// restart opens it locked, a phone with no screen lock gets a reason and no
// half-made profile, and erasing the device takes every key and file.
// The server is unreachable on purpose: nothing here reaches production.

package hqchat.app.android

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import hqchat.app.AppError
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.security.KeyStore
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

@RunWith(AndroidJUnit4::class)
class OnboardingDeviceTest {
    private val app = InstrumentationRegistry.getInstrumentation().targetContext.applicationContext as HQChatApp
    private val models = mutableListOf<AppModel>()
    private val keystore = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }

    private fun model() = AppModel(app, UNREACHABLE, PREFS).also { models += it }

    @Before
    fun setScreenLock() = ScreenLock.set()

    @After
    fun clean() {
        models.lastOrNull()?.resetAllData()
        models.forEach { it.close() }
        ScreenLock.clear()
    }

    @Test
    fun creatingAProfileEntersTheApp() =
        runBlocking {
            val m = model()
            assertEquals(AppModel.Phase.Onboarding, m.phase.value)
            m.create("tester_1")
            val ready = assertIs<AppModel.Phase.Ready>(m.phase.value)
            val state = ready.session.store.state.value
            assertTrue(state.unlocked, "a new identity is open")
            assertTrue(Regex("[0-9a-f]{64}").matches(assertNotNull(state.myId)))
            val profile = assertNotNull(m.profiles.current())
            assertEquals("tester_1", profile.desiredUsername, "claimed at the first sign-in")
            assertEquals(state.myId, profile.clientId)
            assertTrue(m.account.value.protection.startsWith("Kept in"), m.account.value.protection)
        }

    @Test
    fun aRestartOpensTheSameProfileLocked() =
        runBlocking {
            val first = model()
            first.create("tester_2")
            val id = assertIs<AppModel.Phase.Ready>(first.phase.value).session.store.state.value.myId
            first.close()
            val again = model()
            val ready = assertIs<AppModel.Phase.Ready>(again.phase.value)
            assertFalse(ready.session.store.state.value.unlocked, "the keys wait for the user")
            // The core's id is sealed with the rest until the unlock; the profile remembers it.
            assertEquals(id, ready.session.profile.clientId)
        }

    @Test
    fun theModeIsKeptWithTheProfileAndUsedOnlyWhereTheBuildOffersIt() =
        runBlocking {
            fun offering() = AppModel(app, UNREACHABLE, PREFS, offersHide = true).also { models += it }
            val first = offering()
            first.create("tester_5")
            assertTrue(first.account.value.offersHide)
            assertFalse(first.account.value.hide, "a new profile is in speed mode")
            first.setHide(true)
            assertTrue(first.account.value.hide)
            assertTrue(assertIs<AppModel.Phase.Ready>(first.phase.value).session.hide, "the engine was told")
            assertTrue(assertNotNull(first.profiles.current()).hide)
            first.close()

            val again = offering()
            assertTrue(assertIs<AppModel.Phase.Ready>(again.phase.value).session.hide, "the engine starts in the mode the profile chose")
            assertTrue(again.account.value.hide)
            again.close()

            val plain = model()
            assertFalse(assertIs<AppModel.Phase.Ready>(plain.phase.value).session.hide, "a build without the switch runs in speed mode")
            assertFalse(plain.account.value.hide)
            plain.setHide(true)
            assertFalse(plain.account.value.hide)
            assertTrue(assertNotNull(plain.profiles.current()).hide, "and leaves the profile's choice as it was")
        }

    @Test
    fun aProfileMadeOnANetworkThatIsNotTrustedStartsInHideMode() =
        runBlocking {
            val m = AppModel(app, UNREACHABLE, PREFS, offersHide = true).also { models += it }
            m.create("tester_6", hide = true)
            assertTrue(assertIs<AppModel.Phase.Ready>(m.phase.value).session.hide, "its engine never ran in speed mode")
            assertTrue(assertNotNull(m.profiles.current()).hide)
            assertTrue(m.account.value.hide)
            m.resetAllData()

            val plain = model()
            plain.create("tester_7", hide = true)
            assertFalse(assertIs<AppModel.Phase.Ready>(plain.phase.value).session.hide, "a build without the choice makes it in speed mode")
            assertFalse(assertNotNull(plain.profiles.current()).hide)
        }

    @Test
    fun withoutAScreenLockNoProfileIsMadeAndNothingStays() =
        runBlocking {
            ScreenLock.clear()
            val m = model()
            val e = assertFailsWith<AppError> { m.create("tester_3") }
            assertTrue(e.message.contains("screen lock", ignoreCase = true), e.message)
            assertEquals(emptyList(), m.profiles.all())
            assertEquals(AppModel.Phase.Onboarding, m.phase.value)
            ScreenLock.set()
        }

    @Test
    fun erasingTheDeviceTakesEveryKeyAndFile() =
        runBlocking {
            val m = model()
            m.create("tester_4")
            val profile = assertNotNull(m.profiles.current())
            val vault = KeystoreVault(app, profile.id)
            assertTrue(keystore.containsAlias(vault.alias))
            m.resetAllData()
            assertFalse(keystore.containsAlias(vault.alias))
            assertFalse(AppPaths.vault(app, profile.id).toFile().exists())
            assertFalse(app.noBackupFilesDir.resolve("profiles/${profile.id}").exists())
            assertEquals(emptyList(), m.profiles.all())
            assertEquals(AppModel.Phase.Onboarding, m.phase.value)
        }

    private companion object {
        const val UNREACHABLE = "https://127.0.0.1:9"
        const val PREFS = "profiles-test"
    }
}

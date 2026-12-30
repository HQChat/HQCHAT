// The profiles on this device: an identity on a home server each, one open
// at a time, kept in the app's private preferences.

package hqchat.app

import kotlin.test.assertFalse
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

class ProfilesTest {
    private class Memory : Profiles.Storage {
        val values = mutableMapOf<String, String>()

        override fun read(key: String): String? = values[key]

        override fun write(key: String, value: String?) {
            if (value == null) values.remove(key) else values[key] = value
        }
    }

    @Test
    fun aNewProfileIsCurrentAndWantsItsUsername() {
        val profiles = Profiles(Memory())
        assertNull(profiles.current())
        val alice = profiles.create("alice")
        assertEquals(alice, profiles.current())
        assertEquals("alice", alice.desiredUsername)
        assertTrue(alice.id.matches(Regex("[0-9a-f-]{36}")))
    }

    @Test
    fun profilesSurviveARestartAndSwitch() {
        val memory = Memory()
        val a = Profiles(memory).create("alice")
        val b = Profiles(memory).create("bob")
        val again = Profiles(memory)
        assertEquals(listOf(a, b), again.all())
        assertEquals(b, again.current())
        again.select(a.id)
        assertEquals(a, Profiles(memory).current())
    }

    @Test
    fun aClaimedUsernameIsRecordedAndNoLongerWanted() {
        val memory = Memory()
        val profiles = Profiles(memory)
        val p = profiles.create("alice")
        profiles.update(p.copy(username = "alice", desiredUsername = null, clientId = "c".repeat(64)))
        val reread = Profiles(memory).current()!!
        assertEquals("alice", reread.username)
        assertNull(reread.desiredUsername)
        assertEquals("c".repeat(64), reread.clientId)
    }

    @Test
    fun removingTheCurrentProfileOpensAnotherOrNone() {
        val profiles = Profiles(Memory())
        val a = profiles.create("alice")
        val b = profiles.create("bob")
        profiles.remove(b.id)
        assertEquals(a, profiles.current())
        profiles.remove(a.id)
        assertNull(profiles.current())
        assertEquals(emptyList(), profiles.all())
    }

    @Test
    fun theModeAProfileChoseIsKeptWithIt() {
        val memory = Memory()
        val profiles = Profiles(memory)
        val p = profiles.create("alice")
        assertFalse(p.hide, "a new profile is in speed mode")
        profiles.update(p.copy(hide = true))
        assertTrue(Profiles(memory).current()!!.hide)
        profiles.update(p.copy(hide = false))
        assertFalse(Profiles(memory).current()!!.hide)
    }

    @Test
    fun aProfileStoredBeforeTheModeWasKeptIsInSpeedMode() {
        val memory = Memory()
        val id = "123e4567-e89b-42d3-a456-426614174000"
        memory.values["profiles"] = "$id\talice\t\t"
        memory.values["current"] = id
        assertEquals(Profile(id, username = "alice"), Profiles(memory).current())
    }

    @Test
    fun aModeThatIsNeitherDropsItsEntry() {
        val memory = Memory()
        val id = "123e4567-e89b-42d3-a456-426614174000"
        memory.values["profiles"] = "$id\talice\t\t\tsecret\n$id\talice\t\t\t\thide"
        assertEquals(emptyList(), Profiles(memory).all())
    }

    @Test
    fun aDamagedEntryIsDroppedNotThrown() {
        val memory = Memory()
        memory.values["profiles"] = "not\ta\tprofile\nok"
        assertEquals(emptyList(), Profiles(memory).all())
    }
}

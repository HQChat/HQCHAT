// A username is required: a profile claims the one asked for at onboarding at
// its first sign-in, and one the server will never give sends the user back
// to pick another before anything else.

package hqchat.app

import hqchat.core.Action
import kotlinx.coroutines.runBlocking
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class UsernameClaimTest {
    private class Memory : Profiles.Storage {
        val values = mutableMapOf<String, String>()

        override fun read(key: String): String? = values[key]

        override fun write(key: String, value: String?) {
            if (value == null) values.remove(key) else values[key] = value
        }
    }

    /** A server that answers every claim with [failure], or accepts it. */
    private class Server(var failure: AppError? = null) {
        val asked = mutableListOf<String>()

        suspend fun claim(name: String) {
            asked += name
            failure?.let { throw it }
        }
    }

    private fun refusal(code: String, status: Int = 400) = AppError.of(Action.SET_USERNAME, status.toUShort(), code)

    private val profiles = Profiles(Memory())
    private val server = Server()
    private val claim = UsernameClaim(profiles, server::claim)

    private fun profile(id: String) = profiles.all().first { it.id == id }

    @Test
    fun aProfileNeedsAUsernameOnlyWhenNoneIsConfirmedOrWaiting() {
        val p = profiles.create("alice")
        assertFalse(p.needsUsername, "the one asked for is still to be claimed")
        assertFalse(p.copy(username = "alice", desiredUsername = null).needsUsername)
        assertTrue(p.copy(desiredUsername = null).needsUsername)
    }

    @Test
    fun theUsernameAskedForIsClaimedAtSignIn() = runBlocking {
        val p = profiles.create("alice")
        assertNull(claim.atSignIn(p.id))
        assertEquals(listOf("alice"), server.asked)
        assertEquals("alice", profile(p.id).username)
        assertNull(profile(p.id).desiredUsername)
        // Nothing left to claim at the next sign-in.
        assertNull(claim.atSignIn(p.id))
        assertEquals(listOf("alice"), server.asked)
    }

    @Test
    fun aNameTheServerWillNeverGiveLeavesTheProfileNeedingOne() = runBlocking {
        for (code in listOf("USERNAME_TAKEN", "USERNAME_RESERVED", "INVALID_USERNAME")) {
            val p = profiles.create("alice")
            server.failure = refusal(code, if (code == "USERNAME_TAKEN") 409 else 400)
            assertEquals("alice", claim.atSignIn(p.id), code)
            assertTrue(profile(p.id).needsUsername, code)
        }
    }

    @Test
    fun aFailureThatMayPassKeepsTheClaimForTheNextSignIn() = runBlocking {
        val p = profiles.create("alice")
        for (failure in listOf(AppError.unreachable, AppError.noAnswer, refusal("", 500), refusal("RATE_LIMITED", 429))) {
            server.failure = failure
            assertNull(claim.atSignIn(p.id), failure.message)
            assertEquals("alice", profile(p.id).desiredUsername, failure.message)
        }
        server.failure = null
        assertNull(claim.atSignIn(p.id))
        assertEquals("alice", profile(p.id).username)
    }

    @Test
    fun theUsersPickIsRecordedOnceTheServerGivesIt() = runBlocking {
        val p = profiles.create("alice")
        server.failure = refusal("USERNAME_TAKEN", 409)
        claim.atSignIn(p.id)

        val taken = assertFailsWith<AppError> { claim.choose(p.id, "bob") }
        assertTrue(taken.isUsernameRefused)
        assertTrue(profile(p.id).needsUsername, "a refused pick changes nothing")

        server.failure = null
        claim.choose(p.id, "carol")
        assertEquals("carol", profile(p.id).username)
        assertFalse(profile(p.id).needsUsername)
    }

    @Test
    fun aUsernameTheServerNoLongerKnowsIsAskedForAgain() = runBlocking {
        val p = profiles.create("alice")
        claim.atSignIn(p.id)
        claim.lost(p.id)
        assertTrue(profile(p.id).needsUsername)
    }
}

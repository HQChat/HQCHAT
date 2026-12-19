// What the user reads when something fails (ChatStore.appError's table):
// words, never a status code alone, never an exception's name.

package hqchat.app

import hqchat.core.Action
import hqchat.core.CoreException
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class AppErrorTest {
    @Test
    fun anUnreachableServerIsANetworkError() {
        assertEquals(AppError.Kind.NETWORK, AppError.of(Action.INVITE, 0u.toUShort(), "").kind)
    }

    @Test
    fun theServersCodesBecomeWords() {
        val table =
            mapOf(
                "USER_NOT_FOUND" to "No account with that username.",
                "NOT_FOUND" to "No account with that username.",
                "USERNAME_TAKEN" to "That username is already taken. Try another.",
                "ALREADY_FRIENDS" to "You're already connected.",
                "SELF_INVITE" to "You can't invite yourself.",
                "FRIEND_LIMIT" to "The contact limit has been reached.",
                "NOT_FRIENDS" to "You're not connected with that person.",
                "RATE_LIMITED" to "Too many requests. Wait a moment and try again.",
                "LOCKED" to "Unlock HQChat to do that.",
                "NOT_REPORTABLE" to "Only a message they sent can be reported.",
            )
        for ((code, words) in table) {
            val e = AppError.of(Action.INVITE, 400u, code)
            assertEquals(words, e.message, code)
            assertEquals(code, e.code)
        }
        assertEquals("The server refused that (500).", AppError.of(Action.INVITE, 500u, "").message)
    }

    @Test
    fun theCoresRefusalsBecomeWords() {
        assertEquals("Nothing can be sent to this contact.", AppError.of(CoreException.NotAFriend()).message)
        assertEquals("They haven't finished setting up yet. Try again in a moment.", AppError.of(CoreException.NoPrekeys()).message)
        assertEquals(AppError.Kind.LOCKED, AppError.of(CoreException.Locked()).kind)
        val other = AppError.of(CoreException.Protocol("bad frame"))
        assertFalse(other.message.contains("Exception"), other.message)
    }

    @Test
    fun aTakenUsernameIsKnownByItsCode() {
        assertTrue(AppError.of(Action.SET_USERNAME, 409u, "USERNAME_TAKEN").isUsernameTaken)
        assertFalse(AppError.of(Action.SET_USERNAME, 0u, "").isUsernameTaken)
    }
}

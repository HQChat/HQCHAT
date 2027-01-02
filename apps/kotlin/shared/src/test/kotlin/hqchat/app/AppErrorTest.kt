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
                "LOCKED" to "Unlock Frncaa to do that.",
                "NOT_REPORTABLE" to "Only a message they sent can be reported.",
            )
        for ((code, words) in table) {
            val e = AppError.of(Action.INVITE, 400u, code)
            assertEquals(words, e.message, code)
            assertEquals(code, e.code)
        }
    }

    @Test
    fun aRefusalNobodyWroteWordsForIsNeverShownAsItCame() {
        val cases =
            listOf(
                Triple(400, "INVALID_FIELD", "That couldn't be done. Try again."),
                Triple(400, "", "That couldn't be done. Try again."),
                Triple(429, "", "Too many requests. Wait a moment and try again."),
                Triple(500, "", "The server had a problem. Try again in a moment."),
                Triple(503, "INTERNAL", "The server had a problem. Try again in a moment."),
            )
        for ((status, code, words) in cases) {
            val e = AppError.of(Action.REPORT, status.toUShort(), code)
            assertEquals(words, e.message, "$status $code")
            assertFalse(e.message.any { it.isDigit() || it == '_' }, e.message)
        }
    }

    @Test
    fun aCodeOnAGroupReadsAsTheGroups() {
        assertEquals("That group is no longer there.", AppError.of(Action.GROUP_ACCEPT, 404u, "NOT_FOUND").message)
        assertEquals("Only a contact of yours can be invited.", AppError.of(Action.GROUP_INVITE, 403u, "NOT_FRIENDS").message)
    }

    @Test
    fun theWordsKeptInTheAppAreTheCores() {
        assertEquals(hqchat.core.failureWords(Action.INVITE, 0u, ""), AppError.unreachable.message)
        assertEquals(hqchat.core.noAnswerWords(), AppError.noAnswer.message)
        assertEquals(hqchat.core.failureWords(Action.INVITE, 0u, "LOCKED"), AppError.locked.message)
        assertEquals(hqchat.core.failureWords(Action.INVITE, 400u, ""), AppError.notDone.message)
    }

    @Test
    fun whateverIsThrownIsShownInWords() {
        val refused = AppError.of(Action.INVITE, 404u, "USER_NOT_FOUND")
        assertEquals("No account with that username.", (refused as Throwable).words())
        // An exception with no message, or with one that is not for a person.
        assertEquals("That couldn't be done. Try again.", IllegalStateException().words())
        assertEquals("That couldn't be done. Try again.", java.io.IOException("ECONNRESET at line 4").words())
    }

    @Test
    fun theCoresRefusalsBecomeWords() {
        assertEquals("Nothing can be sent to this contact.", AppError.of(CoreException.NotAFriend()).message)
        assertEquals("They haven't finished setting up yet. Try again in a moment.", AppError.of(CoreException.NoPrekeys()).message)
        assertEquals(AppError.Kind.LOCKED, AppError.of(CoreException.Locked()).kind)
        // The core's own reason goes to the log, not to the person.
        for (e in listOf(CoreException.Protocol("bad frame"), CoreException.Store("EIO"), CoreException.State("x"))) {
            val said = AppError.of(e)
            assertFalse(said.message.contains("Exception") || said.message.contains(":"), said.message)
            assertEquals(e, said.cause)
        }
        // The vault is the app's: its reason is written for the person, who may be able to act on it.
        assertEquals("The device key couldn't be used: set a screen lock", AppError.of(CoreException.Vault("set a screen lock")).message)
    }

    @Test
    fun aUsernameTheServerWillNeverGiveIsKnownByItsCode() {
        assertTrue(AppError.of(Action.SET_USERNAME, 409u, "USERNAME_TAKEN").isUsernameRefused)
        assertTrue(AppError.of(Action.SET_USERNAME, 400u, "USERNAME_RESERVED").isUsernameRefused)
        assertTrue(AppError.of(Action.SET_USERNAME, 400u, "INVALID_USERNAME").isUsernameRefused)
        assertFalse(AppError.of(Action.SET_USERNAME, 0u, "").isUsernameRefused)
        assertFalse(AppError.of(Action.SET_USERNAME, 429u, "RATE_LIMITED").isUsernameRefused)
    }

    @Test
    fun theUsernameRefusalsAreSaidInWords() {
        assertEquals("That username is reserved. Try another.", AppError.of(Action.SET_USERNAME, 400u, "USERNAME_RESERVED").message)
        assertEquals("That username isn't allowed. Try another.", AppError.of(Action.SET_USERNAME, 400u, "INVALID_USERNAME").message)
        val required = AppError.of(Action.INVITE, 403u, "USERNAME_REQUIRED")
        assertEquals("Choose a username first.", required.message)
        assertTrue(required.isUsernameRequired)
    }
}

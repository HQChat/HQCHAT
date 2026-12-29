// The only input filter on this client (PureHelpersTests.swift's username
// cases): what a user may claim, and what is sent.

package hqchat.app

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class UsernameRuleTest {
    @Test
    fun ordinaryHandlesAtTheBoundsAreAccepted() {
        assertTrue(UsernameRule.isValid("alice"))
        assertTrue(UsernameRule.isValid("a_1"))
        assertTrue(UsernameRule.isValid("a".repeat(32)))
    }

    @Test
    fun outOfBoundsEmptyOrBlankIsRefused() {
        assertFalse(UsernameRule.isValid("a".repeat(33)))
        assertFalse(UsernameRule.isValid("ab"))
        assertFalse(UsernameRule.isValid(""))
        assertFalse(UsernameRule.isValid("   "))
    }

    @Test
    fun sanitizingKeepsOnlyWhatIsAllowedAndCaps() {
        for (hostile in listOf("al ice", "bob;drop", "<script>", "a\u0000b", "ali​ce")) {
            val clean = UsernameRule.sanitized(hostile)
            assertTrue(clean.all { it.isLetterOrDigit() && it.code < 128 || it == '_' }, clean)
        }
        assertEquals(32, UsernameRule.sanitized("a".repeat(100)).length)
    }

    @Test
    fun lookalikesAndReservedNamesAreRefusedInAnyCase() {
        for (confusable in listOf("аlice", "alicе", "ａlice")) assertFalse(UsernameRule.isValid(confusable), confusable)
        for (name in listOf("admin", "ADMIN", "AdMiN", "helper", "HQChat", "frnca", "frncaa", "Frncaa")) assertFalse(UsernameRule.isValid(name), name)
        assertTrue(UsernameRule.RESERVED.all { it == it.lowercase() })
    }

    @Test
    fun caseIsKeptAndWhitespaceTrimmed() {
        assertEquals("AlIcE", UsernameRule.normalized("AlIcE"))
        assertEquals("alice", UsernameRule.normalized("  alice  "))
    }

    @Test
    fun everyRefusalSaysWhy() {
        assertEquals("pick a username", UsernameRule.rejectionReason(""))
        assertEquals("at least 3 characters", UsernameRule.rejectionReason("ab"))
        assertEquals("at most 32 characters", UsernameRule.rejectionReason("a".repeat(33)))
        assertEquals("letters, numbers and _ only", UsernameRule.rejectionReason("a-b"))
        assertEquals("that username is reserved", UsernameRule.rejectionReason("root"))
        assertNull(UsernameRule.rejectionReason("alice"))
    }
}

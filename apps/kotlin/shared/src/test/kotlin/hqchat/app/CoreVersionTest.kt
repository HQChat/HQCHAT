// The app runs only on the core it was built for: the bindings and the
// library are generated together, and a library from another build would
// marshal every call wrongly.

package hqchat.app

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertIs

class CoreVersionTest {
    @Test
    fun theCoreThisBuildLinksIsAccepted() {
        assertEquals(CoreVersion.Compatible, CoreVersion.check())
    }

    @Test
    fun aCoreWithAnotherApiVersionIsRefused() {
        val refused = assertIs<CoreVersion.Mismatch>(CoreVersion.check(found = CoreVersion.EXPECTED + 1u))
        assertEquals(CoreVersion.EXPECTED, refused.expected)
        assertEquals(CoreVersion.EXPECTED + 1u, refused.found)
    }

    @Test
    fun aCoreThatDoesNotLoadIsRefused() {
        val refused = assertIs<CoreVersion.Unloadable>(CoreVersion.check { throw UnsatisfiedLinkError("no hqchat_ffi") })
        assertEquals("no hqchat_ffi", refused.reason)
    }
}

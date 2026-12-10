// Android push: the FCM token the app registers, when it registers it, and
// what a wake shows (nothing from the payload, ever: the server's wake is
// content-free, and a payload is data a compromised relay could fill).

package hqchat.app

import hqchat.core.PushToken
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class PushTest {
    private val token = "c" + "A1_b2:c3-".repeat(20)

    @Test
    fun aWellFormedFcmTokenIsRegisteredAsIs() {
        assertEquals(PushToken.Fcm(token), Push.fcmToken(token))
    }

    @Test
    fun aTokenTheServerWouldRefuseIsNeverSent() {
        // The server's rule (POST /push/token): 100 to 4096 of [A-Za-z0-9_:-].
        assertNull(Push.fcmToken("a".repeat(99)))
        assertNull(Push.fcmToken("a".repeat(4097)))
        assertNull(Push.fcmToken("a".repeat(150) + " "))
        assertNull(Push.fcmToken("a".repeat(150) + "/"))
        assertEquals(PushToken.Fcm("a".repeat(100)), Push.fcmToken("a".repeat(100)))
    }

    @Test
    fun aTokenIsRegisteredWhenNewOrChangedAndAfterEverySignIn() {
        val registry = Push.Registry()
        assertTrue(registry.shouldRegister(token), "a first token")
        registry.registered(token)
        assertFalse(registry.shouldRegister(token), "the same token again")
        assertTrue(registry.shouldRegister(token + "x"), "a rotated token")
        registry.signedIn()
        assertTrue(registry.shouldRegister(token), "a new session registers again")
    }

    @Test
    fun aWakeShowsTheSameWordsWhateverItCarries() {
        val plain = Push.wakeNotice(emptyMap())
        val stuffed = Push.wakeNotice(mapOf("title" to "Alice", "body" to "meet at 6", "text" to "secret"))
        assertEquals(plain, stuffed)
        assertEquals("New message", plain.title)
        assertEquals("You have a new message", plain.body)
        assertEquals("new-message", plain.tag, "wakes replace each other, as the server's collapse key")
        for (word in listOf("Alice", "meet", "secret")) {
            assertFalse(plain.title.contains(word) || plain.body.contains(word))
        }
    }
}

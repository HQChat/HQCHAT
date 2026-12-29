// The official deployment's constants, as the Apple app ships them
// (Deployment.swift): one server, the legal pages on the site, the pins.

package hqchat.app

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class DeploymentTest {
    @Test
    fun theDefaultsAreTheAppleApps() {
        assertEquals("https://api.hqchat.app", Deployment.SERVER_URL)
        assertEquals("https://hqchat.app/privacy", Deployment.PRIVACY_URL)
        assertEquals("https://hqchat.app/terms", Deployment.TERMS_URL)
        assertEquals("https://hqchat.app/eula", Deployment.EULA_URL)
        assertEquals("https://hqchat.app/support", Deployment.SUPPORT_URL)
    }

    @Test
    fun theShippedPinsParse() {
        // A pin list that does not parse would refuse every connection of every install.
        assertTrue(PinPolicy.parse(Deployment.PINNED_SPKI_SHA256) != PinPolicy.Misconfigured)
    }

    @Test
    fun hideModeIsNotOfferedWhileItsShapeIsUnchecked() {
        // Turning it on shows the switch in every install: a change made on purpose, with this line.
        assertFalse(Deployment.OFFERS_HIDE)
    }

    @Test
    fun theHelperIsKnownWhateverTheCase() {
        val bot = Deployment.HELPER_IDS.first()
        assertTrue(Deployment.isHelper(bot))
        assertTrue(Deployment.isHelper(bot.uppercase()))
        assertFalse(Deployment.isHelper("a".repeat(64)))
    }
}

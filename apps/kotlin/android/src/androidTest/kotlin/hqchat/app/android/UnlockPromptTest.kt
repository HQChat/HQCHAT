// The unlock prompt, built by the system as the app builds it, for each gate a
// device key can have. A phone with a fingerprint or face makes a key only a
// biometric opens; Android refuses to build a biometric-only prompt without a
// cancel button, and the preview build crashed at every launch on such phones.

package hqchat.app.android

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import hqchat.app.KeyProtection
import hqchat.core.UnlockReason
import org.junit.Test
import org.junit.runner.RunWith
import kotlin.test.assertEquals

@RunWith(AndroidJUnit4::class)
class UnlockPromptTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext

    @Test
    fun aBiometricOnlyKeyGetsAPromptWithACancelButton() {
        val prompt = UnlockPrompt.prompt(context, UnlockReason.READ, KeyProtection.Gate.BIOMETRIC) {}
        assertEquals("cancel", prompt.negativeButtonText?.toString())
    }

    @Test
    fun aKeyTheScreenLockAlsoOpensGetsThePinInsteadOfACancelButton() {
        val prompt = UnlockPrompt.prompt(context, UnlockReason.READ, KeyProtection.Gate.CREDENTIAL) {}
        assertEquals(null, prompt.negativeButtonText)
    }

    @Test
    fun everyReasonBuildsForEveryGate() {
        for (gate in KeyProtection.Gate.entries) {
            for (reason in UnlockReason.entries) UnlockPrompt.prompt(context, reason, gate) {}
        }
    }
}

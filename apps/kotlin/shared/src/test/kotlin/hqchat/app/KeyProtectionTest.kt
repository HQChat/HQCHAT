// What protects the device key, and what the core is told about it
// (KeyProtectionTierTests.swift, for the Android Keystore): the device's
// screen lock gives the gate, where the key really lives gives the tier.
// Small and pure on purpose: a gate silently becoming another gate fails
// quietly in the app, as a key that never opens.

package hqchat.app

import hqchat.app.KeyProtection.Gate
import hqchat.app.KeyProtection.Lock
import hqchat.app.KeyProtection.Residence
import hqchat.core.Tier
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class KeyProtectionTest {
    @Test
    fun aBiometricLockoutIsNoReasonToDowngrade() {
        // Transient: the user walks out of it with their PIN. Mapping it to a
        // gate would leave someone with working biometrics a weaker key for good.
        assertNull(Lock.BIOMETRIC_LOCKOUT.gate)
        assertTrue(Lock.BIOMETRIC_LOCKOUT.isTransient)
    }

    @Test
    fun noScreenLockGivesNoGate() {
        // Android cannot bind a key to a user who has no screen lock.
        assertNull(Lock.NONE.gate)
        assertFalse(Lock.NONE.isTransient)
    }

    @Test
    fun theLockGivesTheGate() {
        assertEquals(Gate.BIOMETRIC, Lock.BIOMETRIC.gate)
        assertEquals(Gate.CREDENTIAL, Lock.CREDENTIAL_ONLY.gate)
    }

    @Test
    fun onlyABiometricDeviceOffersAStepDown() {
        assertTrue(Lock.BIOMETRIC.offersWeakerAlternative)
        for (lock in listOf(Lock.CREDENTIAL_ONLY, Lock.BIOMETRIC_LOCKOUT, Lock.NONE)) {
            assertFalse(lock.offersWeakerAlternative, "$lock")
        }
    }

    @Test
    fun hardwareKeysGetTheirGatesTier() {
        for (residence in listOf(Residence.STRONGBOX, Residence.TEE)) {
            assertEquals(Tier.HARDWARE, KeyProtection.tier(Gate.BIOMETRIC, residence))
            assertEquals(Tier.HARDWARE_PASSCODE, KeyProtection.tier(Gate.CREDENTIAL, residence))
        }
    }

    @Test
    fun aKeyThatLivesInSoftwareIsTheSoftwareTierWhateverItsGate() {
        // An emulator, or a device whose Keystore has no secure hardware: warned, not hidden.
        for (gate in Gate.entries) {
            assertEquals(Tier.SOFTWARE, KeyProtection.tier(gate, Residence.SOFTWARE))
            assertEquals(Tier.SOFTWARE, KeyProtection.tier(gate, Residence.UNKNOWN))
        }
    }

    @Test
    fun strongBoxIsTriedFirst() {
        assertEquals(listOf(Residence.STRONGBOX, Residence.TEE), KeyProtection.ATTEMPTS)
    }

    @Test
    fun theReducedTierOrdersBelowTheStrongOne() {
        assertTrue(KeyProtection.rank(Tier.SOFTWARE) < KeyProtection.rank(Tier.HARDWARE_PASSCODE))
        assertTrue(KeyProtection.rank(Tier.HARDWARE_PASSCODE) < KeyProtection.rank(Tier.HARDWARE))
    }

    @Test
    fun everyRefusableLockSaysWhatIsWrongAndWhatToDo() {
        for (lock in listOf(Lock.BIOMETRIC_LOCKOUT, Lock.NONE)) {
            assertTrue(lock.headline.isNotBlank() && lock.remedy.isNotBlank(), "$lock")
        }
    }
}

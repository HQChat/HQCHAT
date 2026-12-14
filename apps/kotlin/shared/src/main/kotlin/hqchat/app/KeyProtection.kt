package hqchat.app

import hqchat.core.Tier

/**
 * What protects the device key on Android, and the tier the core is told
 * (the Apple app's DeviceAuthCapability and KeyProtectionTier): the screen
 * lock gives the [Gate], where the Keystore really put the key gives the
 * [Residence], and the two give the [Tier].
 */
object KeyProtection {
    /** What the user must do for each use of the key. */
    enum class Gate {
        /** A Class 3 (strong) biometric; a new enrolment invalidates the key. */
        BIOMETRIC,

        /** The screen lock's PIN, pattern or password, or a biometric. */
        CREDENTIAL,
    }

    /** Where the Keystore keeps the key (KeyInfo.securityLevel). */
    enum class Residence { STRONGBOX, TEE, SOFTWARE, UNKNOWN }

    /** The device's screen lock, as BiometricManager and KeyguardManager report it. */
    enum class Lock(val headline: String, val remedy: String) {
        BIOMETRIC("", ""),
        CREDENTIAL_ONLY("", ""),

        /** Too many failed biometric tries: passes once the user unlocks with their PIN. */
        BIOMETRIC_LOCKOUT(
            "Biometrics are locked for now",
            "Unlock your phone with its PIN, pattern or password, then try again.",
        ),

        /** No screen lock at all: Android cannot bind a key to the user. */
        NONE(
            "Your phone has no screen lock",
            "Set a PIN, pattern or password in Settings › Security, then come back.",
        ),
        ;

        /** The gate a new key gets; none while locked out or with no screen lock. */
        val gate: Gate?
            get() =
                when (this) {
                    BIOMETRIC -> Gate.BIOMETRIC
                    CREDENTIAL_ONLY -> Gate.CREDENTIAL
                    BIOMETRIC_LOCKOUT, NONE -> null
                }

        val isTransient: Boolean get() = this == BIOMETRIC_LOCKOUT

        /** Only a device with working biometrics has a weaker gate to offer. */
        val offersWeakerAlternative: Boolean get() = this == BIOMETRIC
    }

    /** StrongBox first, then the TEE; the Keystore decides when neither is there. */
    val ATTEMPTS: List<Residence> = listOf(Residence.STRONGBOX, Residence.TEE)

    fun tier(gate: Gate, residence: Residence): Tier =
        when (residence) {
            Residence.STRONGBOX, Residence.TEE ->
                when (gate) {
                    Gate.BIOMETRIC -> Tier.HARDWARE
                    Gate.CREDENTIAL -> Tier.HARDWARE_PASSCODE
                }
            Residence.SOFTWARE, Residence.UNKNOWN -> Tier.SOFTWARE
        }

    /** Tiers in order of strength, for "never below what this profile had". */
    fun rank(tier: Tier): Int =
        when (tier) {
            Tier.SOFTWARE -> 0
            Tier.HARDWARE_PASSCODE -> 1
            Tier.HARDWARE -> 2
        }
}

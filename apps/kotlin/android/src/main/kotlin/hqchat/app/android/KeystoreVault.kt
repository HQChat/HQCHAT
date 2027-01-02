package hqchat.app.android

import android.app.KeyguardManager
import android.content.Context
import android.hardware.biometrics.BiometricManager
import android.hardware.biometrics.BiometricManager.Authenticators
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyInfo
import android.security.keystore.KeyPermanentlyInvalidatedException
import android.security.keystore.KeyProperties
import android.security.keystore.StrongBoxUnavailableException
import android.security.keystore.UserNotAuthenticatedException
import android.util.Log
import hqchat.app.KeyProtection
import hqchat.app.KeyProtection.Gate
import hqchat.app.KeyProtection.Lock
import hqchat.app.KeyProtection.Residence
import hqchat.core.KeyVault
import hqchat.core.Tier
import hqchat.core.VaultException
import java.io.File
import java.io.IOException
import java.math.BigInteger
import java.security.GeneralSecurityException
import java.security.KeyFactory
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.PrivateKey
import java.security.ProviderException
import java.security.SecureRandom
import java.security.interfaces.ECPublicKey
import java.security.spec.ECGenParameterSpec
import java.security.spec.ECPoint
import java.security.spec.ECPublicKeySpec
import javax.crypto.Cipher
import javax.crypto.KeyAgreement
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * The core's [KeyVault] on the Android Keystore: a P-256 key that never leaves
 * it (StrongBox where the device has one, else the TEE), usable for ECDH only
 * after the user authenticated, for [UNLOCK_WINDOW_S] seconds.
 *
 * The core does its own ECIES; all it asks of the vault is the public half,
 * which needs no user, and the agreement, which does. Beside the key, the
 * state secret: 32 random bytes the core joins to the ECDH secret when it
 * seals its state, kept in the profile's no-backup directory under an AES key
 * of the same Keystore, so what is stored does not rest on P-256 alone.
 */
class KeystoreVault(
    private val context: Context,
    profileId: String,
    private val lock: () -> Lock = { currentLock(context) },
) : KeyVault {
    val alias = "hqchat.device.$profileId"
    private val secretAlias = "hqchat.state-secret.$profileId"
    private val secretFile: File = AppPaths.vault(context, profileId).toFile()
    private val keystore: KeyStore by lazy { KeyStore.getInstance(KEYSTORE).apply { load(null) } }

    @Synchronized
    override fun create(): Tier {
        // Both keys need the device unlocked to be used: a profile is made by a user at the screen.
        if (deviceLocked()) throw VaultException.Locked()
        if (!keystore.containsAlias(alias)) {
            val gate = lock().let { it.gate ?: throw VaultException.Unavailable("${it.headline}: ${it.remedy}") }
            generate(gate)
        }
        if (!secretFile.exists()) writeSecret()
        return tier()
    }

    override fun devicePublicKey(): ByteArray {
        val public = keystore.getCertificate(alias)?.publicKey as? ECPublicKey ?: throw VaultException.Missing()
        return uncompressed(public)
    }

    override fun agree(ephemeralPublic: ByteArray): ByteArray {
        val private = keystore.getKey(alias, null) as? PrivateKey ?: throw VaultException.Missing()
        val peer = decode(ephemeralPublic) ?: throw VaultException.Unavailable("not a P-256 point")
        return try {
            KeyAgreement.getInstance("ECDH", KEYSTORE).run {
                init(private)
                doPhase(peer, true)
                generateSecret()
            }
        } catch (_: UserNotAuthenticatedException) {
            throw VaultException.Locked()
        } catch (_: KeyPermanentlyInvalidatedException) {
            throw VaultException.Unavailable("the device key was invalidated: the screen lock or the biometrics changed")
        } catch (e: GeneralSecurityException) {
            if (deviceLocked()) throw VaultException.Locked()
            throw refused("the Keystore refused the agreement", e)
        } catch (e: ProviderException) {
            throw refused("the Keystore refused the agreement", e)
        }
    }

    override fun stateSecret(): ByteArray {
        val key = keystore.getKey(secretAlias, null) as? SecretKey ?: throw VaultException.Missing()
        val sealed =
            try {
                secretFile.readBytes()
            } catch (_: IOException) {
                throw VaultException.Missing()
            }
        if (sealed.size != IV_BYTES + SECRET_BYTES + TAG_BYTES) throw VaultException.Unavailable("the state secret is damaged")
        return try {
            Cipher.getInstance(AES_GCM).run {
                init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(TAG_BYTES * 8, sealed, 0, IV_BYTES))
                doFinal(sealed, IV_BYTES, sealed.size - IV_BYTES)
            }
        } catch (e: GeneralSecurityException) {
            if (deviceLocked()) throw VaultException.Locked()
            throw refused("the Keystore refused the state secret", e)
        }
    }

    override fun tier(): Tier = if (keystore.containsAlias(alias)) KeyProtection.tier(gate(), residence()) else Tier.SOFTWARE

    /** The keys are bound to an unlocked device: while locked, every use is refused. */
    private fun deviceLocked(): Boolean = context.getSystemService(KeyguardManager::class.java).isDeviceLocked

    /** Where the Keystore put the device key. */
    fun residence(): Residence =
        when (info()?.securityLevel) {
            KeyProperties.SECURITY_LEVEL_STRONGBOX -> Residence.STRONGBOX
            KeyProperties.SECURITY_LEVEL_TRUSTED_ENVIRONMENT -> Residence.TEE
            KeyProperties.SECURITY_LEVEL_SOFTWARE -> Residence.SOFTWARE
            else -> Residence.UNKNOWN
        }

    /** The gate the device key was made with. */
    fun gate(): Gate {
        val types = info()?.userAuthenticationType ?: 0
        return if (types and KeyProperties.AUTH_DEVICE_CREDENTIAL != 0) Gate.CREDENTIAL else Gate.BIOMETRIC
    }

    /** Takes the profile's keys and secret: the profile is gone for good. */
    @Synchronized
    fun destroy() {
        for (a in listOf(alias, secretAlias)) if (keystore.containsAlias(a)) keystore.deleteEntry(a)
        secretFile.delete()
    }

    private fun info(): KeyInfo? {
        val private = keystore.getKey(alias, null) as? PrivateKey ?: return null
        return KeyFactory.getInstance(private.algorithm, KEYSTORE).getKeySpec(private, KeyInfo::class.java)
    }

    /** [why] is shown to the person; which exception it was is for the log. */
    private fun refused(
        why: String,
        cause: Exception?,
    ): VaultException {
        Log.w("frncaa", "$why: ${cause?.javaClass?.simpleName}")
        return VaultException.Unavailable(why)
    }

    private fun generate(gate: Gate) {
        var lastFailure: Exception? = null
        for (residence in KeyProtection.ATTEMPTS) {
            try {
                KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, KEYSTORE).run {
                    initialize(spec(gate, strongBox = residence == Residence.STRONGBOX))
                    generateKeyPair()
                }
                return
            } catch (e: StrongBoxUnavailableException) {
                lastFailure = e
            } catch (e: ProviderException) {
                // Some devices report a missing StrongBox as a provider error.
                if (residence != Residence.STRONGBOX) throw refused("the Keystore made no key", e)
                lastFailure = e
            }
        }
        throw refused("the Keystore made no key", lastFailure)
    }

    private fun spec(gate: Gate, strongBox: Boolean): KeyGenParameterSpec =
        KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_AGREE_KEY)
            .setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1"))
            .setUserAuthenticationRequired(true)
            .setUserAuthenticationParameters(UNLOCK_WINDOW_S, keyAuthenticators(gate))
            // A new fingerprint or face invalidates a biometric-gated key, as on Apple.
            .setInvalidatedByBiometricEnrollment(gate == Gate.BIOMETRIC)
            .setUnlockedDeviceRequired(true)
            .setIsStrongBoxBacked(strongBox)
            .build()

    private fun writeSecret() {
        if (!keystore.containsAlias(secretAlias)) {
            KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE).run {
                init(
                    KeyGenParameterSpec.Builder(secretAlias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                        .setKeySize(256)
                        .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                        .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                        .setUnlockedDeviceRequired(true)
                        .build(),
                )
                generateKey()
            }
        }
        val key = keystore.getKey(secretAlias, null) as SecretKey
        val secret = ByteArray(SECRET_BYTES).also { SecureRandom().nextBytes(it) }
        val sealed =
            Cipher.getInstance(AES_GCM).run {
                init(Cipher.ENCRYPT_MODE, key)
                iv + doFinal(secret)
            }
        secret.fill(0)
        secretFile.parentFile?.mkdirs()
        val tmp = File(secretFile.parentFile, ".${secretFile.name}.tmp")
        tmp.outputStream().use { out ->
            out.write(sealed)
            out.fd.sync()
        }
        if (!tmp.renameTo(secretFile)) throw VaultException.Unavailable("the state secret could not be stored")
    }

    companion object {
        private const val KEYSTORE = "AndroidKeyStore"
        private const val AES_GCM = "AES/GCM/NoPadding"
        private const val IV_BYTES = 12
        private const val TAG_BYTES = 16
        private const val SECRET_BYTES = 32

        /** How long one authentication lets the key agree: the core's unlock takes a few agreements. */
        const val UNLOCK_WINDOW_S = 30

        /** What the key accepts as the user, for each gate. */
        fun keyAuthenticators(gate: Gate): Int =
            when (gate) {
                Gate.BIOMETRIC -> KeyProperties.AUTH_BIOMETRIC_STRONG
                Gate.CREDENTIAL -> KeyProperties.AUTH_BIOMETRIC_STRONG or KeyProperties.AUTH_DEVICE_CREDENTIAL
            }

        /** What the unlock prompt offers, for each gate: exactly what the key accepts. */
        fun promptAuthenticators(gate: Gate): Int =
            when (gate) {
                Gate.BIOMETRIC -> Authenticators.BIOMETRIC_STRONG
                Gate.CREDENTIAL -> Authenticators.BIOMETRIC_STRONG or Authenticators.DEVICE_CREDENTIAL
            }

        /** The device's screen lock now. */
        fun currentLock(context: Context): Lock {
            val biometrics = context.getSystemService(BiometricManager::class.java)
            val secure = context.getSystemService(KeyguardManager::class.java).isDeviceSecure
            return when {
                !secure -> Lock.NONE
                biometrics.canAuthenticate(Authenticators.BIOMETRIC_STRONG) == BiometricManager.BIOMETRIC_SUCCESS -> Lock.BIOMETRIC
                else -> Lock.CREDENTIAL_ONLY
            }
        }

        /** A P-256 public key as the core takes it: 0x04 ‖ x ‖ y. */
        fun uncompressed(key: ECPublicKey): ByteArray = byteArrayOf(4) + fixed(key.w.affineX) + fixed(key.w.affineY)

        private fun fixed(n: BigInteger): ByteArray {
            val raw = n.toByteArray().dropWhile { it == 0.toByte() }.toByteArray()
            return ByteArray(32 - raw.size) + raw
        }

        private fun decode(point: ByteArray): ECPublicKey? {
            if (point.size != 65 || point[0] != 4.toByte()) return null
            return try {
                val params =
                    (KeyPairGenerator.getInstance("EC").apply { initialize(ECGenParameterSpec("secp256r1")) }.generateKeyPair().public as ECPublicKey).params
                val w = ECPoint(BigInteger(1, point.copyOfRange(1, 33)), BigInteger(1, point.copyOfRange(33, 65)))
                KeyFactory.getInstance("EC").generatePublic(ECPublicKeySpec(w, params)) as ECPublicKey
            } catch (_: GeneralSecurityException) {
                null
            }
        }
    }
}

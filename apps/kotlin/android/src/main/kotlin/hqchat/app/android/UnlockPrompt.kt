package hqchat.app.android

import android.content.Context
import android.hardware.biometrics.BiometricPrompt
import android.os.CancellationSignal
import androidx.activity.ComponentActivity
import hqchat.app.KeyProtection
import hqchat.core.UnlockReason
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlin.coroutines.resume

/**
 * Asks the user to unlock the device key (the shell's askToUnlock): the
 * system biometric prompt, offering exactly what the key accepts for its
 * gate. True once the user authenticated; the key then agrees for
 * [KeystoreVault.UNLOCK_WINDOW_S] seconds.
 */
class UnlockPrompt(private val activity: () -> ComponentActivity?, private val gate: () -> KeyProtection.Gate) {
    suspend fun ask(reason: UnlockReason): Boolean =
        withContext(Dispatchers.Main) {
            val host = activity() ?: return@withContext false
            suspendCancellableCoroutine { cont ->
                val cancel = CancellationSignal()
                cont.invokeOnCancellation { cancel.cancel() }
                val prompt = prompt(host, reason, gate()) { if (cont.isActive) cont.resume(false) }
                prompt.authenticate(
                    cancel,
                    host.mainExecutor,
                    object : BiometricPrompt.AuthenticationCallback() {
                        override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
                            if (cont.isActive) cont.resume(true)
                        }

                        override fun onAuthenticationError(errorCode: Int, errString: CharSequence) {
                            if (cont.isActive) cont.resume(false)
                        }
                    },
                )
            }
        }

    companion object {
        /**
         * The system prompt for [gate]: exactly what the key accepts. A prompt
         * without the screen lock needs its own way out, or Android refuses to
         * build it: a biometric-only key gets a cancel button, which declines.
         */
        fun prompt(
            context: Context,
            reason: UnlockReason,
            gate: KeyProtection.Gate,
            onCancel: () -> Unit,
        ): BiometricPrompt =
            BiometricPrompt.Builder(context)
                .setTitle(context.getString(R.string.unlock_title))
                .setSubtitle(reasonText(reason))
                .setAllowedAuthenticators(KeystoreVault.promptAuthenticators(gate))
                .setConfirmationRequired(false)
                .apply {
                    if (gate == KeyProtection.Gate.BIOMETRIC) {
                        setNegativeButton(context.getString(R.string.unlock_cancel), context.mainExecutor) { _, _ -> onCancel() }
                    }
                }.build()

        fun reasonText(reason: UnlockReason): String =
            when (reason) {
                UnlockReason.SIGN_IN -> "to sign in to your account"
                UnlockReason.SEND -> "to send your message"
                UnlockReason.READ -> "to read your messages"
            }
    }
}

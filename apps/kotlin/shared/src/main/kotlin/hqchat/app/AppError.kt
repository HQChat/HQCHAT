package hqchat.app

import hqchat.core.Action
import hqchat.core.CoreException
import hqchat.core.failureWords

/**
 * A failure as the user reads it: words, never a status code alone or an
 * exception's name (ChatStore.appError on Apple).
 */
class AppError(
    val kind: Kind,
    override val message: String,
    /** The server's code, when it gave one. */
    val code: String? = null,
    /** What the core threw, when it was the core that refused. */
    cause: Throwable? = null,
) : Exception(message, cause) {
    enum class Kind { NETWORK, SERVER, LOCKED, VALIDATION, CRYPTO, STORAGE, OTHER }

    /** The server will never give the username asked for (taken, reserved, malformed): another has to be picked. */
    val isUsernameRefused: Boolean get() = code in USERNAME_REFUSALS

    /** The server did nothing because this account holds no username. */
    val isUsernameRequired: Boolean get() = code == "USERNAME_REQUIRED"

    companion object {
        private val USERNAME_REFUSALS = setOf("USERNAME_TAKEN", "USERNAME_RESERVED", "INVALID_USERNAME")

        val unreachable = AppError(Kind.NETWORK, "Can't reach the server. Check your connection and try again.")
        val noAnswer = AppError(Kind.NETWORK, "The server didn't answer. Try again.")
        val locked = AppError(Kind.LOCKED, "Unlock Frncaa to do that.")

        /** Something failed that has no words of its own: never a code, a status or an exception's text. */
        val notDone = AppError(Kind.OTHER, "That couldn't be done. Try again.")

        /**
         * The server refused [action] with [status] and [code]; 0 and no code: it was not reached.
         * The words are the core's (`failureWords`), the same on every app.
         */
        fun of(
            action: Action,
            status: UShort,
            code: String,
        ): AppError {
            if (status.toInt() == 0 && code.isEmpty()) return unreachable
            val kind = if (code == "LOCKED") Kind.LOCKED else Kind.SERVER
            return AppError(kind, failureWords(action, status, code), code.ifEmpty { null })
        }

        /** Whatever was thrown, as the person reads it: an [AppError] as it is, the core's own as [of] has it, anything else as [notDone]. */
        fun from(error: Throwable): AppError = error as? AppError ?: (error as? CoreException)?.let(::of) ?: notDone

        /** The core refused a command. */
        fun of(error: CoreException): AppError =
            when (error) {
                is CoreException.NotAFriend -> AppError(Kind.VALIDATION, "Nothing can be sent to this contact.")
                is CoreException.NoPrekeys -> AppError(Kind.CRYPTO, "They haven't finished setting up yet. Try again in a moment.")
                is CoreException.Locked -> locked
                is CoreException.NoIdentity -> AppError(Kind.OTHER, "This profile has no identity yet.")
                is CoreException.LegacyIdentity -> AppError(Kind.CRYPTO, "This profile's keys are too old to use. Renew them to continue.")
                // This app's own vault wrote the reason, in words: an invalidated key, no screen lock.
                is CoreException.Vault -> AppError(Kind.CRYPTO, "The device key couldn't be used: ${error.reason}", cause = error)
                // The core's reasons are for the log (the cause), not for the person.
                is CoreException.Store -> AppError(Kind.STORAGE, "Your messages couldn't be saved.", cause = error)
                is CoreException.State -> AppError(Kind.STORAGE, "Your data couldn't be read.", cause = error)
                is CoreException.Protocol -> AppError(Kind.OTHER, notDone.message, cause = error)
            }
    }
}

/** What to show the person for whatever was thrown: never nothing, and never an exception's own text. */
fun Throwable.words(): String = AppError.from(this).message

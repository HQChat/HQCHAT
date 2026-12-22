package hqchat.app

import hqchat.core.Action
import hqchat.core.CoreException

/**
 * A failure as the user reads it: words, never a status code alone or an
 * exception's name (ChatStore.appError on Apple).
 */
class AppError(
    val kind: Kind,
    override val message: String,
    /** The server's code, when it gave one. */
    val code: String? = null,
) : Exception(message) {
    enum class Kind { NETWORK, SERVER, LOCKED, VALIDATION, CRYPTO, STORAGE, OTHER }

    /** The server will never give the username asked for (taken, reserved, malformed): another has to be picked. */
    val isUsernameRefused: Boolean get() = code in USERNAME_REFUSALS

    /** The server did nothing because this account holds no username. */
    val isUsernameRequired: Boolean get() = code == "USERNAME_REQUIRED"

    companion object {
        private val USERNAME_REFUSALS = setOf("USERNAME_TAKEN", "USERNAME_RESERVED", "INVALID_USERNAME")

        val unreachable = AppError(Kind.NETWORK, "Can't reach the server. Check your connection and try again.")
        val noAnswer = AppError(Kind.NETWORK, "The server didn't answer. Try again.")
        val locked = AppError(Kind.LOCKED, "Unlock HQChat to do that.")

        /** The server refused [action] with [status] and [code]; 0 and no code: it was not reached. */
        fun of(
            action: Action,
            status: UShort,
            code: String,
        ): AppError {
            if (status.toInt() == 0 && code.isEmpty()) return unreachable
            val words =
                when (code) {
                    "USER_NOT_FOUND", "NOT_FOUND" -> "No account with that username."
                    "USERNAME_TAKEN" -> "That username is already taken. Try another."
                    "USERNAME_RESERVED" -> "That username is reserved. Try another."
                    "INVALID_USERNAME" -> "That username isn't allowed. Try another."
                    "USERNAME_REQUIRED" -> "Choose a username first."
                    "ALREADY_FRIENDS" -> "You're already connected."
                    "SELF_INVITE" -> "You can't invite yourself."
                    "FRIEND_LIMIT" -> "The contact limit has been reached."
                    "NOT_FRIENDS", "NOT_A_MEMBER", "NO_CONVERSATION" -> "You're not connected with that person."
                    "RATE_LIMITED" -> "Too many requests. Wait a moment and try again."
                    "LOCKED" -> "Unlock HQChat to do that."
                    "NOT_REPORTABLE" -> "Only a message they sent can be reported."
                    "" -> "The server refused that ($status)."
                    else -> code
                }
            val kind = if (code == "LOCKED") Kind.LOCKED else Kind.SERVER
            return AppError(kind, words, code.ifEmpty { null })
        }

        /** The core refused a command. */
        fun of(error: CoreException): AppError =
            when (error) {
                is CoreException.NotAFriend -> AppError(Kind.VALIDATION, "Nothing can be sent to this contact.")
                is CoreException.NoPrekeys -> AppError(Kind.CRYPTO, "They haven't finished setting up yet. Try again in a moment.")
                is CoreException.Locked -> locked
                is CoreException.NoIdentity -> AppError(Kind.OTHER, "This profile has no identity yet.")
                is CoreException.LegacyIdentity -> AppError(Kind.CRYPTO, "This profile's keys are too old to use. Renew them to continue.")
                is CoreException.Vault -> AppError(Kind.CRYPTO, "The device key couldn't be used: ${error.reason}")
                is CoreException.Store -> AppError(Kind.STORAGE, "Your messages couldn't be saved: ${error.reason}")
                is CoreException.State -> AppError(Kind.STORAGE, "Your data couldn't be read: ${error.reason}")
                is CoreException.Protocol -> AppError(Kind.OTHER, "Something went wrong: ${error.reason}")
            }
    }
}

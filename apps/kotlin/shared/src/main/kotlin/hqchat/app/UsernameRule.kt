package hqchat.app

/**
 * The only input filter on this client: what a user may claim as a username,
 * and what is sent (UsernameRule.swift). The server applies the same rule;
 * this one says why before anything is sent.
 */
object UsernameRule {
    const val MIN_LENGTH = 3
    const val MAX_LENGTH = 32
    const val HINT = "3–32 characters · letters, numbers and _ only"

    val RESERVED =
        setOf(
            "admin", "administrator", "root", "system", "support", "help", "contact",
            "info", "security", "test", "tester", "bot", "moderator", "mod",
            "staff", "team", "owner", "founder",
            "helper", "hqchat", "frnca", "frncaa",
        )

    /** Trimmed; case is kept, it is what others see. */
    fun normalized(raw: String): String = raw.trim()

    /** What a field keeps as the user types: allowed characters only, capped. */
    fun sanitized(raw: String): String = normalized(raw).filter(::isAllowed).take(MAX_LENGTH)

    /** Why [raw] cannot be claimed, in a few words; null when it can. */
    fun rejectionReason(raw: String): String? {
        val name = normalized(raw)
        return when {
            name.isEmpty() -> "pick a username"
            name.length < MIN_LENGTH -> "at least $MIN_LENGTH characters"
            name.length > MAX_LENGTH -> "at most $MAX_LENGTH characters"
            !name.all(::isAllowed) -> "letters, numbers and _ only"
            name.lowercase() in RESERVED -> "that username is reserved"
            else -> null
        }
    }

    fun isValid(raw: String): Boolean = rejectionReason(raw) == null

    private fun isAllowed(c: Char): Boolean = c.code < 128 && (c.isLetterOrDigit() || c == '_')
}

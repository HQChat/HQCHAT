package hqchat.app

/**
 * A profile's username, from the one asked for at onboarding to the one the
 * server confirmed. A username is required: a profile left with none
 * ([Profile.needsUsername]) is asked for one before anything else.
 *
 * [claim] asks the server for a name for the signed-in account and throws the
 * [AppError] it answered.
 */
class UsernameClaim(
    private val profiles: Profiles,
    private val claim: suspend (String) -> Unit,
) {
    /**
     * At sign-in: claims the username [profileId] is waiting for. Returns the
     * name when the server will never give it, and the profile then needs
     * another; null otherwise. A failure that may pass (no network, a busy
     * server) keeps the claim for the next sign-in.
     */
    suspend fun atSignIn(profileId: String): String? {
        val desired = find(profileId)?.desiredUsername ?: return null
        try {
            claim(desired)
        } catch (e: AppError) {
            if (!e.isUsernameRefused) return null
            find(profileId)?.let { profiles.update(it.copy(desiredUsername = null)) }
            return desired
        }
        confirmed(profileId, desired)
        return null
    }

    /** The user's own pick; recorded once the server gives it, and thrown back when it does not. */
    suspend fun choose(
        profileId: String,
        name: String,
    ) {
        claim(name)
        confirmed(profileId, name)
    }

    /** The server holds no username for this account any more: one is asked for again. */
    fun lost(profileId: String) {
        find(profileId)?.let { profiles.update(it.copy(username = null, desiredUsername = null)) }
    }

    private fun confirmed(
        profileId: String,
        name: String,
    ) {
        find(profileId)?.let { profiles.update(it.copy(username = name, desiredUsername = null)) }
    }

    private fun find(profileId: String): Profile? = profiles.all().firstOrNull { it.id == profileId }
}

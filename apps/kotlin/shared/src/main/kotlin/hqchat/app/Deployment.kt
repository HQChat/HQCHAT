package hqchat.app

import hqchat.core.ModerationKey

/**
 * Everything that ties this build to one deployment: the official app's
 * defaults, the Apple app's Deployment.swift. Nothing secret belongs here: it
 * ships inside the app.
 */
object Deployment {
    /** The default home server: a profile is an identity plus a home server. */
    const val SERVER_HOST = "api.hqchat.app"
    const val SERVER_URL = "https://$SERVER_HOST"

    /** Where sealed media blobs are read: a domain of its own, never the API's. */
    const val MEDIA_URL = "https://privatemedia.hqchat.app"

    /**
     * The operator's moderation key, which a reported file is sealed to
     * (core/hqchat-review keygen). None until it is made on the review
     * machine: this build then reports text only, and a file is reported as
     * the person, without the file.
     */
    val MODERATION_KEY: ModerationKey? = null

    /**
     * The site and legal pages, served by the Cloudflare Worker on a domain of
     * its own. It is not the server's: `SERVER_URL` stays on the address
     * released apps name.
     */
    const val SITE_URL = "https://frncaa.com"
    const val EULA_URL = "$SITE_URL/eula"
    const val PRIVACY_URL = "$SITE_URL/privacy"
    const val TERMS_URL = "$SITE_URL/terms"
    const val SUPPORT_URL = "$SITE_URL/support"

    /**
     * SHA-256 of the server's SubjectPublicKeyInfo, base64: the TLS pins. Empty
     * is system trust only; see [PinPolicy], and Deployment.swift for the rules
     * before filling it in (pin the CA, ship two).
     */
    val PINNED_SPKI_SHA256: List<String> = emptyList()

    /** Fingerprints of the hqn/1 gateway keys this build trusts; empty takes the served key on TLS alone. */
    val HQN_KEY_PINS: List<String> = emptyList()

    /**
     * Whether this build shows the switch between speed and hide. Off: every
     * profile runs in speed mode, whatever it chose in another build. It
     * stays off while hide mode's traffic has not passed its shape tests.
     */
    const val OFFERS_HIDE = false

    /** The helper bot's peer ids, marked "AI" in the app: pinned here, never told by the server. */
    val HELPER_IDS: List<String> =
        listOf(
            "5c7a183a2e7936f6ba0aceba907e05ef77af8982fed5e7610f51e90704f756be", // production
        )

    fun isHelper(peerId: String, among: List<String> = HELPER_IDS): Boolean = among.any { it.equals(peerId, ignoreCase = true) }
}

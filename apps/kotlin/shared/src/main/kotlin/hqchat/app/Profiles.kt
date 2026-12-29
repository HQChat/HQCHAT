package hqchat.app

import java.util.UUID

/** One identity on this device. The core's data lives under its [id]. */
data class Profile(
    val id: String,
    /** The username the server confirmed. */
    val username: String? = null,
    /** A username to claim at the next sign-in; null once claimed. */
    val desiredUsername: String? = null,
    /** The core's id for it, once made. */
    val clientId: String? = null,
    /** The mode this profile chose: hide, or speed. Kept on the device only; the server is never told. */
    val hide: Boolean = false,
) {
    /** No username confirmed and none waiting to be claimed: the app asks for one before anything else. */
    val needsUsername: Boolean get() = username == null && desiredUsername == null
}

/**
 * The profiles on this device, one current, in the app's private preferences.
 * Read on every call, so two instances never disagree; a damaged entry is
 * dropped, never thrown.
 */
class Profiles(private val storage: Storage) {
    interface Storage {
        fun read(key: String): String?

        fun write(
            key: String,
            value: String?,
        )
    }

    fun all(): List<Profile> = storage.read(LIST).orEmpty().lineSequence().mapNotNull(::decode).toList()

    fun current(): Profile? {
        val all = all()
        val id = storage.read(CURRENT)
        return all.firstOrNull { it.id == id }
    }

    fun create(desiredUsername: String?): Profile {
        val profile = Profile(id = UUID.randomUUID().toString(), desiredUsername = desiredUsername?.let(UsernameRule::sanitized))
        save(all() + profile)
        storage.write(CURRENT, profile.id)
        return profile
    }

    fun select(id: String) {
        if (all().any { it.id == id }) storage.write(CURRENT, id)
    }

    fun update(profile: Profile) = save(all().map { if (it.id == profile.id) profile else it })

    fun remove(id: String) {
        val rest = all().filterNot { it.id == id }
        save(rest)
        if (storage.read(CURRENT) == id) storage.write(CURRENT, rest.firstOrNull()?.id)
    }

    private fun save(profiles: List<Profile>) = storage.write(LIST, profiles.joinToString("\n", transform = ::encode))

    private companion object {
        const val LIST = "profiles"
        const val CURRENT = "current"
        val ID = Regex("[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
        val FIELD = Regex("[A-Za-z0-9_-]*")

        const val HIDE = "hide"

        fun encode(p: Profile) = listOf(p.id, p.username, p.desiredUsername, p.clientId, HIDE.takeIf { p.hide }).joinToString("\t") { field(it) }

        /** Only the characters a username or an id can hold; anything else is not stored. */
        fun field(value: String?) = value?.takeIf { FIELD.matches(it) }.orEmpty()

        fun decode(line: String): Profile? {
            val f = line.split('\t')
            // Four fields is a line written before the mode was kept: speed.
            if (f.size !in 4..5 || !ID.matches(f[0]) || f.drop(1).any { !FIELD.matches(it) }) return null
            val mode = f.getOrElse(4) { "" }
            if (mode.isNotEmpty() && mode != HIDE) return null
            return Profile(f[0], f[1].ifEmpty { null }, f[2].ifEmpty { null }, f[3].ifEmpty { null }, hide = mode == HIDE)
        }
    }
}

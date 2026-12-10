package hqchat.app.android

import android.content.Context
import java.nio.file.Path

/** Where the app keeps its data. */
object AppPaths {
    /**
     * A profile's directory, under the files Android never backs up: every
     * blob is sealed to this device's Keystore key and is useless anywhere
     * else, and a restored copy would replay ratchet state the peers moved past.
     */
    fun profile(context: Context, profileId: String): Path {
        require(profileId.isNotEmpty() && profileId.all { it.isLetterOrDigit() || it == '-' || it == '_' }) { "bad profile id" }
        return context.noBackupFilesDir.toPath().resolve("profiles").resolve(profileId)
    }
}

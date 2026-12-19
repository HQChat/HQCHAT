package hqchat.app

/**
 * What a network update means for the broker link (the Apple shell's
 * NetworkPathChange): only a path lost, regained, or moved to another
 * interface is a change; a new DNS server or a cost flag is not.
 */
enum class NetworkChange {
    NONE,
    WENT_OFFLINE,
    BECAME_ONLINE,
    INTERFACE_CHANGED,
    ;

    enum class Interface(val key: String) { WIFI("wifi"), CELLULAR("cellular"), WIRED("wired"), OTHER("other") }

    /** The network as one update saw it. */
    data class Snapshot(val online: Boolean, val primary: Interface?) {
        /** The engine's NetworkInfo.key: what it keys its hqn/1 and WSS choice on. */
        val key: String get() = if (online) primary?.key ?: Interface.OTHER.key else "offline"
    }

    companion object {
        fun classify(old: Snapshot?, new: Snapshot): NetworkChange {
            if (old == null) return NONE // the first report is not a change
            return when {
                old.online && !new.online -> WENT_OFFLINE
                !old.online && new.online -> BECAME_ONLINE
                !old.online -> NONE
                old.primary == new.primary -> NONE
                else -> INTERFACE_CHANGED
            }
        }
    }
}

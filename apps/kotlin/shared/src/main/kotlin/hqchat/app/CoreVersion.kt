package hqchat.app

import hqchat.core.coreApiVersion

/**
 * Whether the core this app loaded is the one it was built for. The bindings
 * and the library are generated together (core/hqchat-ffi/build-android.sh);
 * a library from another build would marshal every call wrongly, so the app
 * checks once at startup and refuses to go on otherwise.
 */
sealed interface CoreVersion {
    /** The core answers with the API version these bindings expect. */
    data object Compatible : CoreVersion

    /** The core loaded, but speaks another API version. */
    data class Mismatch(val expected: UInt, val found: UInt) : CoreVersion

    /** The core's library did not load (missing, or built for another ABI). */
    data class Unloadable(val reason: String) : CoreVersion

    companion object {
        /** The core API version this build of the app was written against. */
        const val EXPECTED: UInt = 1u

        /** Checks the given version; by default asks the loaded core. */
        fun check(found: UInt): CoreVersion = if (found == EXPECTED) Compatible else Mismatch(EXPECTED, found)

        /** Asks the core for its version; a library that fails to load is refused, not thrown. */
        fun check(ask: () -> UInt = ::coreApiVersion): CoreVersion =
            try {
                check(found = ask())
            } catch (e: LinkageError) {
                Unloadable(e.message ?: e.javaClass.simpleName)
            } catch (e: RuntimeException) {
                Unloadable(e.message ?: e.javaClass.simpleName)
            }
    }
}

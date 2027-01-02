package hqchat.app

import hqchat.core.Store
import hqchat.core.StoreException
import java.io.IOException
import java.nio.channels.FileChannel
import java.nio.file.AtomicMoveNotSupportedException
import java.nio.file.FileAlreadyExistsException
import java.nio.file.Files
import java.nio.file.NoSuchFileException
import java.nio.file.Path
import java.nio.file.StandardCopyOption
import java.nio.file.StandardOpenOption
import java.nio.file.attribute.PosixFilePermissions
import kotlin.io.path.exists
import kotlin.io.path.isRegularFile

/**
 * The core's [Store] on the file system: one file per blob under [root] (the
 * profile's directory, under the app's no-backup files on Android), written
 * atomically and durably: a put has reached the disk when it returns (the
 * core's ports.rs: "Durable on return"). The Apple shell's FileStore, in Kotlin.
 *
 * Every blob is already sealed by the core, to the device key or under the
 * data key. Files are the owner's only.
 */
class FileStore(private val root: Path) : Store {
    private val lock = Any()

    init {
        Files.createDirectories(root)
    }

    /**
     * The engine's keys (`state`, `session/…`, `msg/…/…`): every segment is
     * ASCII letters, digits, `-` or `_`, never empty; anything else has no file.
     */
    private fun path(key: String): Path? {
        val segments = key.split("/")
        val valid = segments.all { s -> s.isNotEmpty() && s.all { it.isAsciiLetterOrDigit() || it == '-' || it == '_' } }
        if (!valid) return null
        return segments.fold(root) { p, s -> p.resolve(s) }
    }

    override fun get(key: String): ByteArray? {
        val path = path(key) ?: return null
        return synchronized(lock) {
            try {
                Files.readAllBytes(path)
            } catch (_: NoSuchFileException) {
                null
            } catch (_: IOException) {
                null
            }
        }
    }

    /**
     * Writes [value] to a temporary file beside the blob, forces it to the
     * disk, renames it over the blob, then forces the directory, so the rename
     * itself survives a power cut: a rolled-back session would re-derive
     * message keys it already used.
     */
    override fun put(key: String, value: ByteArray) {
        val path = path(key) ?: throw StoreException.Write("bad key $key")
        synchronized(lock) {
            val dir = path.parent
            // Never a key: no key segment starts with a dot.
            val tmp = dir.resolve(".tmp-${path.fileName}")
            try {
                val created = createDirectories(dir)
                writeDurably(value, tmp)
                try {
                    Files.move(tmp, path, StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING)
                } catch (_: AtomicMoveNotSupportedException) {
                    throw IOException("the file system cannot rename atomically")
                }
                forceDirectory(dir)
                // A directory just made is an entry in its parent: force those too.
                for (made in created) forceDirectory(made.parent)
            } catch (e: IOException) {
                Files.deleteIfExists(tmp)
                throw StoreException.Write(e.message ?: e.javaClass.simpleName)
            }
        }
    }

    /**
     * Adds [value] to the end of the blob, which it makes when there is
     * none, and forces it to the disk: how the core writes a sealed video a
     * run at a time. The core keeps no message for such a blob until its
     * last run is in.
     */
    override fun append(key: String, value: ByteArray) {
        val path = path(key) ?: throw StoreException.Write("bad key $key")
        synchronized(lock) {
            try {
                val made = !path.exists()
                val created = if (made) createDirectories(path.parent) else emptyList()
                val ownerOnly = PosixFilePermissions.asFileAttribute(PosixFilePermissions.fromString("rw-------"))
                FileChannel.open(
                    path,
                    setOf(StandardOpenOption.CREATE, StandardOpenOption.APPEND),
                    ownerOnly,
                ).use { channel ->
                    val buffer = java.nio.ByteBuffer.wrap(value)
                    while (buffer.hasRemaining()) channel.write(buffer)
                    channel.force(true)
                }
                if (made) {
                    forceDirectory(path.parent)
                    for (dir in created) forceDirectory(dir.parent)
                }
            } catch (e: IOException) {
                throw StoreException.Write(e.message ?: e.javaClass.simpleName)
            }
        }
    }

    /**
     * Where the blob under [key] is kept, for what sends it from the disk
     * without reading it whole (an upload); `null` for a key with no file.
     */
    fun file(key: String): Path? = path(key)

    override fun delete(key: String) {
        val path = path(key) ?: return
        synchronized(lock) {
            try {
                Files.deleteIfExists(path)
            } catch (_: IOException) {
                // The engine rewrites or ignores a blob that is still there.
            }
        }
    }

    /**
     * Walks only the directory the prefix names up to its last `/` (`msg/<peer>/`
     * is one peer's messages), not the whole profile.
     */
    override fun list(prefix: String): List<String> {
        val dirPart = prefix.split("/").dropLast(1)
        val start = if (dirPart.isEmpty()) root else path(dirPart.joinToString("/")) ?: return emptyList()
        return synchronized(lock) {
            if (!start.exists()) return@synchronized emptyList()
            try {
                Files.walk(start).use { files ->
                    files
                        .filter { it.isRegularFile() && !it.fileName.toString().startsWith(".") }
                        .map { root.relativize(it).joinToString("/") }
                        .filter { it.startsWith(prefix) }
                        .sorted()
                        .toList()
                }
            } catch (_: IOException) {
                emptyList()
            }
        }
    }

    /** Creates [dir] and any missing parent up to [root]; returns the ones it made. */
    private fun createDirectories(dir: Path): List<Path> {
        val missing = mutableListOf<Path>()
        var cursor: Path? = dir
        while (cursor != null && cursor != root && !cursor.exists()) {
            missing.add(cursor)
            cursor = cursor.parent
        }
        for (d in missing.asReversed()) {
            try {
                Files.createDirectory(d, PosixFilePermissions.asFileAttribute(PosixFilePermissions.fromString("rwx------")))
            } catch (_: FileAlreadyExistsException) {
                continue
            }
        }
        return missing
    }

    private fun writeDurably(value: ByteArray, tmp: Path) {
        val ownerOnly = PosixFilePermissions.asFileAttribute(PosixFilePermissions.fromString("rw-------"))
        FileChannel.open(
            tmp,
            setOf(StandardOpenOption.CREATE, StandardOpenOption.TRUNCATE_EXISTING, StandardOpenOption.WRITE),
            ownerOnly,
        ).use { channel ->
            val buffer = java.nio.ByteBuffer.wrap(value)
            while (buffer.hasRemaining()) channel.write(buffer)
            channel.force(true)
        }
        // CREATE with attributes applies them only to a new file.
        Files.setPosixFilePermissions(tmp, PosixFilePermissions.fromString("rw-------"))
    }

    /**
     * Forces a directory's entries to the disk. Linux and Android open a
     * directory for that; macOS refuses (the JVM tests run there), and its
     * rename is ordered by the file system's journal instead.
     */
    private fun forceDirectory(dir: Path) {
        try {
            FileChannel.open(dir, StandardOpenOption.READ).use { it.force(true) }
        } catch (e: IOException) {
            if (!isMac) throw e
        }
    }

    private companion object {
        val isMac = System.getProperty("os.name").orEmpty().startsWith("Mac")
    }
}

private fun Char.isAsciiLetterOrDigit() = this in 'a'..'z' || this in 'A'..'Z' || this in '0'..'9'

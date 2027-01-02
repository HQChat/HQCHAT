// The file store under the engine's own keys, and an engine that survives a
// restart on it (FileStoreTests.swift's cases).

package hqchat.app

import hqchat.core.Config
import hqchat.core.Device
import hqchat.core.Effect
import hqchat.core.Engine
import hqchat.core.StoreException
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.attribute.PosixFilePermission
import kotlin.io.path.deleteRecursively
import kotlin.io.path.listDirectoryEntries
import kotlin.io.path.name
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull

@OptIn(kotlin.io.path.ExperimentalPathApi::class)
class FileStoreTest {
    private val dir: Path = Files.createTempDirectory("filestore-").resolve("profile")

    @AfterTest
    fun clean() = dir.parent.deleteRecursively()

    @Test
    fun blobsRoundTripUnderNestedKeysAndListInOrder() {
        val store = FileStore(dir)
        store.put("state", byteArrayOf(1))
        store.put("msg/aa/00000000000000000002/bb", byteArrayOf(2))
        store.put("msg/aa/00000000000000000001/cc", byteArrayOf(3))
        store.put("msg/ab/00000000000000000001/dd", byteArrayOf(4))
        assertContentEquals(byteArrayOf(1), store.get("state"))
        assertEquals(listOf("msg/aa/00000000000000000001/cc", "msg/aa/00000000000000000002/bb"), store.list("msg/aa/"))
        store.put("state", byteArrayOf(9))
        assertContentEquals(byteArrayOf(9), store.get("state"), "a put replaces")
        store.delete("state")
        assertNull(store.get("state"))
        assertEquals(3, store.list("").size)
        assertEquals(
            listOf("msg/aa/00000000000000000001/cc", "msg/aa/00000000000000000002/bb", "msg/ab/00000000000000000001/dd"),
            store.list("msg/a"),
            "a prefix that ends inside a segment still matches by prefix",
        )
        assertEquals(listOf("msg/aa/00000000000000000002/bb"), store.list("msg/aa/00000000000000000002"))
        assertEquals(emptyList(), store.list("msg/zz/"), "a directory that does not exist lists nothing")
        assertEquals(emptyList(), store.list("../"), "a prefix that could leave the directory lists nothing")
    }

    @Test
    fun aBlobGrowsByWhatIsAppendedToIt() {
        val store = FileStore(dir)
        // The first run makes the blob and its directories; the next ones go after it.
        store.append("media/aa/bb", byteArrayOf(1, 2))
        store.append("media/aa/bb", byteArrayOf(3))
        store.append("media/aa/bb", ByteArray(0))
        assertContentEquals(byteArrayOf(1, 2, 3), store.get("media/aa/bb"))
        assertEquals(listOf("media/aa/bb"), store.list("media/aa/"))
        assertEquals(
            setOf(PosixFilePermission.OWNER_READ, PosixFilePermission.OWNER_WRITE),
            Files.getPosixFilePermissions(dir.resolve("media/aa/bb")),
        )
        // Appending to a blob that was put goes after what was put, and a put replaces what was appended.
        store.put("state", byteArrayOf(9))
        store.append("state", byteArrayOf(8))
        assertContentEquals(byteArrayOf(9, 8), store.get("state"))
        store.put("media/aa/bb", byteArrayOf(7))
        assertContentEquals(byteArrayOf(7), store.get("media/aa/bb"))
        // Where the store says the blob is, and nowhere for a key that could leave the directory.
        assertContentEquals(byteArrayOf(7), Files.readAllBytes(store.file("media/aa/bb")))
        assertNull(store.file("../x"))
        assertFailsWith<StoreException.Write> { store.append("../x", byteArrayOf(1)) }
    }

    @Test
    fun aPutLeavesOnlyTheBlobBehindOwnerOnly() {
        val store = FileStore(dir)
        store.put("session/aa", byteArrayOf(1))
        store.put("session/aa", byteArrayOf(2, 3))
        assertContentEquals(byteArrayOf(2, 3), store.get("session/aa"), "a put replaces")
        assertEquals(listOf("aa"), dir.resolve("session").listDirectoryEntries().map { it.name }, "no temporary file is left")
        assertEquals(
            setOf(PosixFilePermission.OWNER_READ, PosixFilePermission.OWNER_WRITE),
            Files.getPosixFilePermissions(dir.resolve("session/aa")),
        )
    }

    @Test
    fun aKeyThatCouldLeaveTheDirectoryHasNoFile() {
        val store = FileStore(dir)
        for (key in listOf("", "../escape", "a//b", "a/./b", "/abs", "a b", "é", ".tmp-x")) {
            assertFailsWith<StoreException.Write>(key) { store.put(key, byteArrayOf(1)) }
            assertNull(store.get(key))
        }
        assertEquals(emptyList(), store.list(""))
    }

    @Test
    fun anEngineReopensItsIdentityFromTheFiles() {
        val vault = SoftwareVault()
        val config = Config(serverUrl = "https://hqchat.test", profileId = "p", device = Device.ANDROID, hqnPins = emptyList())
        Engine(config, vault, FileStore(dir)).use { it.createIdentity(System.currentTimeMillis()) }
        Engine(config, vault, FileStore(dir)).use { restarted ->
            assertEquals(listOf<Effect>(Effect.FriendsChanged), restarted.unlock(0))
        }
    }
}

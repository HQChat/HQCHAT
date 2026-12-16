// The file store where the app keeps it, on a device: Android's file system
// forces directories (the JVM tests on macOS cannot), and the blobs live
// outside what Android backs up.

package hqchat.app.android

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import hqchat.app.FileStore
import org.junit.After
import org.junit.Test
import org.junit.runner.RunWith
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertTrue

@RunWith(AndroidJUnit4::class)
class DeviceStoreTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val root = AppPaths.profile(context, "device-store-test")

    @After
    fun clean() {
        root.toFile().deleteRecursively()
    }

    @Test
    fun aProfileLivesInTheNoBackupFiles() {
        assertTrue(root.startsWith(context.noBackupFilesDir.toPath()), "$root")
    }

    @Test
    fun blobsRoundTripDurablyOnTheDevice() {
        val store = FileStore(root)
        store.put("msg/aa/00000000000000000001/cc", byteArrayOf(1, 2))
        store.put("state", byteArrayOf(3))
        assertContentEquals(byteArrayOf(1, 2), store.get("msg/aa/00000000000000000001/cc"))
        assertEquals(listOf("msg/aa/00000000000000000001/cc", "state"), store.list(""))
    }
}

// The media sandbox on a device: jobs run in MediaWorkerService's isolated
// processes, and the core accepts their answers only from an isolated one.

package hqchat.core.android.media

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import hqchat.core.MediaException
import hqchat.core.MediaJob
import hqchat.core.MediaOutput
import hqchat.core.mediaDefaultLimits
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.fail
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class MediaSandboxTest {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val sandbox = MediaSandbox(instrumentation.targetContext)

    private fun fixture(name: String) = instrumentation.context.assets.open(name).use { it.readBytes() }

    @Test
    fun theSelfTestPassesInAnIsolatedProcess() {
        sandbox.selfTest()
    }

    @Test
    fun aJpegDecodesToPixels() {
        val out = sandbox.run(MediaJob.DECODE_JPEG, fixture("progressive.jpg"))
        if (out !is MediaOutput.Image) fail("$out")
        assertEquals(64u, out.width)
        assertEquals(48u, out.height)
        assertEquals(64 * 48 * 4, out.pixels.size)
    }

    @Test
    fun textIsCleaned() {
        val out = sandbox.run(MediaJob.CLEAN_TEXT, "a\r\nb\u202Ec".toByteArray())
        if (out !is MediaOutput.Bytes) fail("$out")
        assertContentEquals("a\nbc".toByteArray(), out.bytes)
    }

    @Test
    fun badFilesAreRefusedWithTheirReason() {
        assertFailsWith<MediaException.Corrupt> { sandbox.run(MediaJob.DECODE_JPEG, "not a jpeg".toByteArray()) }
        val small = mediaDefaultLimits().copy(maxWidth = 8u)
        assertFailsWith<MediaException.TooLarge> {
            MediaSandbox(instrumentation.targetContext, small).run(MediaJob.DECODE_JPEG, fixture("baseline.jpg"))
        }
    }

    @Test
    fun aLargeInputCrossesThePipes() {
        // Far past what one Binder transaction holds.
        val text = ByteArray(8 * 1024 * 1024) { 'a'.code.toByte() }
        val out = sandbox.run(MediaJob.CLEAN_TEXT, text)
        if (out !is MediaOutput.Bytes) fail("$out")
        assertEquals(text.size, out.bytes.size)
    }

    @Test
    fun aMissedDeadlineIsATimeout() {
        val none = mediaDefaultLimits().copy(wallSeconds = 0u)
        assertFailsWith<MediaException.Timeout> {
            MediaSandbox(instrumentation.targetContext, none).run(MediaJob.SELF_TEST, "x".toByteArray())
        }
        // The next job gets a new worker and is unaffected.
        sandbox.selfTest()
    }

    @Test
    fun jobsRunOneAfterAnother() {
        repeat(5) { sandbox.selfTest() }
    }
}

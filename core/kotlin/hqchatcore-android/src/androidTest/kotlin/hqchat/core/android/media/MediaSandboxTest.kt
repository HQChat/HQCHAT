// The media sandbox on a device: jobs run in MediaWorkerService's isolated
// processes, and the core accepts their answers only from an isolated one.

package hqchat.core.android.media

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import hqchat.core.MediaException
import hqchat.core.MediaJob
import hqchat.core.MediaOutput
import hqchat.core.MediaPart
import hqchat.core.mediaDefaultLimits
import hqchat.core.mediaImageInput
import hqchat.core.mediaSendLimits
import hqchat.core.mediaVideoFile
import hqchat.core.mediaVideoInfo
import hqchat.core.mediaVideoLimits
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

    /** A whole video as a sandbox job takes its file. */
    private fun whole(bytes: ByteArray) = mediaVideoFile(bytes.size.toULong(), listOf(MediaPart(0u, bytes)))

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
    fun textOverTheCapIsRefused() {
        val text = ByteArray(mediaSendLimits().maxTextBytes.toInt() + 1) { 'a'.code.toByte() }
        assertFailsWith<MediaException.TooLarge> { sandbox.run(MediaJob.CLEAN_TEXT, text) }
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
        // Far past what one Binder transaction holds, both ways: the echo.
        val bytes = ByteArray(8 * 1024 * 1024) { i -> (i % 251).toByte() }
        val out = sandbox.run(MediaJob.SELF_TEST, bytes)
        if (out !is MediaOutput.Bytes) fail("$out")
        assertContentEquals(bytes, out.bytes)
    }

    @Test
    fun aVideoFileIsCheckedInAnIsolatedProcess() {
        val video = MediaSandbox(instrumentation.targetContext, mediaVideoLimits())
        val checked = video.run(MediaJob.CHECK_VIDEO, whole(fixture("h264.mp4")))
        if (checked !is MediaOutput.Bytes) fail("$checked")
        val info = mediaVideoInfo(checked.bytes) ?: fail("no info")
        assertEquals(Triple(96u, 64u, 10u), Triple(info.width, info.height, info.frames))
        assertEquals(48_000u to 1.toUByte(), info.audioRate to info.audioChannels)
        val av1 = video.run(MediaJob.CHECK_VIDEO, whole(fixture("av1.mp4")))
        if (av1 !is MediaOutput.Bytes) fail("$av1")
        assertEquals(0u, mediaVideoInfo(av1.bytes)?.audioRate)
        for (refused in listOf("h264-444.mp4", "av1-444.mp4", "h264-text-track.mp4")) {
            assertFailsWith<MediaException.Unsupported>(refused) {
                video.run(MediaJob.CHECK_VIDEO, whole(fixture(refused)))
            }
        }
        // A file cut short: its samples are not all there.
        val cut = fixture("h264.mp4").let { it.copyOf(it.size - 1) }
        assertFailsWith<MediaException> { video.run(MediaJob.CHECK_VIDEO, whole(cut)) }
    }

    @Test
    fun aPhotoIsEncodedForSendingAndDecodesOnReceipt() {
        val (w, h) = 3000u to 2000u
        val rgba = ByteArray(3000 * 2000 * 4) { i -> if (i % 4 == 3) -1 else (i % 251).toByte() }
        val jpeg = sandbox.run(MediaJob.ENCODE_JPEG, mediaImageInput(w, h, rgba))
        if (jpeg !is MediaOutput.Bytes) fail("$jpeg")
        val decoded = sandbox.run(MediaJob.DECODE_JPEG, jpeg.bytes)
        if (decoded !is MediaOutput.Image) fail("$decoded")
        assertEquals(mediaSendLimits().longestSide, decoded.width)
        assertEquals(1365u, decoded.height)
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

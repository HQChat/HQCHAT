// The media sandbox on a device: jobs run in MediaWorkerService's isolated
// processes, and the core accepts their answers only from an isolated one.

package hqchat.core.android.media

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import hqchat.core.MediaException
import hqchat.core.MediaJob
import hqchat.core.MediaOutput
import hqchat.core.MediaPart
import hqchat.core.VideoWant
import hqchat.core.mediaAudio
import hqchat.core.mediaAudioInput
import hqchat.core.mediaDefaultLimits
import hqchat.core.mediaImageInput
import hqchat.core.mediaSendLimits
import hqchat.core.mediaVideoDecodeInput
import hqchat.core.mediaVideoFile
import hqchat.core.mediaVideoHeadBytes
import hqchat.core.mediaVideoInfo
import hqchat.core.mediaVideoLimits
import hqchat.core.mediaVideoRanges
import hqchat.core.mediaVideoRangesInput
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue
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
    fun aVideoIsProbedAndPlayedInRunsInAnIsolatedProcess() {
        val clip = whole(fixture("clip.mp4"))
        val video = MediaSandbox(instrumentation.targetContext, mediaVideoLimits())
        val probe = video.run(MediaJob.PROBE_VIDEO, clip)
        if (probe !is MediaOutput.Bytes) fail("$probe")
        val info = mediaVideoInfo(probe.bytes) ?: fail("no info")
        assertEquals(Triple(96u, 64u, 10u), Triple(info.width, info.height, info.frames))
        val run = video.run(MediaJob.DECODE_VIDEO, mediaVideoDecodeInput(4u, 3u, clip))
        if (run !is MediaOutput.Video) fail("$run")
        assertEquals(listOf(400_000uL, 500_000uL, 600_000uL), run.timesUs)
        assertEquals(96 * 64 * 4 * 3, run.pixels.size)
        val keys = video.run(MediaJob.VIDEO_KEYFRAMES, clip)
        if (keys !is MediaOutput.Video) fail("$keys")
        assertEquals(listOf(0uL, 500_000uL), keys.timesUs)
        assertFailsWith<MediaException.Unsupported> { video.run(MediaJob.PROBE_VIDEO, whole(fixture("clip444.mp4"))) }
    }

    @Test
    fun aVideosSoundDecodesFromOnlyTheBytesItNeeds() {
        val bytes = fixture("clip-sound.mp4")
        val video = MediaSandbox(instrumentation.targetContext, mediaVideoLimits())
        val headLen = minOf(bytes.size.toULong(), mediaVideoHeadBytes()).toInt()
        val head = mediaVideoFile(bytes.size.toULong(), listOf(MediaPart(0u, bytes.copyOf(headLen))))
        val probe = video.run(MediaJob.PROBE_VIDEO, head)
        if (probe !is MediaOutput.Bytes) fail("$probe")
        val info = mediaVideoInfo(probe.bytes) ?: fail("no info")
        assertEquals(48_000u to 1.toUByte(), info.audioRate to info.audioChannels)
        // The sound of the first half second, from the head and the ranges named.
        val want = video.run(MediaJob.VIDEO_RANGES, mediaVideoRangesInput(VideoWant.Audio(0u, 500_000u), head))
        if (want !is MediaOutput.Bytes) fail("$want")
        val ranges = mediaVideoRanges(want.bytes) ?: fail("no ranges")
        val parts =
            (listOf(0uL to headLen.toULong()) + ranges.map { it.start to it.len })
                .sortedBy { it.first }
                .fold(mutableListOf<Pair<ULong, ULong>>()) { acc, (start, len) ->
                    val last = acc.lastOrNull()
                    if (last != null && start <= last.first + last.second) {
                        acc[acc.size - 1] = last.first to maxOf(last.second, start + len - last.first)
                    } else {
                        acc += start to len
                    }
                    acc
                }
                .map { (start, len) -> MediaPart(start, bytes.copyOfRange(start.toInt(), (start + len).toInt())) }
        val file = mediaVideoFile(bytes.size.toULong(), parts)
        val sound = video.run(MediaJob.DECODE_AUDIO, mediaAudioInput(0u, 500_000u, file))
        if (sound !is MediaOutput.Bytes) fail("$sound")
        val pcm = mediaAudio(sound.bytes) ?: fail("no pcm")
        assertEquals(0uL, pcm.startUs)
        assertTrue(pcm.samples.size >= 48_000, "half a second of 16-bit mono")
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

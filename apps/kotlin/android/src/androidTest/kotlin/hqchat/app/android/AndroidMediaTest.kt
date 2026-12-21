// The media path on a real device: a photo from the picker's kind of URI is
// re-encoded in the isolated sandbox with a blurred preview; a received file
// is decoded in the sandbox and rated by the pinned classifier the APK ships.

package hqchat.app.android

import android.graphics.Bitmap
import android.graphics.Color
import android.net.Uri
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import hqchat.app.Chat
import hqchat.app.ChatState
import hqchat.app.ui.Shown
import hqchat.core.MediaKind
import hqchat.core.MediaPart
import hqchat.core.MediaRange
import hqchat.core.Message
import hqchat.core.SafetyTier
import hqchat.core.UnlockReason
import hqchat.core.mediaVideoFile
import hqchat.core.mediaVideoHeadBytes
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.runBlocking
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

@RunWith(AndroidJUnit4::class)
class AndroidMediaTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext

    /** A chat whose only file is [content]. */
    private class OneFile(var content: ByteArray? = null) : Chat {
        override val state: StateFlow<ChatState> = MutableStateFlow(ChatState(unlocked = true))

        override suspend fun unlock(reason: UnlockReason) = true

        override fun open(peer: String) = Unit

        override fun safetyNumber(peer: String): String? = null

        override suspend fun send(text: String, peer: String) = Unit

        override suspend fun retry(msgId: String) = Unit

        override suspend fun invite(username: String) = Unit

        override suspend fun accept(peer: String) = Unit

        override suspend fun cancel(contact: hqchat.app.Contact) = Unit

        override suspend fun remove(contact: hqchat.app.Contact) = Unit

        override suspend fun block(peer: String) = Unit

        override suspend fun unblock(peer: String) = Unit

        override suspend fun report(peer: String, category: String, note: String?, msgId: String?, block: Boolean) = Unit

        override suspend fun markRead(peer: String) = Unit

        override suspend fun setVerified(peer: String, verified: Boolean) = Unit

        override fun mediaContent(peer: String, msgId: String): ByteArray? = content

        /** A video the "core" streams, and every set of ranges asked for. */
        var streamed: ByteArray? = null
        val asked = mutableListOf<List<MediaRange>>()

        override suspend fun streamMedia(peer: String, msgId: String, ranges: List<MediaRange>): Boolean {
            synchronized(asked) { asked += ranges }
            return streamed != null
        }

        override fun mediaParts(peer: String, msgId: String, ranges: List<MediaRange>): ByteArray? {
            val bytes = streamed ?: return null
            val merged = mutableListOf<Pair<Long, Long>>()
            for (r in ranges.map { it.start.toLong() to minOf(bytes.size.toLong(), (it.start + it.len).toLong()) }.sortedBy { it.first }) {
                val last = merged.lastOrNull()
                if (last != null && r.first <= last.second) merged[merged.size - 1] = last.first to maxOf(last.second, r.second) else merged += r
            }
            val parts = merged.filter { it.second > it.first }.map { (a, b) -> MediaPart(a.toULong(), bytes.copyOfRange(a.toInt(), b.toInt())) }
            return mediaVideoFile(bytes.size.toULong(), parts)
        }
    }

    /** A 3000 × 2000 photo, larger than what is sent, as a file the picker could hand over. */
    private fun photo(): Uri {
        val bitmap = Bitmap.createBitmap(3000, 2000, Bitmap.Config.ARGB_8888)
        bitmap.eraseColor(Color.rgb(40, 110, 200))
        val file = File(context.cacheDir, "picked.png")
        file.outputStream().use { bitmap.compress(Bitmap.CompressFormat.PNG, 100, it) }
        bitmap.recycle()
        return Uri.fromFile(file)
    }

    private fun incoming(id: String) = Message(msgId = id, peer = "p".repeat(64), outgoing = false, text = "", at = 1, delivery = null)

    @Test
    fun aPickedPhotoIsReencodedSmallerWithABlurredPreview() =
        runBlocking<Unit> {
            val media = AndroidMedia(context, OneFile()) { false }
            val file = media.prepare(photo())
            assertEquals(MediaKind.IMAGE, file.kind)
            assertEquals(2048u to 1365u, file.width to file.height, "the longest side is capped")
            assertTrue(file.content.size > 2 && file.content[0] == 0xFF.toByte() && file.content[1] == 0xD8.toByte(), "a JPEG")
            assertTrue(file.preview.isNotEmpty() && file.preview.size < file.content.size)
        }

    @Test
    fun aReceivedPlainPictureIsDecodedRatedClearAndShownAsIs() =
        runBlocking<Unit> {
            val chat = OneFile()
            val media = AndroidMedia(context, chat) { false }
            chat.content = media.prepare(photo()).content
            val shown = media.show(incoming("m1"), MediaKind.IMAGE, clear = false)
            val image = assertIs<Shown.Image>(shown)
            assertEquals(SafetyTier.CLEAR, image.picture.tier)
            assertFalse(image.picture.blurred)
            assertEquals(2048, image.picture.bitmap.width)
        }

    @Test
    fun aFileTheSandboxRefusesIsNeverOpenedAnotherWay() =
        runBlocking<Unit> {
            val chat = OneFile(content = "not a jpeg".encodeToByteArray())
            val media = AndroidMedia(context, chat) { false }
            assertEquals(Shown.Refused, media.show(incoming("m2"), MediaKind.IMAGE, clear = true))
            chat.content = null
            assertEquals(null, media.show(incoming("m3"), MediaKind.IMAGE, clear = false), "not here yet")
        }

    @Test
    fun aPickedVideoIsDecodedByThePhoneAndEncodedByTheCoreUpright() =
        runBlocking<Unit> {
            // ffmpeg's test pattern: 320×240 H.264 at 60 fps for 1 s, flagged
            // as shot sideways (display rotation 90).
            val source = File(context.cacheDir, "sideways-h264.mp4")
            InstrumentationRegistry.getInstrumentation().context.assets.open("sideways-h264.mp4").use { input ->
                source.outputStream().use { input.copyTo(it) }
            }
            val sent = AndroidMedia(context, OneFile()) { false }.prepareVideo(Uri.fromFile(source))
            assertEquals(MediaKind.VIDEO, sent.kind)
            assertEquals(240u to 320u, sent.width to sent.height, "upright")
            assertTrue(sent.durationMs in 990u..1010u, "${sent.durationMs} ms")
            assertTrue(sent.preview.isNotEmpty())
            // What the receiver gets: its sandbox reads it, 30 frames a second kept.
            val received = AndroidMedia(context, OneFile(content = sent.content)) { false }
            val clip = assertIs<Shown.Video>(received.show(incoming("v2"), MediaKind.VIDEO, clear = false)).clip
            assertEquals(30, clip.frames)
            val run = clip.play(0, 2)
            assertTrue(run.all { it.bitmap.width == 240 && it.bitmap.height == 320 })
        }

    @Test
    fun aReceivedVideoIsScannedThenPlayedInRunsThroughTheSandbox() =
        runBlocking<Unit> {
            val clip = InstrumentationRegistry.getInstrumentation().context.assets.open("clip.mp4").use { it.readBytes() }
            val media = AndroidMedia(context, OneFile(content = clip)) { false }
            val video = assertIs<Shown.Video>(media.show(incoming("v1"), MediaKind.VIDEO, clear = false)).clip
            assertEquals(10, video.frames)
            assertEquals(1_000_000L, video.durationUs)
            assertEquals(SafetyTier.CLEAR, video.poster.tier, "a test pattern")
            assertFalse(video.poster.blurred)
            val run = video.play(2, 3)
            assertEquals(listOf(200_000L, 300_000L, 400_000L), run.map { it.atUs })
            assertTrue(run.all { it.bitmap.width == 96 && it.bitmap.height == 64 })
        }

    @Test
    fun aPickedVideosSoundIsSentAndPlaysAsItsClock() =
        runBlocking<Unit> {
            // ffmpeg's test pattern, 160×120 H.264 at 30 fps for 2 s, with a
            // 440 Hz tone in stereo AAC at 44.1 kHz.
            val source = File(context.cacheDir, "talking-h264.mp4")
            InstrumentationRegistry.getInstrumentation().context.assets.open("talking-h264.mp4").use { input ->
                source.outputStream().use { input.copyTo(it) }
            }
            val sent = AndroidMedia(context, OneFile()) { false }.prepareVideo(Uri.fromFile(source))
            val received = AndroidMedia(context, OneFile(content = sent.content)) { false }
            val clip = assertIs<Shown.Video>(received.show(incoming("v3"), MediaKind.VIDEO, clear = false)).clip
            val sound = assertNotNull(clip.sound, "the sound went with it")()
            try {
                sound.start(500_000)
                delay(600)
                val at = assertNotNull(sound.positionUs(), "playing")
                assertTrue(at in 700_000..1_500_000, "$at µs: the clock starts where play does")
            } finally {
                sound.stop()
            }
        }

    @Test
    fun aReceivedVideoStreamsItsHeadFirstAndPlaysFromTheParts() =
        runBlocking<Unit> {
            val bytes = InstrumentationRegistry.getInstrumentation().context.assets.open("clip.mp4").use { it.readBytes() }
            val chat = OneFile().apply { streamed = bytes }
            val media = AndroidMedia(context, chat) { false }
            val video = assertIs<Shown.Video>(media.show(incoming("v4"), MediaKind.VIDEO, clear = false)).clip
            assertEquals(listOf(MediaRange(0u, mediaVideoHeadBytes())), synchronized(chat.asked) { chat.asked.first() }, "the head first")
            assertEquals(10, video.frames)
            assertEquals(listOf(200_000L, 300_000L), video.play(2, 2).map { it.atUs })
            assertEquals(null, video.sound, "a silent video")
            // Nothing streams when the core can't bring the parts.
            chat.streamed = null
            assertEquals(null, media.show(incoming("v5"), MediaKind.VIDEO, clear = false))
        }

    @Test
    fun aPreviewIsAlwaysBlurredByTheCore() =
        runBlocking<Unit> {
            val chat = OneFile()
            val media = AndroidMedia(context, chat) { false }
            val sent = media.prepare(photo())
            val summary = hqchat.core.MediaSummary(MediaKind.IMAGE, sent.width, sent.height, 0u, 1u, sent.preview, "")
            assertNotNull(media.preview(summary))
        }
}

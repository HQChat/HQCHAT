// The media path on a real device: a photo from the picker's kind of URI is
// re-encoded in the isolated sandbox with a blurred preview; a received
// picture is decoded in the sandbox and rated by the pinned classifier the APK
// ships; a video is exported by Media3, checked by the sandbox, rated still by
// still and played from memory by Media3's player.

package hqchat.app.android

import android.graphics.Bitmap
import android.graphics.Color
import android.net.Uri
import androidx.media3.common.Player
import androidx.media3.exoplayer.ExoPlayer
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import hqchat.app.Chat
import hqchat.app.ChatState
import hqchat.app.ui.Shown
import hqchat.core.MediaKind
import hqchat.core.Message
import hqchat.core.OutgoingFile
import hqchat.core.SafetyTier
import hqchat.core.UnlockReason
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import kotlin.test.assertEquals
import kotlin.test.assertFails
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

    private fun asset(name: String): ByteArray = InstrumentationRegistry.getInstrumentation().context.assets.open(name).use { it.readBytes() }

    /** A test video as a file the picker could hand over. */
    private fun picked(name: String): Uri {
        val file = File(context.cacheDir, name)
        file.writeBytes(asset(name))
        return Uri.fromFile(file)
    }

    /** What a prepared video sends: its export, read as the core reads it, then removed as the store removes it. */
    private fun sent(file: OutgoingFile): ByteArray {
        val export = File(assertNotNull(file.path))
        return export.readBytes().also { assertTrue(export.delete()) }
    }

    private fun holds(
        file: ByteArray,
        text: String,
    ): Boolean = String(file, Charsets.ISO_8859_1).contains(text)

    /** [check] on the main thread, where a player is used. */
    private fun <T> onMain(check: () -> T): T {
        var out: Result<T>? = null
        InstrumentationRegistry.getInstrumentation().runOnMainSync { out = runCatching(check) }
        return out!!.getOrThrow()
    }

    private fun await(
        what: String,
        seconds: Int = 20,
        check: () -> Boolean,
    ) {
        val until = System.nanoTime() + seconds * 1_000_000_000L
        while (!onMain(check)) {
            assertTrue(System.nanoTime() < until, "waited $seconds s for: $what")
            Thread.sleep(50)
        }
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
    fun aPickedVideoIsExportedByThePhoneUprightAndStaysOneFileToSend() =
        runBlocking<Unit> {
            // ffmpeg's test pattern: 320×240 H.264 at 60 fps for 1 s, flagged
            // as shot sideways (display rotation 90).
            val sent = AndroidMedia(context, OneFile()) { false }.prepareVideo(picked("sideways-h264.mp4"))
            assertEquals(MediaKind.VIDEO, sent.kind)
            assertEquals(240u to 320u, sent.width to sent.height, "upright")
            assertTrue(sent.durationMs in 900u..1100u, "${sent.durationMs} ms")
            assertTrue(sent.preview.isNotEmpty())
            // The export is what goes to the core, from the disk: nothing of it is held here.
            val export = File(assertNotNull(sent.path))
            assertEquals(0, sent.content.size)
            assertEquals(listOf(export), File(context.cacheDir, "outgoing-video").listFiles()?.toList(), "one file, the export")
            // One that was never sent goes when the next is made, an hour on.
            assertTrue(export.setLastModified(System.currentTimeMillis() - 2 * 60 * 60 * 1000L))
            val next = AndroidMedia(context, OneFile()) { false }.prepareVideo(picked("sideways-h264.mp4"))
            assertFalse(export.exists(), "the unsent export is gone")
            val content = sent(next)
            // A pick that is no video leaves no file.
            val text = File(context.cacheDir, "text.mp4").apply { writeText("not a video") }
            assertFails { AndroidMedia(context, OneFile()) { false }.prepareVideo(Uri.fromFile(text)) }
            assertEquals(0, File(context.cacheDir, "outgoing-video").listFiles()?.size, "nothing left of it")
            // What the receiver gets: its check lets it through, upright, with a player.
            val received = AndroidMedia(context, OneFile(content = content)) { false }
            val clip = assertIs<Shown.Video>(received.show(incoming("v2"), MediaKind.VIDEO, clear = false)).clip
            assertEquals(240 to 320, clip.poster.bitmap.width to clip.poster.bitmap.height)
            assertTrue(clip.durationUs in 900_000L..1_100_000L, "${clip.durationUs} µs")
            assertNotNull(clip.player)
        }

    @Test
    fun anExportSaysHowFarItIsAndStoppingItLeavesNoFile() =
        runBlocking<Unit> {
            val exports = File(context.cacheDir, "outgoing-video")
            exports.deleteRecursively()
            val media = AndroidMedia(context, OneFile()) { false }
            val heard = java.util.concurrent.CopyOnWriteArrayList<Float>()
            val sent = media.prepareVideo(picked("talking-h264.mp4")) { heard += it }
            assertTrue(heard.all { it in 0f..1f }, "$heard")
            assertEquals(heard.sorted(), heard.toList(), "only ever forward")
            assertEquals(1f, heard.last(), "all of it by the end")
            assertTrue(File(assertNotNull(sent.path)).delete())
            // Stopped at the first word of its progress: it ends there, with nothing kept.
            lateinit var work: Job
            work = launch(start = CoroutineStart.LAZY) { media.prepareVideo(picked("talking-h264.mp4")) { work.cancel() } }
            work.join()
            assertTrue(work.isCancelled)
            assertEquals(0, exports.listFiles()?.size ?: 0, "nothing left of a stopped export")
        }

    @Test
    fun nothingOfThePickGoesOutButItsPictureAndSoundEncodedAgain() =
        runBlocking<Unit> {
            // 1280×960 for 1 s, with a place, a title and 5.1 sound at 44.1 kHz.
            val pick = asset("tagged-h264.mp4")
            // The place is in a `loci` box, as numbers; the title is plain text.
            assertTrue(holds(pick, "loci") && holds(pick, "hqchat test clip"), "the pick says where it was shot and what it is called")
            val media = AndroidMedia(context, OneFile()) { false }
            val sent = media.prepareVideo(picked("tagged-h264.mp4"))
            val out = sent(sent)
            for (trace in listOf("loci", "hqchat test clip", "udta")) assertFalse(holds(out, trace), "$trace went out")
            assertEquals(960u to 720u, sent.width to sent.height, "scaled down to 720 on the short side")
            val info = assertNotNull(media.checkedVideo(out))
            assertEquals(48_000 to 2, info.audioRate.toInt() to info.audioChannels.toInt(), "the sound, mixed to stereo")
            // The pick as it was is what the receiver's check refuses.
            val asItWas = AndroidMedia(context, OneFile(content = pick)) { false }
            assertEquals(Shown.Refused, asItWas.show(incoming("v6"), MediaKind.VIDEO, clear = false))
        }

    @Test
    fun aSmallPickKeepsItsSizeAndItsSound() =
        runBlocking<Unit> {
            // 160×120 at 30 fps for 2 s, with a 440 Hz tone in stereo AAC at 44.1 kHz.
            val media = AndroidMedia(context, OneFile()) { false }
            val sent = media.prepareVideo(picked("talking-h264.mp4"))
            assertEquals(160u to 120u, sent.width to sent.height, "never scaled up")
            assertTrue(sent.durationMs in 1900u..2100u, "${sent.durationMs} ms")
            val info = assertNotNull(media.checkedVideo(sent(sent)))
            assertEquals(48_000 to 2, info.audioRate.toInt() to info.audioChannels.toInt())
        }

    @Test
    fun aReceivedVideoIsCheckedRatedAndGivenAPlayer() =
        runBlocking<Unit> {
            // 96×64 H.264 with sound, 10 frames in a second (the core's fixture).
            val media = AndroidMedia(context, OneFile(content = asset("h264.mp4"))) { false }
            val video = assertIs<Shown.Video>(media.show(incoming("v1"), MediaKind.VIDEO, clear = false)).clip
            assertTrue(video.durationUs in 900_000L..1_100_000L, "${video.durationUs} µs")
            assertEquals(SafetyTier.CLEAR, video.poster.tier, "a test pattern")
            assertFalse(video.poster.blurred)
            assertEquals(96 to 64, video.poster.bitmap.width to video.poster.bitmap.height)
            assertNotNull(video.player)
        }

    @Test
    fun aVideoTheCheckRefusesNeverReachesThePhonesDecoder() =
        runBlocking<Unit> {
            for (name in listOf("h264-text-track.mp4", "h264-444.mp4")) {
                val media = AndroidMedia(context, OneFile(content = asset(name))) { false }
                assertEquals(Shown.Refused, media.show(incoming(name), MediaKind.VIDEO, clear = false), name)
            }
            val chat = OneFile()
            assertEquals(null, AndroidMedia(context, chat) { false }.show(incoming("v5"), MediaKind.VIDEO, clear = false), "not here yet")
        }

    @Test
    fun aVideoHeldInMemoryPlaysAndSeeksInThePhonesPlayer() {
        val video = asset("talking-h264.mp4")
        val player: ExoPlayer = onMain { memoryPlayer(context, video) }
        try {
            await("the player to be ready") { player.playbackState == Player.STATE_READY }
            assertTrue(onMain { player.duration } in 1900L..2100L)
            assertEquals(160 to 120, onMain { player.videoFormat?.let { it.width to it.height } })
            onMain {
                player.seekTo(1000)
                player.play()
            }
            await("play from where it was sought") { player.currentPosition >= 1500 }
            await("the end") { player.playbackState == Player.STATE_ENDED }
        } finally {
            onMain { player.release() }
        }
    }
}

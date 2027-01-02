package hqchat.app.android

import android.content.Context
import android.graphics.Bitmap
import android.graphics.ColorSpace
import android.graphics.ImageDecoder
import android.net.Uri
import android.util.LruCache
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.runtime.Composable
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import hqchat.app.AppError
import hqchat.app.Chat
import hqchat.app.ui.Clip
import hqchat.app.ui.MediaSupport
import hqchat.app.ui.Picker
import hqchat.app.ui.Picture
import hqchat.app.ui.Preparing
import hqchat.app.ui.Shown
import hqchat.core.MediaJob
import hqchat.core.MediaKind
import hqchat.core.MediaOutput
import hqchat.core.MediaPart
import hqchat.core.MediaSummary
import hqchat.core.MediaVideoInfo
import hqchat.core.Message
import hqchat.core.OutgoingFile
import hqchat.core.SafetyEngine
import hqchat.core.SafetyTier
import hqchat.core.android.media.MediaSandbox
import hqchat.core.mediaImageInput
import hqchat.core.mediaReceivedLimits
import hqchat.core.mediaSendLimits
import hqchat.core.mediaVideoFile
import hqchat.core.mediaVideoInfo
import hqchat.core.mediaVideoLimits
import hqchat.core.safetyBlur
import hqchat.core.videoSendLimits
import kotlinx.coroutines.Job
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import kotlinx.coroutines.withContext
import java.io.File
import java.nio.ByteBuffer
import java.util.concurrent.ConcurrentHashMap

/**
 * Media on Android. Someone else's picture is decoded only in [MediaSandbox]
 * (a new isolated process per job), rated by the safety engine in the core,
 * and blurred by the core before any of its pixels become a bitmap. Someone
 * else's video is decoded by the phone, as Media3's player does it, once the
 * sandbox has checked the whole file's structure and the safety engine has
 * rated stills taken along it. The user's own photo or video comes from the
 * system picker, which runs outside the app; a photo is re-encoded in the
 * sandbox and a video exported by Media3 before it is sent: no metadata
 * survives either.
 */
class AndroidMedia(
    context: Context,
    private val chat: Chat,
    private val neverShow: () -> Boolean,
) : MediaSupport {
    private val app = context.applicationContext
    private val sandbox = MediaSandbox(app)

    /** The same sandbox with the caps of video jobs (a whole video file as input, a longer deadline). */
    private val videoSandbox = MediaSandbox(app, mediaVideoLimits())

    /** Pictures from others, and previews: refused above what HQChat sends. */
    private val receivedSandbox = MediaSandbox(app, mediaReceivedLimits())

    /** A message's file as the core keeps it: a group's is read by its group, never by who wrote it. */
    private fun content(message: Message): ByteArray? =
        message.group?.let { chat.groupMediaContent(it, message.msgId) } ?: chat.mediaContent(message.peer, message.msgId)

    /** Few workers at once: each is a process of its own. */
    private val workers = Semaphore(2)
    private val anyway = ConcurrentHashMap.newKeySet<String>()

    /** Decoded pictures, by message and whether clear, within a memory budget. */
    private val pictures =
        object : LruCache<String, Picture>(CACHE_BYTES) {
            override fun sizeOf(
                key: String,
                value: Picture,
            ): Int = value.bitmap.width * value.bitmap.height * 4
        }

    /** Checked videos, by message and whether clear: the poster and the verdict, never the file. */
    private val clips =
        object : LruCache<String, Clip>(CACHE_BYTES / 2) {
            override fun sizeOf(
                key: String,
                value: Clip,
            ): Int = value.poster.bitmap.width * value.poster.bitmap.height * 4
        }

    /** The sandbox proved isolated on this phone, once; nothing of anyone else's is decoded before. */
    @Volatile private var proven: Boolean? = null

    /** The pinned classifier, loaded once from the model the app ships. */
    private val classifier: SafetyEngine by lazy { SafetyEngine(app.assets.open(MODEL_ASSET).use { it.readBytes() }) }

    override val neverShowSensitive: Boolean get() = neverShow()

    override fun shownAnyway(msgId: String): Boolean = msgId in anyway

    override fun showAnyway(msgId: String) {
        anyway += msgId
    }

    override suspend fun show(
        message: Message,
        kind: MediaKind,
        clear: Boolean,
    ): Shown? =
        withContext(Dispatchers.IO) {
            try {
                val content = content(message) ?: return@withContext null
                when (kind) {
                    MediaKind.IMAGE -> Shown.Image(picture(message, content, clear))
                    MediaKind.VIDEO -> clip(message, content, clear)
                    MediaKind.TEXT ->
                        when (val out = run(MediaJob.CLEAN_TEXT, content)) {
                            is MediaOutput.Bytes -> Shown.Text(out.bytes.decodeToString())
                            else -> Shown.Refused
                        }
                    else -> Shown.NotYet
                }
            } catch (e: CancellationException) {
                throw e
            } catch (_: AppError) {
                null
            } catch (_: Exception) {
                // A file the sandbox or the core refuses is never opened another way.
                Shown.Refused
            }
        }

    private suspend fun picture(
        message: Message,
        content: ByteArray,
        clear: Boolean,
    ): Picture {
        // The user's own photo is shown as sent; someone else's as the core rates it.
        val wantClear = message.outgoing || (clear && !neverShow())
        val key = "${message.msgId}:$wantClear"
        pictures.get(key)?.let { return it }
        val image =
            run(MediaJob.DECODE_JPEG, content, receivedSandbox) as? MediaOutput.Image
                ?: throw IllegalStateException("not a picture")
        val tier = if (message.outgoing) SafetyTier.CLEAR else classifier.review(image.width, image.height, image.pixels).tier
        val blurred = tier != SafetyTier.CLEAR && !wantClear
        val pixels = if (blurred) safetyBlur(image.width, image.height, image.pixels) else image.pixels
        return Picture(bitmap(image.width, image.height, pixels), tier, blurred).also { pictures.put(key, it) }
    }

    /**
     * A video, checked before the phone's player gets it. The sandbox reads
     * the whole file's structure without decoding a frame, and refuses
     * anything but one picture track in H.264 or AV1, at most one of sound,
     * no metadata, within the caps. The phone's decoder then gives the frame
     * on screen every two seconds, each rated by the safety engine: one
     * flagged still blurs the poster, and the video has no player until
     * "show anyway".
     */
    private suspend fun clip(
        message: Message,
        content: ByteArray,
        clear: Boolean,
    ): Shown {
        val wantClear = message.outgoing || (clear && !neverShow())
        val key = "${message.msgId}:$wantClear"
        clips.get(key)?.let { return Shown.Video(it) }
        val info = checkedVideo(content) ?: throw IllegalStateException("not a video")
        val duration = info.durationUs.toLong()
        val stills =
            try {
                VideoStills(content)
            } catch (_: RuntimeException) {
                return Shown.Unplayable
            }
        val (first, tier) =
            stills.use {
                val first = it.frame(0, minOf(POSTER_SIDE, longestSide(info)), exact = false) ?: return Shown.Unplayable
                // A still the phone can't give is a part of the video nobody rated: it is not played.
                val tier = if (message.outgoing) SafetyTier.CLEAR else rated(it, info) ?: return Shown.Unplayable
                first to tier
            }
        val blurred = tier != SafetyTier.CLEAR && !wantClear
        val poster =
            try {
                val pixels = rgba(first)
                val (w, h) = first.width.toUInt() to first.height.toUInt()
                Picture(bitmap(w, h, if (blurred) safetyBlur(w, h, pixels) else pixels), tier, blurred)
            } finally {
                first.recycle()
            }
        val player: (@Composable (Modifier) -> Unit)? =
            if (blurred) null else ({ modifier -> VideoPlayer(modifier) { content(message) } })
        return Shown.Video(Clip(poster, duration, player).also { clips.put(key, it) })
    }

    /** The most severe rating among the frames on screen every two seconds; null when the phone can't give one of them. */
    private suspend fun rated(
        stills: VideoStills,
        info: MediaVideoInfo,
    ): SafetyTier? {
        val side = minOf(STILL_SIDE, longestSide(info))
        var worst = SafetyTier.CLEAR
        var at = 0L
        while (at < info.durationUs.toLong()) {
            currentCoroutineContext().ensureActive()
            val still = stills.frame(at, side, exact = true) ?: return null
            val tier =
                try {
                    classifier.review(still.width.toUInt(), still.height.toUInt(), rgba(still)).tier
                } finally {
                    still.recycle()
                }
            if (rank(tier) > rank(worst)) worst = tier
            at += STILL_EVERY_US
        }
        return worst
    }

    /**
     * What the sandbox reads of a whole video file's structure: its size,
     * length and sound. Throws when the sandbox refuses the file.
     */
    internal suspend fun checkedVideo(content: ByteArray): MediaVideoInfo? {
        val file = mediaVideoFile(content.size.toULong(), listOf(MediaPart(0u, content)))
        val out = run(MediaJob.CHECK_VIDEO, file, videoSandbox) as? MediaOutput.Bytes ?: return null
        return mediaVideoInfo(out.bytes)
    }

    override suspend fun preview(summary: MediaSummary): ImageBitmap? =
        withContext(Dispatchers.IO) {
            try {
                val image = run(MediaJob.DECODE_JPEG, summary.preview, receivedSandbox) as? MediaOutput.Image ?: return@withContext null
                // The sender says it is blurred; the core blurs it again, whatever it is.
                bitmap(image.width, image.height, safetyBlur(image.width, image.height, image.pixels))
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                null
            }
        }

    @Composable
    override fun rememberPicker(
        preparing: (Preparing) -> Unit,
        send: suspend (OutgoingFile) -> Unit,
        failed: (String) -> Unit,
    ): Picker {
        val scope = rememberCoroutineScope()
        // The file being made ready, to stop it.
        val work = remember { mutableStateOf<Job?>(null) }
        val launcher =
            rememberLauncherForActivityResult(ActivityResultContracts.PickVisualMedia()) { uri ->
                if (uri == null) return@rememberLauncherForActivityResult
                work.value =
                    scope.launch {
                        val video = app.contentResolver.getType(uri)?.startsWith("video/") == true
                        val kind = if (video) MediaKind.VIDEO else MediaKind.IMAGE
                        preparing(Preparing(kind))
                        val file =
                            try {
                                if (video) prepareVideo(uri) { preparing(Preparing(kind, it)) } else prepare(uri)
                            } catch (e: CancellationException) {
                                throw e
                            } catch (_: VideoTooLong) {
                                failed("Videos can be up to ${videoSendLimits().maxDurationMs.toInt() / 1000} seconds long.")
                                return@launch
                            } catch (_: Exception) {
                                null
                            }
                        // From here it is sent: cancelling stops nothing.
                        work.value = null
                        when {
                            file != null -> send(file)
                            video -> failed("That video couldn't be prepared for sending.")
                            else -> failed("That photo couldn't be prepared for sending.")
                        }
                    }
            }
        return Picker(
            open = { launcher.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageAndVideo)) },
            cancel = {
                work.value?.cancel()
                work.value = null
            },
        )
    }

    /** The picked photo, decoded with rotation applied, re-encoded in the sandbox, with a blurred preview. */
    internal suspend fun prepare(uri: Uri): OutgoingFile =
        withContext(Dispatchers.IO) {
            val longest = mediaSendLimits().longestSide.toInt()
            val photo =
                ImageDecoder.decodeBitmap(ImageDecoder.createSource(app.contentResolver, uri)) { decoder, info, _ ->
                    decoder.allocator = ImageDecoder.ALLOCATOR_SOFTWARE
                    decoder.setTargetColorSpace(ColorSpace.get(ColorSpace.Named.SRGB))
                    val (w, h) = fit(info.size.width, info.size.height, longest)
                    decoder.setTargetSize(w, h)
                }
            try {
                val jpeg = encode(photo.width, photo.height, rgba(photo))
                OutgoingFile(MediaKind.IMAGE, jpeg, preview(photo), photo.width.toUInt(), photo.height.toUInt(), 0u, "")
            } finally {
                photo.recycle()
            }
        }

    /**
     * The picked video, exported by Media3 (see [exportVideo]): H.264 and
     * AAC in a new MP4 that carries nothing else of the original, its first
     * minute, at a size and bitrate a chat can carry. The core's structure
     * check then reads the result, as it will on the receiver's phone, and
     * the phone gives its first frame for the blurred preview. The export
     * stays a file in the app's own cache ([OutgoingFile.path]): the core
     * reads it from there a piece at a time, and the store removes it once
     * it has. An export nobody sent goes with the next one made an hour on.
     * [progress] hears how far the export is, from 0 to 1, on the main
     * thread; cancelling stops the export and removes what it wrote.
     */
    internal suspend fun prepareVideo(
        uri: Uri,
        progress: (Float) -> Unit = {},
    ): OutgoingFile {
        val longest = videoSendLimits().maxDurationMs.toLong()
        val pick = withContext(Dispatchers.IO) { pickedVideo(app, uri) }
        // A minute and a few frames is still a minute: the export keeps the first 60 s.
        if (pick.durationMs > longest + 1000) throw VideoTooLong()
        val dir = File(app.cacheDir, "outgoing-video")
        val out = File(dir, "${java.util.UUID.randomUUID()}.mp4")
        var kept = false
        try {
            withContext(Dispatchers.IO) {
                // Whatever an export that was cut short or never sent left
                // behind goes first; one made just now may still be going out.
                val old = System.currentTimeMillis() - STALE_EXPORT_MS
                dir.listFiles()?.filter { it.lastModified() < old }?.forEach { it.deleteRecursively() }
                if (!dir.isDirectory && !dir.mkdirs()) throw IllegalStateException("no room for the export")
            }
            exportVideo(app, uri, out, firstMs = longest.takeIf { pick.durationMs > it }, pick, progress)
            return withContext(Dispatchers.IO) {
                val content = out.readBytes()
                val info = checkedVideo(content) ?: throw IllegalStateException("not a video")
                val poster =
                    VideoStills(content).use { it.frame(0, minOf(POSTER_SIDE, longestSide(info)), exact = false) }
                        ?: throw IllegalStateException("no first frame")
                try {
                    // The file says how the picture is stored; the frame, how it stands.
                    val turned = (poster.width > poster.height) != (info.width > info.height)
                    val (w, h) = if (turned) info.height to info.width else info.width to info.height
                    val file =
                        OutgoingFile(
                            MediaKind.VIDEO,
                            ByteArray(0),
                            preview(poster),
                            w,
                            h,
                            (info.durationUs / 1000u).toUInt(),
                            "",
                            out.path,
                        )
                    kept = true
                    file
                } finally {
                    poster.recycle()
                }
            }
        } finally {
            if (!kept) withContext(NonCancellable + Dispatchers.IO) { out.delete() }
        }
    }

    /** A small blurred JPEG of [picture], for the message before the file arrives. */
    private suspend fun preview(picture: Bitmap): ByteArray {
        val (pw, ph) = fit(picture.width, picture.height, PREVIEW_SIDE)
        val small = Bitmap.createScaledBitmap(picture, pw, ph, true)
        return try {
            encode(pw, ph, safetyBlur(pw.toUInt(), ph.toUInt(), rgba(small)))
        } finally {
            if (small !== picture) small.recycle()
        }
    }

    /** The pick is longer than a sent video may be. */
    private class VideoTooLong : Exception()

    private suspend fun encode(
        width: Int,
        height: Int,
        rgba: ByteArray,
    ): ByteArray =
        when (val out = run(MediaJob.ENCODE_JPEG, mediaImageInput(width.toUInt(), height.toUInt(), rgba))) {
            is MediaOutput.Bytes -> out.bytes
            else -> throw IllegalStateException("the encoder answered something else")
        }

    /** One job in a new isolated worker, once the sandbox has proven itself on this phone. */
    private suspend fun run(
        job: MediaJob,
        input: ByteArray,
        box: MediaSandbox = sandbox,
    ): MediaOutput =
        workers.withPermit {
            if (proven == null) proven = runCatching { sandbox.selfTest() }.isSuccess
            if (proven != true) throw IllegalStateException("the media sandbox does not run isolated on this phone")
            box.run(job, input)
        }

    private fun rgba(bitmap: Bitmap): ByteArray {
        val argb = if (bitmap.config == Bitmap.Config.ARGB_8888) bitmap else bitmap.copy(Bitmap.Config.ARGB_8888, false)
        // ARGB_8888 lies in memory as R, G, B, A: the order the core takes.
        val out = ByteBuffer.allocate(argb.byteCount)
        argb.copyPixelsToBuffer(out)
        if (argb !== bitmap) argb.recycle()
        return out.array()
    }

    private fun bitmap(
        width: UInt,
        height: UInt,
        rgba: ByteArray,
    ): ImageBitmap =
        Bitmap.createBitmap(width.toInt(), height.toInt(), Bitmap.Config.ARGB_8888).apply {
            copyPixelsFromBuffer(ByteBuffer.wrap(rgba))
        }.asImageBitmap()

    private companion object {
        /** Installed by the build from native/safety-model (see build.gradle.kts). */
        const val MODEL_ASSET = "safety/nsfw-mobilenet-v2-224.tflite"
        const val CACHE_BYTES = 48 * 1024 * 1024
        const val PREVIEW_SIDE = 32

        /** The longest side of a video's poster, in pixels. */
        const val POSTER_SIDE = 960

        /** An export still in the cache after this long was never sent. */
        const val STALE_EXPORT_MS = 60 * 60 * 1000L

        /** The longest side of a still the safety engine rates, in pixels. */
        const val STILL_SIDE = 448

        /** A still is rated this often along a video. */
        const val STILL_EVERY_US = 2_000_000L

        /** The longest side of the picture as the file stores it; a still is never asked for larger. */
        fun longestSide(info: MediaVideoInfo): Int = maxOf(info.width, info.height).toInt().coerceAtLeast(1)

        /** Safety tiers from least to most severe. */
        fun rank(tier: SafetyTier): Int =
            when (tier) {
                SafetyTier.CLEAR -> 0
                SafetyTier.SENSITIVE -> 1
                SafetyTier.EXPLICIT -> 2
            }

        /** [w] × [h] scaled so the longest side is at most [longest], never up. */
        fun fit(
            w: Int,
            h: Int,
            longest: Int,
        ): Pair<Int, Int> {
            val side = maxOf(w, h)
            if (side <= longest || side <= 0) return w.coerceAtLeast(1) to h.coerceAtLeast(1)
            return (w.toLong() * longest / side).toInt().coerceAtLeast(1) to (h.toLong() * longest / side).toInt().coerceAtLeast(1)
        }
    }
}

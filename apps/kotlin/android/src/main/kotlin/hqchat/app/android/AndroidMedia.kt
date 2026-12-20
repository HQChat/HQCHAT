package hqchat.app.android

import android.content.Context
import android.graphics.Bitmap
import android.graphics.ColorSpace
import android.graphics.ImageDecoder
import android.graphics.ImageFormat
import android.media.Image
import android.media.MediaCodec
import android.media.MediaCodecInfo
import android.media.MediaExtractor
import android.media.MediaFormat
import android.net.Uri
import android.util.LruCache
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.runtime.Composable
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import hqchat.app.Chat
import hqchat.app.ui.Clip
import hqchat.app.ui.MediaSupport
import hqchat.app.ui.Picture
import hqchat.app.ui.Shown
import hqchat.app.ui.VideoFrame
import hqchat.core.MediaJob
import hqchat.core.MediaKind
import hqchat.core.MediaOutput
import hqchat.core.MediaSummary
import hqchat.core.Message
import hqchat.core.OutgoingFile
import hqchat.core.SafetyEngine
import hqchat.core.SafetyTier
import hqchat.core.SourceFrame
import hqchat.core.SourcePlane
import hqchat.core.VideoEncoder
import hqchat.core.android.media.MediaSandbox
import hqchat.core.mediaImageInput
import hqchat.core.mediaSendLimits
import hqchat.core.mediaVideoDecodeInput
import hqchat.core.mediaVideoInfo
import hqchat.core.mediaVideoLimits
import hqchat.core.safetyBlur
import hqchat.core.videoSendLimits
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import kotlinx.coroutines.withContext
import java.nio.ByteBuffer
import java.util.concurrent.ConcurrentHashMap

/**
 * Media on Android. Someone else's file is decoded only in [MediaSandbox]
 * (a new isolated process per job), rated by the safety engine in the core,
 * and blurred by the core before any of its pixels become a bitmap. The
 * user's own photo comes from the system picker, which runs outside the app,
 * and is re-encoded in the sandbox before it is sent: no metadata survives.
 */
class AndroidMedia(
    context: Context,
    private val chat: Chat,
    private val neverShow: () -> Boolean,
) : MediaSupport {
    private val app = context.applicationContext
    private val sandbox = MediaSandbox(app)

    /** The same sandbox with the caps of video jobs (larger runs of output, longer deadline). */
    private val videoSandbox = MediaSandbox(app, mediaVideoLimits())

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
            val content = chat.mediaContent(message.peer, message.msgId) ?: return@withContext null
            try {
                when (kind) {
                    MediaKind.IMAGE -> Shown.Image(picture(message, content, clear))
                    MediaKind.VIDEO -> Shown.Video(clip(message, content, clear))
                    MediaKind.TEXT ->
                        when (val out = run(MediaJob.CLEAN_TEXT, content)) {
                            is MediaOutput.Bytes -> Shown.Text(out.bytes.decodeToString())
                            else -> Shown.Refused
                        }
                    else -> Shown.NotYet
                }
            } catch (e: CancellationException) {
                throw e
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
        val image = run(MediaJob.DECODE_JPEG, content) as? MediaOutput.Image ?: throw IllegalStateException("not a picture")
        val tier = if (message.outgoing) SafetyTier.CLEAR else classifier.review(image.width, image.height, image.pixels).tier
        val blurred = tier != SafetyTier.CLEAR && !wantClear
        val pixels = if (blurred) safetyBlur(image.width, image.height, image.pixels) else image.pixels
        return Picture(bitmap(image.width, image.height, pixels), tier, blurred).also { pictures.put(key, it) }
    }

    /**
     * A video, checked before it plays: its size and length from the
     * sandbox, then every keyframe, scaled down, rated by the safety engine.
     * One flagged keyframe blurs the whole video, poster and every frame.
     */
    private suspend fun clip(
        message: Message,
        content: ByteArray,
        clear: Boolean,
    ): Clip {
        val wantClear = message.outgoing || (clear && !neverShow())
        val probe = run(MediaJob.PROBE_VIDEO, content, videoSandbox) as? MediaOutput.Bytes ?: throw IllegalStateException("no probe")
        val info = mediaVideoInfo(probe.bytes) ?: throw IllegalStateException("not a video")
        val keys = run(MediaJob.VIDEO_KEYFRAMES, content, videoSandbox) as? MediaOutput.Video ?: throw IllegalStateException("no keyframes")
        val keyBytes = keys.width.toInt() * keys.height.toInt() * 4
        val frames = List(keys.timesUs.size) { i -> keys.pixels.copyOfRange(i * keyBytes, (i + 1) * keyBytes) }
        val tier =
            if (message.outgoing) {
                SafetyTier.CLEAR
            } else {
                frames.map { classifier.review(keys.width, keys.height, it).tier }.maxByOrNull(::rank) ?: SafetyTier.CLEAR
            }
        val blurred = tier != SafetyTier.CLEAR && !wantClear
        val shown = { w: UInt, h: UInt, rgba: ByteArray -> bitmap(w, h, if (blurred) safetyBlur(w, h, rgba) else rgba) }
        val poster = Picture(shown(keys.width, keys.height, frames.first()), tier, blurred)
        val frameBytes = info.width.toLong() * info.height.toLong() * 4
        val perRun = (mediaVideoLimits().maxOutputBytes.toLong() / frameBytes).coerceIn(1, MAX_RUN.toLong()).toInt()
        val play: suspend (Int, Int) -> List<VideoFrame> = { first, count ->
            withContext(Dispatchers.IO) {
                val input = mediaVideoDecodeInput(first.toUInt(), count.toUInt(), content)
                val out = run(MediaJob.DECODE_VIDEO, input, videoSandbox) as? MediaOutput.Video ?: throw IllegalStateException("no frames")
                val size = out.width.toInt() * out.height.toInt() * 4
                out.timesUs.mapIndexed { i, at ->
                    VideoFrame(at.toLong(), shown(out.width, out.height, out.pixels.copyOfRange(i * size, (i + 1) * size)))
                }
            }
        }
        return Clip(poster, info.frames.toInt(), info.durationUs.toLong(), perRun, play)
    }

    override suspend fun preview(summary: MediaSummary): ImageBitmap? =
        withContext(Dispatchers.IO) {
            try {
                val image = run(MediaJob.DECODE_JPEG, summary.preview) as? MediaOutput.Image ?: return@withContext null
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
        preparing: (MediaKind) -> Unit,
        send: suspend (OutgoingFile) -> Unit,
        failed: (String) -> Unit,
    ): () -> Unit {
        val scope = rememberCoroutineScope()
        val launcher =
            rememberLauncherForActivityResult(ActivityResultContracts.PickVisualMedia()) { uri ->
                if (uri == null) return@rememberLauncherForActivityResult
                scope.launch {
                    val video = app.contentResolver.getType(uri)?.startsWith("video/") == true
                    preparing(if (video) MediaKind.VIDEO else MediaKind.IMAGE)
                    val file =
                        try {
                            if (video) prepareVideo(uri) else prepare(uri)
                        } catch (e: CancellationException) {
                            throw e
                        } catch (_: VideoTooLong) {
                            failed("Videos can be up to ${videoSendLimits().maxDurationMs.toInt() / 1000} seconds long.")
                            return@launch
                        } catch (_: Exception) {
                            null
                        }
                    when {
                        file != null -> send(file)
                        video -> failed("That video couldn't be prepared for sending.")
                        else -> failed("That photo couldn't be prepared for sending.")
                    }
                }
            }
        return { launcher.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageAndVideo)) }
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
     * The picked video, decoded by the platform's own decoder (the user's
     * pick, so no sandbox), its frames turned upright, scaled, encoded to AV1
     * and written to a metadata-free MP4 by the core, with a blurred preview of
     * the first frame. No sound yet.
     */
    internal suspend fun prepareVideo(uri: Uri): OutgoingFile =
        withContext(Dispatchers.IO) {
            val extractor = MediaExtractor()
            var decoder: MediaCodec? = null
            try {
                extractor.setDataSource(app, uri, null)
                val track =
                    (0 until extractor.trackCount).firstOrNull {
                        extractor.getTrackFormat(it).getString(MediaFormat.KEY_MIME)?.startsWith("video/") == true
                    } ?: throw IllegalArgumentException("no video track")
                val format = extractor.getTrackFormat(track)
                val longest = videoSendLimits().maxDurationMs.toLong() * 1000
                // A minute and a few frames is still a minute: the core keeps the first 60 s.
                if (format.containsKey(MediaFormat.KEY_DURATION) && format.getLong(MediaFormat.KEY_DURATION) > longest + 1_000_000) {
                    throw VideoTooLong()
                }
                val rotation = if (format.containsKey(MediaFormat.KEY_ROTATION)) format.getInteger(MediaFormat.KEY_ROTATION).mod(360) else 0
                extractor.selectTrack(track)
                val mime = format.getString(MediaFormat.KEY_MIME) ?: throw IllegalArgumentException("no type")
                format.setInteger(MediaFormat.KEY_COLOR_FORMAT, MediaCodecInfo.CodecCapabilities.COLOR_FormatYUV420Flexible)
                val codec = MediaCodec.createDecoderByType(mime).also { decoder = it }
                codec.configure(format, null, null, 0)
                codec.start()
                val done = decodeInto(extractor, codec, rotation).finish()
                val poster =
                    Bitmap.createBitmap(done.width.toInt(), done.height.toInt(), Bitmap.Config.ARGB_8888).apply {
                        copyPixelsFromBuffer(ByteBuffer.wrap(done.poster))
                    }
                try {
                    OutgoingFile(MediaKind.VIDEO, done.mp4, preview(poster), done.width, done.height, done.durationMs, "")
                } finally {
                    poster.recycle()
                }
            } finally {
                decoder?.let {
                    runCatching { it.stop() }
                    it.release()
                }
                extractor.release()
            }
        }

    /** Feeds the extractor's samples to [codec] and its frames to a new encoder, until the end or a full minute. */
    private suspend fun decodeInto(
        extractor: MediaExtractor,
        codec: MediaCodec,
        rotation: Int,
    ): VideoEncoder {
        val info = MediaCodec.BufferInfo()
        var encoder: VideoEncoder? = null
        var inputDone = false
        while (true) {
            currentCoroutineContext().ensureActive()
            if (!inputDone) {
                val i = codec.dequeueInputBuffer(TIMEOUT_US)
                if (i >= 0) {
                    val buffer = codec.getInputBuffer(i) ?: throw IllegalStateException("no input buffer")
                    val n = extractor.readSampleData(buffer, 0)
                    if (n < 0 || encoder?.full() == true) {
                        codec.queueInputBuffer(i, 0, 0, 0, MediaCodec.BUFFER_FLAG_END_OF_STREAM)
                        inputDone = true
                    } else {
                        codec.queueInputBuffer(i, 0, n, extractor.sampleTime, 0)
                        extractor.advance()
                    }
                }
            }
            val o = codec.dequeueOutputBuffer(info, TIMEOUT_US)
            if (o < 0) continue
            try {
                val at = info.presentationTimeUs.coerceAtLeast(0)
                if (info.size > 0) {
                    codec.getOutputImage(o)?.use { image ->
                        val crop = image.cropRect
                        val enc =
                            encoder ?: VideoEncoder(crop.width().toUInt(), crop.height().toUInt(), rotation.toUInt()).also { encoder = it }
                        if (enc.wants(at.toULong())) enc.push(sourceFrame(image, at))
                    }
                }
            } finally {
                codec.releaseOutputBuffer(o, false)
            }
            if (info.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM != 0) break
        }
        return encoder ?: throw IllegalStateException("the video has no frames")
    }

    /** A decoded frame's planes as the platform lays them out; the core checks them before any read. */
    private fun sourceFrame(
        image: Image,
        at: Long,
    ): SourceFrame {
        if (image.format != ImageFormat.YUV_420_888 || image.planes.size != 3) throw IllegalStateException("not 4:2:0")
        fun plane(p: Image.Plane): SourcePlane {
            val bytes = p.buffer.duplicate()
            return SourcePlane(ByteArray(bytes.remaining()).also { bytes.get(it) }, p.rowStride.toUInt(), p.pixelStride.toUInt())
        }
        val crop = image.cropRect
        return SourceFrame(
            crop.width().toUInt(),
            crop.height().toUInt(),
            crop.left.toUInt(),
            crop.top.toUInt(),
            plane(image.planes[0]),
            plane(image.planes[1]),
            plane(image.planes[2]),
            at.toULong(),
        )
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

        /** How long one decoder call waits for a buffer. */
        const val TIMEOUT_US = 10_000L

        /** Frames per video run: about a second, so the first frame shows soon after a tap. */
        const val MAX_RUN = 30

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

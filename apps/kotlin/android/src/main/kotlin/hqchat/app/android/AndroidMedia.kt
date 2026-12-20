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
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import hqchat.app.Chat
import hqchat.app.ui.MediaSupport
import hqchat.app.ui.Picture
import hqchat.app.ui.Shown
import hqchat.core.MediaJob
import hqchat.core.MediaKind
import hqchat.core.MediaOutput
import hqchat.core.MediaSummary
import hqchat.core.Message
import hqchat.core.OutgoingFile
import hqchat.core.SafetyEngine
import hqchat.core.SafetyTier
import hqchat.core.android.media.MediaSandbox
import hqchat.core.mediaImageInput
import hqchat.core.mediaSendLimits
import hqchat.core.safetyBlur
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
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
    override fun rememberPhotoPicker(
        send: suspend (OutgoingFile) -> Unit,
        failed: (String) -> Unit,
    ): () -> Unit {
        val scope = rememberCoroutineScope()
        val launcher =
            rememberLauncherForActivityResult(ActivityResultContracts.PickVisualMedia()) { uri ->
                if (uri == null) {
                    failed("No photo picked.")
                    return@rememberLauncherForActivityResult
                }
                scope.launch {
                    val file =
                        try {
                            prepare(uri)
                        } catch (e: CancellationException) {
                            throw e
                        } catch (_: Exception) {
                            null
                        }
                    if (file == null) failed("That photo couldn't be prepared for sending.") else send(file)
                }
            }
        return { launcher.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly)) }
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
                val (pw, ph) = fit(photo.width, photo.height, PREVIEW_SIDE)
                val small = Bitmap.createScaledBitmap(photo, pw, ph, true)
                val preview =
                    try {
                        encode(pw, ph, safetyBlur(pw.toUInt(), ph.toUInt(), rgba(small)))
                    } finally {
                        if (small !== photo) small.recycle()
                    }
                OutgoingFile(MediaKind.IMAGE, jpeg, preview, photo.width.toUInt(), photo.height.toUInt(), 0u, "")
            } finally {
                photo.recycle()
            }
        }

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
    ): MediaOutput =
        workers.withPermit {
            if (proven == null) proven = runCatching { sandbox.selfTest() }.isSuccess
            if (proven != true) throw IllegalStateException("the media sandbox does not run isolated on this phone")
            sandbox.run(job, input)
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

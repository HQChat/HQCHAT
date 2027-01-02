@file:androidx.annotation.OptIn(UnstableApi::class)

package hqchat.app.android

import android.content.Context
import android.graphics.Bitmap
import android.media.MediaDataSource
import android.media.MediaMetadataRetriever
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.view.LayoutInflater
import android.widget.FrameLayout
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.Effect
import androidx.media3.common.MediaItem
import androidx.media3.common.MimeTypes
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.audio.ChannelMixingAudioProcessor
import androidx.media3.common.audio.ChannelMixingMatrix
import androidx.media3.common.audio.SonicAudioProcessor
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.ByteArrayDataSource
import androidx.media3.datasource.DataSource
import androidx.media3.effect.Presentation
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.ProgressiveMediaSource
import androidx.media3.extractor.ExtractorsFactory
import androidx.media3.extractor.mp4.Mp4Extractor
import androidx.media3.extractor.text.SubtitleParser
import androidx.media3.transformer.AudioEncoderSettings
import androidx.media3.transformer.Composition
import androidx.media3.transformer.DefaultEncoderFactory
import androidx.media3.transformer.EditedMediaItem
import androidx.media3.transformer.EditedMediaItemSequence
import androidx.media3.transformer.Effects
import androidx.media3.transformer.ExportException
import androidx.media3.transformer.ExportResult
import androidx.media3.transformer.InAppMp4Muxer
import androidx.media3.transformer.ProgressHolder
import androidx.media3.transformer.Transformer
import androidx.media3.transformer.VideoEncoderSettings
import androidx.media3.ui.PlayerView
import hqchat.app.ui.HQColor
import hqchat.app.ui.mono
import hqchat.core.videoSendLimits
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import java.io.File
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

/*
 * Video on Android is the platform's work: Media3's Transformer exports
 * what the user sends, Media3's ExoPlayer plays what arrives, and the
 * phone's decoder gives the stills the safety engine rates. HQChat's own
 * part is in AndroidMedia: the core's structure check on every file, sent
 * or received, before any of this reads it.
 */

/**
 * What an export keeps of the pick: the short side of its picture, and how
 * it is squeezed. The numbers are the core's, the same on every phone.
 */
internal object VideoExport {
    private val limits = videoSendLimits()

    /** The picture's short side, in pixels: a larger pick is scaled down to it, a smaller one stays as it is. */
    val SHORT_SIDE = limits.shortSide.toInt()

    /** Bits a second for the sound. */
    val SOUND_BITRATE = limits.audioBitrate.toInt()

    /** Bits a second for the picture: what the sound leaves of the whole. */
    val VIDEO_BITRATE = limits.bitrate.toInt() - SOUND_BITRATE

    /** The sound's rate, in hertz, whatever the pick's was. */
    const val SOUND_RATE = 48_000
}

/** The length of a picked video, the short side of its picture and whether it has sound, as the phone reads them. */
internal class PickedVideo(val durationMs: Long, val shortSide: Int, val sound: Boolean)

/** Reads [uri]'s length and size; throws when it holds no video the phone can read. */
internal fun pickedVideo(
    context: Context,
    uri: Uri,
): PickedVideo {
    val retriever = MediaMetadataRetriever()
    try {
        retriever.setDataSource(context, uri)
        fun number(key: Int): Long? = retriever.extractMetadata(key)?.toLongOrNull()
        val width = number(MediaMetadataRetriever.METADATA_KEY_VIDEO_WIDTH)
        val height = number(MediaMetadataRetriever.METADATA_KEY_VIDEO_HEIGHT)
        val duration = number(MediaMetadataRetriever.METADATA_KEY_DURATION)
        if (width == null || height == null || duration == null) throw IllegalArgumentException("no video track")
        val sound = retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_HAS_AUDIO) != null
        return PickedVideo(duration, minOf(width, height).toInt(), sound)
    } finally {
        runCatching { retriever.release() }
    }
}

/**
 * Exports the video at [uri], which the phone read as [pick], to a new MP4
 * at [out]: the picture encoded again as H.264, scaled down when its short
 * side is over [VideoExport.SHORT_SIDE], HDR mapped to SDR; the sound
 * encoded again as AAC at 48 kHz, mixed down to stereo when it has more
 * channels; only the first [firstMs] milliseconds when given. Both tracks
 * are always encoded anew, never copied, and the writer is given nothing of
 * the original's metadata (place, date, device), so none of it is in [out].
 * Sound the phone can't take leaves the video silent rather than unsent.
 */
internal suspend fun exportVideo(
    context: Context,
    uri: Uri,
    out: File,
    firstMs: Long?,
    pick: PickedVideo,
    progress: (Float) -> Unit = {},
) {
    val shrink = pick.shortSide > VideoExport.SHORT_SIDE
    try {
        exportOnce(context, uri, out, firstMs, shrink, pick.sound, progress)
    } catch (e: ExportException) {
        if (!pick.sound) throw e
        exportOnce(context, uri, out, firstMs, shrink, sound = false, progress)
    }
}

private suspend fun exportOnce(
    context: Context,
    uri: Uri,
    out: File,
    firstMs: Long?,
    shrink: Boolean,
    sound: Boolean,
    progress: (Float) -> Unit,
) = withContext(Dispatchers.Main) {
    val item =
        MediaItem.Builder().setUri(uri).apply {
            if (firstMs != null) setClippingConfiguration(MediaItem.ClippingConfiguration.Builder().setEndPositionMs(firstMs).build())
        }.build()
    val mixed =
        listOf(
            ChannelMixingAudioProcessor().apply {
                putChannelMixingMatrix(ChannelMixingMatrix.createForConstantPower(1, 1))
                for (channels in 2..6) putChannelMixingMatrix(ChannelMixingMatrix.createForConstantPower(channels, 2))
            },
            SonicAudioProcessor().apply { setOutputSampleRateHz(VideoExport.SOUND_RATE) },
        )
    val picture = if (shrink) listOf<Effect>(Presentation.createForShortSide(VideoExport.SHORT_SIDE)) else emptyList()
    val edited = listOf(EditedMediaItem.Builder(item).setEffects(Effects(mixed, picture)).build())
    val composition =
        Composition.Builder((if (sound) EditedMediaItemSequence::withAudioAndVideoFrom else EditedMediaItemSequence::withVideoFrom)(edited))
            .setHdrMode(Composition.HDR_MODE_TONE_MAP_HDR_TO_SDR_USING_OPEN_GL)
            .build()
    // Asking for a bitrate is also what makes Media3 encode a track again when it could have copied it.
    val encoders =
        DefaultEncoderFactory.Builder(context)
            .setRequestedVideoEncoderSettings(VideoEncoderSettings.Builder().setBitrate(VideoExport.VIDEO_BITRATE).build())
            .setRequestedAudioEncoderSettings(AudioEncoderSettings.Builder().setBitrate(VideoExport.SOUND_BITRATE).build())
            .build()
    suspendCancellableCoroutine { done ->
        val transformer =
            Transformer.Builder(context)
                .setVideoMimeType(MimeTypes.VIDEO_H264)
                .setAudioMimeType(MimeTypes.AUDIO_AAC)
                .setEncoderFactory(encoders)
                // Media3 hands the writer the original's metadata to copy: it gets none of it.
                .setMuxerFactory(InAppMp4Muxer.Factory(InAppMp4Muxer.MetadataProvider { it.clear() }))
                .addListener(
                    object : Transformer.Listener {
                        override fun onCompleted(
                            composition: Composition,
                            exportResult: ExportResult,
                        ) {
                            // All of it: said here, as a short export ends between two askings.
                            progress(1f)
                            done.resume(Unit)
                        }

                        override fun onError(
                            composition: Composition,
                            exportResult: ExportResult,
                            exportException: ExportException,
                        ) = done.resumeWithException(exportException)
                    },
                )
                .build()
        // Asked how far it is a few times a second, on its own thread, while it runs.
        val main = Handler(Looper.getMainLooper())
        val holder = ProgressHolder()
        val watch =
            object : Runnable {
                override fun run() {
                    if (!done.isActive) return
                    if (transformer.getProgress(holder) == Transformer.PROGRESS_STATE_AVAILABLE) progress(holder.progress / 100f)
                    main.postDelayed(this, PROGRESS_EVERY_MS)
                }
            }
        // A transformer is only ever touched on the thread that made it.
        done.invokeOnCancellation {
            main.removeCallbacks(watch)
            onMainThread { transformer.cancel() }
        }
        transformer.start(composition, out.path)
        main.postDelayed(watch, PROGRESS_EVERY_MS)
    }
}

private const val PROGRESS_EVERY_MS = 250L

/** A video held in memory, as the phone's own readers take a source. */
private class VideoBytes(private val video: ByteArray) : MediaDataSource() {
    override fun readAt(
        position: Long,
        buffer: ByteArray,
        offset: Int,
        size: Int,
    ): Int {
        if (position < 0 || position >= video.size) return -1
        val from = position.toInt()
        val count = minOf(size, video.size - from)
        video.copyInto(buffer, offset, from, from + count)
        return count
    }

    override fun getSize(): Long = video.size.toLong()

    override fun close() = Unit
}

/** Stills of a video held in memory, decoded by the phone. Throws when the phone can't read the file. */
internal class VideoStills(video: ByteArray) : AutoCloseable {
    private val retriever = MediaMetadataRetriever()
    private val asPixels = MediaMetadataRetriever.BitmapParams().apply { preferredConfig = Bitmap.Config.ARGB_8888 }

    init {
        try {
            retriever.setDataSource(VideoBytes(video))
        } catch (e: RuntimeException) {
            close()
            throw e
        }
    }

    /**
     * The frame on screen at [atUs] when [exact], else the keyframe nearest
     * it, upright and scaled to fit [side] × [side]; null when the phone
     * can't decode it.
     */
    fun frame(
        atUs: Long,
        side: Int,
        exact: Boolean,
    ): Bitmap? =
        try {
            val option = if (exact) MediaMetadataRetriever.OPTION_CLOSEST else MediaMetadataRetriever.OPTION_CLOSEST_SYNC
            retriever.getScaledFrameAtTime(atUs, option, side, side, asPixels)
        } catch (_: RuntimeException) {
            null
        }

    override fun close() {
        runCatching { retriever.release() }
    }
}

/**
 * A player for a video held in memory, prepared and paused at its start:
 * nothing of the video is written to disk, the player reaches no network,
 * and MP4 is the only container it is given a reader for.
 */
internal fun memoryPlayer(
    context: Context,
    video: ByteArray,
): ExoPlayer {
    val bytes = DataSource.Factory { ByteArrayDataSource(video) }
    val mp4Only = ExtractorsFactory { arrayOf(Mp4Extractor(SubtitleParser.Factory.UNSUPPORTED)) }
    // The address is never opened: the source above answers every read.
    val source = ProgressiveMediaSource.Factory(bytes, mp4Only).createMediaSource(MediaItem.fromUri("hqchat-video://memory/video.mp4"))
    return ExoPlayer.Builder(context).build().apply {
        val movie = AudioAttributes.Builder().setUsage(C.USAGE_MEDIA).setContentType(C.AUDIO_CONTENT_TYPE_MOVIE).build()
        setAudioAttributes(movie, true)
        setMediaSource(source)
        prepare()
    }
}

/**
 * Media3's player with its own controls, playing what [video] returns from
 * its start. The player lives as long as this is on screen, and pauses when
 * the app leaves the foreground.
 */
@Composable
internal fun VideoPlayer(
    modifier: Modifier,
    video: () -> ByteArray?,
) {
    val context = LocalContext.current.applicationContext
    var failed by remember { mutableStateOf(false) }
    val player by produceState<ExoPlayer?>(null) {
        val bytes =
            try {
                withContext(Dispatchers.IO) { video() }
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                null
            }
        if (bytes == null) {
            failed = true
            return@produceState
        }
        // A player belongs to the thread that made it, the main one, wherever this was resumed.
        val made =
            withContext(Dispatchers.Main.immediate) {
                memoryPlayer(context, bytes).apply {
                    addListener(
                        object : Player.Listener {
                            override fun onPlayerError(error: PlaybackException) {
                                failed = true
                            }
                        },
                    )
                    playWhenReady = true
                }
            }
        value = made
        awaitDispose { onMainThread { made.release() } }
    }
    LifecycleEventEffect(Lifecycle.Event.ON_STOP) { player?.pause() }
    Box(modifier.background(Color.Black), contentAlignment = Alignment.Center) {
        val playing = player
        when {
            failed -> Text("couldn't play it", Modifier.padding(6.dp), style = mono(12.sp, color = HQColor.textSecond))
            playing != null ->
                AndroidView(
                    // The layout's root is the view itself: the parent is only there to read its layout parameters.
                    factory = { (LayoutInflater.from(it).inflate(R.layout.video_player, FrameLayout(it), false) as PlayerView).apply { tidy() } },
                    modifier = Modifier.fillMaxSize().testTag("player-view"),
                    update = { it.player = playing },
                    onRelease = { it.player = null },
                )
        }
    }
}

/** Runs [work] on the main thread: now when this is it, else as soon as it is free. */
private fun onMainThread(work: () -> Unit) {
    if (Looper.myLooper() == Looper.getMainLooper()) work() else Handler(Looper.getMainLooper()).post(work)
}

/** One video and nothing to skip to: only play, pause and the seek bar stay. */
private fun PlayerView.tidy() {
    setShowPreviousButton(false)
    setShowNextButton(false)
    setShowRewindButton(false)
    setShowFastForwardButton(false)
}

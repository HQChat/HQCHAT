package hqchat.app.ui

import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import hqchat.app.Contact
import hqchat.app.MediaState
import hqchat.app.Presentation
import hqchat.core.MediaFailure
import hqchat.core.MediaKind
import hqchat.core.MediaSummary
import hqchat.core.Message
import hqchat.core.OutgoingFile
import hqchat.core.SafetyTier

/** A picture ready to draw: blurred by the core until the receiver asks otherwise. */
class Picture(
    val bitmap: ImageBitmap,
    /** How the safety engine rated it; [SafetyTier.CLEAR] for the user's own. */
    val tier: SafetyTier,
    /** These pixels are the core's blur, not the picture. */
    val blurred: Boolean,
)

/**
 * A video the core's structure check let through, ready for the platform's
 * player: its poster and how the safety engine rated the stills taken along
 * it, both as a [Picture]. One flagged still blurs the poster, and the video
 * then has no player.
 */
class Clip(
    /** The first frame, blurred when [Picture.blurred]. */
    val poster: Picture,
    val durationUs: Long,
    /**
     * The platform's player with its own controls (play, pause, seek),
     * playing from the start; null while the video is blurred.
     */
    val player: (@Composable (Modifier) -> Unit)?,
)

/** What a message's file opens to. */
sealed interface Shown {
    data class Image(val picture: Picture) : Shown

    data class Video(val clip: Clip) : Shown

    data class Text(val text: String) : Shown

    /** A kind this version can't open yet (voice notes, documents). */
    data object NotYet : Shown

    /** A sound video file this device has no decoder for. */
    data object Unplayable : Shown

    /** The sandbox refused it, or this phone can't run the sandbox: never opened any other way. */
    data object Refused : Shown
}

/**
 * The platform's media: the sandbox that decodes pictures and checks a
 * video's structure, the safety engine that rates and blurs, the platform's
 * video player and the system photo picker. Every pixel of someone else's
 * picture reaches the screens through [show], as the core left it; a video's
 * frames come from the platform's player, once [show] has let it through.
 */
interface MediaSupport {
    /**
     * Opens a message's file. Someone else's picture comes back blurred when
     * the safety engine flags it, unless [clear] (the receiver chose "show
     * anyway") and the user has not chosen never to see it. Null while the
     * file is not here yet.
     */
    suspend fun show(
        message: Message,
        kind: MediaKind,
        clear: Boolean,
    ): Shown?

    /** The sender's small preview, decoded in the sandbox and always blurred by the core. */
    suspend fun preview(summary: MediaSummary): ImageBitmap?

    /** The receiver chose "show anyway" for this message, in this run. */
    fun shownAnyway(msgId: String): Boolean

    fun showAnyway(msgId: String)

    /** The user chose never to see a flagged picture: no "show anyway" at all. */
    val neverShowSensitive: Boolean

    /**
     * A launcher for the system's photo and video picker, which runs outside
     * the app. [preparing] hears what was picked as soon as it is; a photo is
     * then re-encoded in the sandbox, a video exported by the platform and
     * checked by the core, and the result handed to [send]; [failed] says why
     * it could not be.
     */
    @Composable
    fun rememberPicker(
        preparing: (MediaKind) -> Unit,
        send: suspend (OutgoingFile) -> Unit,
        failed: (String) -> Unit,
    ): () -> Unit
}

/** A message's file, in its bubble: an opt-in first, then the file as the core lets it be shown. */
@Composable
fun MediaBlock(
    m: Message,
    summary: MediaSummary,
    contact: Contact?,
    state: MediaState?,
    media: MediaSupport?,
    allow: (MediaKind) -> Unit,
    fetch: () -> Unit,
) {
    val kind = summary.kind
    val name = contact?.username ?: m.peer.take(8)
    when {
        media == null -> Note("${Presentation.kindLabel(kind)} · this version can't open files")
        !m.outgoing && contact != null && kind !in contact.mediaAllowed -> OptInCard(name, kind) { allow(kind) }
        // A tap fetches it whole: the player gets a file the core has checked from end to end.
        !m.outgoing && kind == MediaKind.VIDEO && state != MediaState.Ready -> TapToLoad(summary, state, fetch)
        else -> FileView(m, summary, state, media, fetch)
    }
}

/** Nothing of theirs is fetched, previewed or opened before the receiver allows the type. */
@Composable
private fun OptInCard(
    name: String,
    kind: MediaKind,
    allow: () -> Unit,
) {
    Column(Modifier.width(260.dp).card(HQColor.purpleLight).testTag("opt-in:${kind.name.lowercase()}"), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Text("@$name sent a ${Presentation.kindLabel(kind)}", style = mono(12.sp, FontWeight.Bold, HQColor.purpleLight))
        Text(
            "${Presentation.kindPlural(kind).replaceFirstChar { it.uppercase() }} from @$name are off: nothing of it is downloaded until you allow them. You can stop them again from the menu.",
            style = ui(13.sp, color = HQColor.textMuted),
        )
        InlineAction("allow ${Presentation.kindPlural(kind)} from @$name", allow, tint = HQColor.purpleLight)
    }
}

/** A video is never fetched or opened on its own: the receiver taps. */
@Composable
private fun TapToLoad(
    summary: MediaSummary,
    state: MediaState?,
    fetch: () -> Unit,
) {
    val size = megabytes(summary.blobLen)
    val line =
        when (state) {
            MediaState.Fetching -> "loading video · $size"
            is MediaState.Failed -> failure(state.reason)
            else -> "video · $size · tap to load"
        }
    Box(
        Modifier.width(240.dp).aspectRatio(16f / 9f).background(Color.Black.copy(alpha = 0.35f)).border(1.dp, HQColor.hairline)
            .then(if (state == MediaState.Fetching) Modifier else Modifier.clickable(role = Role.Button, onClick = fetch))
            .testTag("tap-to-load"),
        contentAlignment = Alignment.Center,
    ) { Text("▶  $line", style = mono(12.sp, FontWeight.Medium, HQColor.textSecond)) }
}

@Composable
private fun FileView(
    m: Message,
    summary: MediaSummary,
    state: MediaState?,
    media: MediaSupport,
    fetch: () -> Unit,
) {
    var clear by remember(m.msgId) { mutableStateOf(m.outgoing || media.shownAnyway(m.msgId)) }
    var shown by remember(m.msgId) { mutableStateOf<Shown?>(null) }
    var preview by remember(m.msgId) { mutableStateOf<ImageBitmap?>(null) }
    var confirming by remember(m.msgId) { mutableStateOf(false) }
    val reveal = {
        media.showAnyway(m.msgId)
        clear = true
    }
    // Ready again (a fetch landed) or "show anyway": opened again, through the sandbox.
    LaunchedEffect(m.msgId, state, clear) { shown = media.show(m, summary.kind, clear) }
    LaunchedEffect(m.msgId) { if (summary.preview.isNotEmpty()) preview = media.preview(summary) }

    when (val s = shown) {
        is Shown.Image -> PictureView(s.picture, ratio(summary), media.neverShowSensitive) { if (s.picture.tier == SafetyTier.EXPLICIT) confirming = true else reveal() }
        is Shown.Video -> VideoView(s.clip, media.neverShowSensitive) { if (s.clip.poster.tier == SafetyTier.EXPLICIT) confirming = true else reveal() }
        is Shown.Text -> Text(s.text, Modifier.width(280.dp).card().testTag("text-file"), style = mono(12.sp, color = HQColor.textOnCard), maxLines = 40)
        Shown.NotYet -> Note("${Presentation.kindLabel(summary.kind)} · this version can't open it yet")
        Shown.Unplayable -> Note("${Presentation.kindLabel(summary.kind)} · this phone can't play its format")
        Shown.Refused -> Note("${Presentation.kindLabel(summary.kind)} · couldn't be opened safely on this phone")
        null -> {
            val line =
                when (state) {
                    is MediaState.Failed -> failure(state.reason)
                    else -> "loading ${Presentation.kindLabel(summary.kind)} · ${megabytes(summary.blobLen)}"
                }
            Box(
                Modifier.width(240.dp).aspectRatio(ratio(summary)).background(Color.White.copy(alpha = 0.035f)).border(1.dp, HQColor.hairline)
                    .then(if (state is MediaState.Failed && state.reason != MediaFailure.GONE) Modifier.clickable(role = Role.Button, onClick = fetch) else Modifier),
                contentAlignment = Alignment.Center,
            ) {
                preview?.let { Image(it, contentDescription = null, Modifier.fillMaxSize(), contentScale = ContentScale.Crop) }
                Text(line, Modifier.background(Color.Black.copy(alpha = 0.45f)).padding(6.dp), style = mono(12.sp, color = HQColor.textSecond))
            }
        }
    }
    if (confirming) {
        Confirm(
            title = if (summary.kind == MediaKind.VIDEO) "Show this video?" else "Show this picture?",
            text = "HQChat's on-device check rated it explicit. It runs only on this phone and tells no one, and it can be wrong.",
            action = "show",
            onConfirm = {
                confirming = false
                reveal()
            },
            onDismiss = { confirming = false },
        )
    }
}

@Composable
private fun PictureView(
    p: Picture,
    ratio: Float,
    neverShow: Boolean,
    showAnyway: () -> Unit,
) {
    val drawn = if (p.bitmap.height > 0) p.bitmap.width.toFloat() / p.bitmap.height else ratio
    Box(Modifier.width(240.dp).aspectRatio(drawn.coerceIn(0.4f, 2.5f)).testTag(if (p.blurred) "picture-blurred" else "picture"), contentAlignment = Alignment.Center) {
        Image(p.bitmap, contentDescription = if (p.blurred) "blurred picture" else "picture", Modifier.fillMaxSize(), contentScale = ContentScale.Crop)
        if (p.blurred) Flagged(p.tier, neverShow, showAnyway)
    }
}

/** The core's verdict over a blurred picture or video, and "show anyway" unless the user refused it. */
@Composable
private fun Flagged(
    tier: SafetyTier,
    neverShow: Boolean,
    showAnyway: () -> Unit,
) {
    Column(
        Modifier.fillMaxWidth().background(Color.Black.copy(alpha = 0.5f)).padding(10.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        val explicit = tier == SafetyTier.EXPLICIT
        Text(if (explicit) "may be explicit" else "may be sensitive", style = mono(12.sp, FontWeight.Bold, if (explicit) HQColor.dangerLight else HQColor.warning))
        if (!neverShow) InlineAction("show anyway", showAnyway, Modifier.testTag("show-anyway"), tint = null)
    }
}

/**
 * A video: its poster until tapped, then the platform's player in its place,
 * with the player's own controls. A flagged video shows its blurred poster
 * and does not play until "show anyway".
 */
@Composable
private fun VideoView(
    clip: Clip,
    neverShow: Boolean,
    showAnyway: () -> Unit,
) {
    val poster = clip.poster
    val player = clip.player
    var playing by remember(clip) { mutableStateOf(false) }
    val drawn = poster.bitmap.width.toFloat() / poster.bitmap.height.coerceAtLeast(1)
    Box(Modifier.width(240.dp).aspectRatio(drawn.coerceIn(0.4f, 2.5f)), contentAlignment = Alignment.Center) {
        if (playing && player != null) {
            player(Modifier.fillMaxSize().testTag("video-player"))
        } else {
            Image(
                poster.bitmap,
                contentDescription = if (poster.blurred) "blurred video" else "video",
                Modifier.fillMaxSize()
                    .then(if (player != null) Modifier.clickable(role = Role.Button, onClickLabel = "play") { playing = true } else Modifier)
                    .testTag(if (poster.blurred) "video-blurred" else "video"),
                contentScale = ContentScale.Crop,
            )
            if (player != null) {
                Text(
                    "▶  ${seconds(clip.durationUs)}",
                    Modifier.background(Color.Black.copy(alpha = 0.45f)).padding(6.dp).testTag("play"),
                    style = mono(12.sp, FontWeight.Medium, HQColor.textSecond),
                )
            }
            if (poster.blurred) Box(Modifier.align(Alignment.BottomCenter)) { Flagged(poster.tier, neverShow, showAnyway) }
        }
    }
}

private fun seconds(us: Long): String {
    val s = (us + 500_000) / 1_000_000
    return String.format(java.util.Locale.ROOT, "%d:%02d", s / 60, s % 60)
}

@Composable
private fun Note(text: String) {
    Text(text, Modifier.width(260.dp).card(), style = mono(12.sp, color = HQColor.textMuted))
}

private fun failure(reason: MediaFailure): String =
    when (reason) {
        MediaFailure.GONE -> "no longer available"
        MediaFailure.NETWORK -> "couldn't download · tap to retry"
        MediaFailure.CORRUPT -> "damaged in transit · tap to retry"
    }

private fun ratio(summary: MediaSummary): Float =
    if (summary.width > 0u && summary.height > 0u) (summary.width.toFloat() / summary.height.toFloat()).coerceIn(0.4f, 2.5f) else 4f / 3f

private fun megabytes(bytes: ULong): String =
    if (bytes < 1_000_000u) "${(bytes / 1_000u).coerceAtLeast(1u)} kB" else String.format(java.util.Locale.ROOT, "%.1f MB", bytes.toDouble() / 1_000_000)

// The screens' media without the sandbox or the classifier: every picture
// opens to a flat bitmap rated [tier], blurred unless shown clear, so the
// blur, "show anyway" and the opt-in can be driven exactly.

package hqchat.app.android

import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.ImageBitmap
import hqchat.app.ui.Clip
import hqchat.app.ui.MediaSupport
import hqchat.app.ui.Picture
import hqchat.app.ui.Shown
import hqchat.app.ui.VideoFrame
import hqchat.core.MediaKind
import hqchat.core.MediaSummary
import hqchat.core.Message
import hqchat.core.OutgoingFile
import hqchat.core.SafetyTier

class FakeMedia(
    private val tier: SafetyTier = SafetyTier.CLEAR,
    override val neverShowSensitive: Boolean = false,
    /** What the picker "picks": it then stays preparing it. */
    private val picks: MediaKind? = null,
) : MediaSupport {
    /** Every message opened, and whether clear. */
    val opened = mutableListOf<Pair<String, Boolean>>()

    /** Every run of video frames asked for: first frame, count. */
    val played = mutableListOf<Pair<Int, Int>>()
    private val anyway = mutableSetOf<String>()

    override suspend fun show(
        message: Message,
        kind: MediaKind,
        clear: Boolean,
    ): Shown? {
        synchronized(opened) { opened += message.msgId to clear }
        val blurred = tier != SafetyTier.CLEAR && !(clear && !neverShowSensitive)
        val picture = Picture(ImageBitmap(64, 48), tier, blurred)
        return when (kind) {
            MediaKind.IMAGE -> Shown.Image(picture)
            // Ten frames a tenth of a second apart, in runs of four.
            MediaKind.VIDEO ->
                Shown.Video(
                    Clip(picture, frames = 10, durationUs = 1_000_000, perRun = 4, play = { first, count ->
                        synchronized(played) { played += first to count }
                        List(count) { VideoFrame((first + it) * 100_000L, ImageBitmap(64, 48)) }
                    }),
                )
            else -> Shown.NotYet
        }
    }

    override suspend fun preview(summary: MediaSummary): ImageBitmap? = null

    override fun shownAnyway(msgId: String) = msgId in anyway

    override fun showAnyway(msgId: String) {
        anyway += msgId
    }

    @Composable
    override fun rememberPicker(
        preparing: (MediaKind) -> Unit,
        send: suspend (OutgoingFile) -> Unit,
        failed: (String) -> Unit,
    ): () -> Unit = { picks?.let(preparing) }
}

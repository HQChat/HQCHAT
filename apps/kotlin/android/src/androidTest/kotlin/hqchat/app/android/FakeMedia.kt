// The screens' media without the sandbox or the classifier: every picture
// opens to a flat bitmap rated [tier], blurred unless shown clear, so the
// blur, "show anyway" and the opt-in can be driven exactly.

package hqchat.app.android

import androidx.compose.foundation.layout.Box
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.ImageBitmap
import hqchat.app.ui.Clip
import hqchat.app.ui.MediaSupport
import hqchat.app.ui.Picker
import hqchat.app.ui.Picture
import hqchat.app.ui.Preparing
import hqchat.app.ui.Shown
import hqchat.core.MediaKind
import hqchat.core.MediaSummary
import hqchat.core.Message
import hqchat.core.OutgoingFile
import hqchat.core.SafetyTier

class FakeMedia(
    private val tier: SafetyTier = SafetyTier.CLEAR,
    override val neverShowSensitive: Boolean = false,
    /** What the picker "picks": it then stays preparing it, this far. */
    private val picks: Preparing? = null,
) : MediaSupport {
    /** How many times the screen stopped what was being prepared. */
    var cancelled = 0

    /** Every message opened, and whether clear. */
    val opened = mutableListOf<Pair<String, Boolean>>()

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
            // A second long; an empty box stands for the phone's player, and a blurred video has none.
            MediaKind.VIDEO -> Shown.Video(Clip(picture, durationUs = 1_000_000, player = if (blurred) null else ({ modifier -> Box(modifier) })))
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
        preparing: (Preparing) -> Unit,
        send: suspend (OutgoingFile) -> Unit,
        failed: (String) -> Unit,
    ): Picker = Picker(open = { picks?.let(preparing) }, cancel = { cancelled += 1 })
}

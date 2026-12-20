// The screens' media without the sandbox or the classifier: every picture
// opens to a flat bitmap rated [tier], blurred unless shown clear, so the
// blur, "show anyway" and the opt-in can be driven exactly.

package hqchat.app.android

import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.ImageBitmap
import hqchat.app.ui.MediaSupport
import hqchat.app.ui.Picture
import hqchat.app.ui.Shown
import hqchat.core.MediaKind
import hqchat.core.MediaSummary
import hqchat.core.Message
import hqchat.core.OutgoingFile
import hqchat.core.SafetyTier

class FakeMedia(
    private val tier: SafetyTier = SafetyTier.CLEAR,
    override val neverShowSensitive: Boolean = false,
) : MediaSupport {
    /** Every message opened, and whether clear. */
    val opened = mutableListOf<Pair<String, Boolean>>()
    private val anyway = mutableSetOf<String>()

    override suspend fun show(
        message: Message,
        kind: MediaKind,
        clear: Boolean,
    ): Shown? {
        synchronized(opened) { opened += message.msgId to clear }
        if (kind != MediaKind.IMAGE) return Shown.NotYet
        val blurred = tier != SafetyTier.CLEAR && !(clear && !neverShowSensitive)
        return Shown.Image(Picture(ImageBitmap(64, 48), tier, blurred))
    }

    override suspend fun preview(summary: MediaSummary): ImageBitmap? = null

    override fun shownAnyway(msgId: String) = msgId in anyway

    override fun showAnyway(msgId: String) {
        anyway += msgId
    }

    @Composable
    override fun rememberPhotoPicker(
        send: suspend (OutgoingFile) -> Unit,
        failed: (String) -> Unit,
    ): () -> Unit = {}
}

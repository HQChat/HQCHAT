package hqchat.app.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.IconButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

/**
 * A screen's top bar, as on iOS: a tab root wears the shell prompt
 * (`hqchat:~/chats$ █`), a pushed screen `[<]` and its path one level deeper.
 */
@Composable
fun Header(
    path: String,
    back: (() -> Unit)? = null,
    actions: @Composable RowScope.() -> Unit = {},
) {
    if (back == null) PromptHeader(path, actions) else SubHeader(path, back, actions)
}

/** A one-character button, named for screen readers and tests. */
@Composable
fun Glyph(
    glyph: String,
    description: String,
    onClick: () -> Unit,
    enabled: Boolean = true,
) {
    IconButton(onClick = onClick, enabled = enabled, modifier = Modifier.semantics { contentDescription = description }) {
        Text(glyph, style = ui(17.sp, FontWeight.SemiBold, if (enabled) HQColor.textSecond else HQColor.textMuted))
    }
}

/** A section's label: monospace capitals, in the section's tint. */
@Composable
fun SectionTitle(
    text: String,
    tint: androidx.compose.ui.graphics.Color = HQColor.textDim,
) {
    FieldLabel(text, Modifier.padding(start = 16.dp, end = 16.dp, top = 22.dp, bottom = 9.dp), tint)
}

/** A question before something that cannot be undone, or that others will notice. */
@Composable
fun Confirm(
    title: String,
    text: String,
    action: String,
    onConfirm: () -> Unit,
    onDismiss: () -> Unit,
) {
    AlertDialog(
        onDismissRequest = onDismiss,
        containerColor = HQColor.menu,
        title = { Text(title, style = ui(18.sp, FontWeight.SemiBold, HQColor.textPrimary)) },
        text = { Text(text, style = ui(14.sp, color = HQColor.textOnCard)) },
        confirmButton = {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                OutlineButton("cancel", onDismiss, Modifier.weight(1f))
                OutlineButton(action, onConfirm, Modifier.weight(1f).testTag("confirm"), danger = true)
            }
        },
    )
}

@Composable
fun ErrorText(text: String?) {
    if (text != null) Text(text, Modifier.padding(horizontal = 16.dp, vertical = 4.dp), style = mono(12.sp, color = HQColor.dangerLight))
}

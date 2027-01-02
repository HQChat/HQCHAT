package hqchat.app.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.sizeIn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

/**
 * A screen's top bar, as on iOS: a tab root wears the shell prompt
 * (`hqchat:~/chats$ █`), a pushed screen the way back and its path one level deeper.
 */
@Composable
fun Header(
    path: String,
    back: (() -> Unit)? = null,
    actions: @Composable RowScope.() -> Unit = {},
) {
    if (back == null) PromptHeader(path, actions) else SubHeader(path, back, actions)
}

/**
 * Keeps the end of a conversation in view. A new message is scrolled to; and
 * when the list loses room from below (the keyboard rises), it moves up by
 * as much, so what sat above the composer still does.
 */
@Composable
fun FollowEnd(
    list: LazyListState,
    count: Int,
) {
    LaunchedEffect(count) { if (count > 0) list.animateScrollToItem(count - 1) }
    LaunchedEffect(list) {
        var height = list.layoutInfo.viewportSize.height
        snapshotFlow { list.layoutInfo.viewportSize.height }.collect { now ->
            val lost = height - now
            height = now
            // Not a scroll of its own: one under way, to a new message, goes on.
            if (lost > 0) list.dispatchRawDelta(lost.toFloat())
        }
    }
}

/** A section's label: monospace capitals, in the section's tint. */
@Composable
fun SectionTitle(
    text: String,
    tint: androidx.compose.ui.graphics.Color = HQColor.textDim,
) {
    FieldLabel(text, Modifier.padding(start = 2.dp, top = 22.dp, bottom = 9.dp).semantics { heading() }, tint)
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
        text = { Text(text, style = ui(15.sp, color = HQColor.textOnCard)) },
        confirmButton = {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                OutlineButton("cancel", onDismiss, Modifier.weight(1f))
                OutlineButton(action, onConfirm, Modifier.weight(1f).testTag("confirm"), danger = true)
            }
        },
    )
}

/** What a row shows in place of its actions while one of them waits for the server's answer. */
@Composable
fun Working(
    modifier: Modifier = Modifier,
    text: String = "working…",
) {
    Box(modifier.sizeIn(minHeight = HQMetric.tap).testTag("working"), contentAlignment = Alignment.Center) {
        Text(text, Modifier.padding(horizontal = 12.dp), style = mono(12.sp, color = HQColor.textMuted), maxLines = 1)
    }
}

/** What went wrong, by the thing that was tried; a screen reader says it as it appears. */
@Composable
fun ErrorText(
    text: String?,
    inset: Dp = HQMetric.gutter,
) {
    if (text != null) Text(text, Modifier.padding(horizontal = inset, vertical = 4.dp).semantics { liveRegion = LiveRegionMode.Polite }.testTag("error"), style = mono(13.sp, color = HQColor.dangerLight))
}

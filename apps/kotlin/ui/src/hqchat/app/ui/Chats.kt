package hqchat.app.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import hqchat.app.AppError
import hqchat.app.Chat
import hqchat.app.Contact
import hqchat.app.Presentation
import hqchat.core.Attachment
import hqchat.core.Delivery
import hqchat.core.MediaKind
import hqchat.core.Message
import kotlinx.coroutines.launch

@Composable
fun ChatListScreen(
    chat: Chat,
    open: (String) -> Unit,
    addContact: () -> Unit,
) {
    val state by chat.state.collectAsState()
    val friends =
        state.contacts.filter { it.kind == Contact.Kind.FRIEND }.sortedByDescending { it.lastMessage?.at ?: Long.MIN_VALUE }
    if (friends.isEmpty()) {
        EmptyState("no conversations yet", "add someone in contacts to start messaging securely", "add a contact", addContact)
        return
    }
    val now = System.currentTimeMillis()
    LazyColumn(contentPadding = PaddingValues(vertical = 6.dp)) {
        items(friends, key = { it.id }) { c ->
            ContactRow(
                c,
                onClick = { open(c.id) },
                stamp = c.lastMessage?.let { Presentation.stamp(it.at, now) },
            ) {
                val preview =
                    when {
                        c.blocked -> "blocked"
                        c.vanished -> "identity gone"
                        !state.unlocked -> "locked"
                        else -> c.lastMessage?.let(Presentation::preview) ?: "no messages yet"
                    }
                Text(
                    preview,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    style = ui(13.sp, color = if (c.unread > 0u) HQColor.textSecond else HQColor.textMuted),
                )
            }
        }
    }
}

/** A person in a list (ContactRows.swift): avatar, name, a line under it, and the row's actions. */
@Composable
fun ContactRow(
    c: Contact,
    onClick: (() -> Unit)?,
    stamp: String? = null,
    trailing: @Composable () -> Unit = {},
    detail: @Composable () -> Unit = { ContactLine(c) },
) {
    Row(
        Modifier.fillMaxWidth().then(if (onClick != null) Modifier.clickable(onClick = onClick) else Modifier).padding(horizontal = 16.dp, vertical = 9.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Avatar(c.username, 44.dp, online = c.online)
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(c.username, Modifier.weight(1f, fill = false), style = ui(16.sp, FontWeight.SemiBold, HQColor.textPrimary), maxLines = 1, overflow = TextOverflow.Ellipsis)
                if (c.verified) Text("✓", style = mono(12.sp, FontWeight.Bold, HQColor.green))
                Spacer(Modifier.weight(1f))
                if (stamp != null) Text(stamp, style = mono(10.5.sp, color = HQColor.textDim))
            }
            detail()
        }
        if (c.unread > 0u) {
            Text(
                c.unread.toString(),
                Modifier.background(HQColor.greenBright).padding(horizontal = 6.dp, vertical = 3.dp),
                style = mono(11.sp, FontWeight.Bold, HQColor.onGreen),
            )
        }
        trailing()
    }
}

/** Where a contact stands, in the row's monospace status line. */
@Composable
fun ContactLine(c: Contact) {
    val line = Presentation.contactLine(c)
    val color =
        when {
            c.kind == Contact.Kind.INVITE_SENT || c.vanished -> HQColor.warning
            c.kind == Contact.Kind.INVITE_RECEIVED -> HQColor.purpleLight
            c.blocked -> HQColor.dangerLight
            c.online -> HQColor.green
            else -> HQColor.textMuted
        }
    Text(line, style = mono(11.5.sp, color = color), maxLines = 1)
}

@Composable
fun ConversationScreen(
    chat: Chat,
    peer: String,
    back: () -> Unit,
    verify: () -> Unit,
    /** The platform's media; none on a build that can't open or send files. */
    media: MediaSupport? = null,
) {
    val state by chat.state.collectAsState()
    val contact = state.contacts.firstOrNull { it.id == peer }
    val messages = state.conversations[peer].orEmpty()
    val scope = rememberCoroutineScope()
    var menu by remember { mutableStateOf(false) }
    var reporting by remember { mutableStateOf(false) }
    // A message of theirs, long-pressed: reported with its text.
    var reportingMsg by remember { mutableStateOf<String?>(null) }
    var blocking by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    val name = contact?.username ?: peer.take(8)

    LaunchedEffect(peer, state.unlocked) {
        chat.open(peer)
        chat.markRead(peer)
    }

    Row(
        Modifier.fillMaxWidth().background(HQColor.screen.copy(alpha = 0.5f)).padding(horizontal = 6.dp, vertical = 6.dp).testTag("prompt:$name"),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        BackControl(back)
        Avatar(name, 38.dp, online = contact?.online)
        Column(Modifier.weight(1f).padding(start = 3.dp), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(name, style = ui(16.sp, FontWeight.SemiBold, HQColor.textPrimary), maxLines = 1, overflow = TextOverflow.Ellipsis)
            Row(horizontalArrangement = Arrangement.spacedBy(5.dp)) {
                if (contact != null) ContactLine(contact)
                if (contact?.verified == true) Text("· verified", style = mono(11.5.sp, color = HQColor.green))
            }
        }
        Glyph("✓", "verify", verify)
        Box {
            Glyph("⋯", "more", { menu = true })
            DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
                if (media != null && contact != null && !contact.readOnly) {
                    val photosOn = MediaKind.IMAGE in contact.mediaAllowed
                    DropdownMenuItem(text = { Text(if (photosOn) "stop photos from @$name" else "allow photos from @$name") }, onClick = {
                        menu = false
                        scope.launch { runCatching { chat.setMediaAllowed(peer, MediaKind.IMAGE, !photosOn) }.onFailure { error = it.message } }
                    })
                }
                DropdownMenuItem(text = { Text("report") }, onClick = {
                    menu = false
                    reporting = true
                })
                if (contact?.blocked == true) {
                    DropdownMenuItem(text = { Text("unblock") }, onClick = {
                        menu = false
                        scope.launch { runCatching { chat.unblock(peer) }.onFailure { error = it.message } }
                    })
                } else {
                    DropdownMenuItem(text = { Text("block") }, onClick = {
                        menu = false
                        blocking = true
                    })
                }
            }
        }
    }
    Rule(color = HQColor.hairline)

    if (!state.unlocked) {
        Column(
            Modifier.fillMaxSize().padding(horizontal = 32.dp),
            verticalArrangement = Arrangement.spacedBy(14.dp, Alignment.CenterVertically),
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            Icon(Icons.lock, contentDescription = null, Modifier.size(30.dp), tint = HQColor.textDim)
            Text("unlock to read your messages", style = ui(15.sp, FontWeight.SemiBold, HQColor.textPrimary))
            if (state.unlockDeclined) Text("you declined the unlock", style = mono(11.5.sp, color = HQColor.textMuted))
            state.unlockFailed?.let { Text(it, Modifier.testTag("unlock-failed"), style = mono(11.5.sp, color = HQColor.dangerLight)) }
            PrimaryButton("unlock", { scope.launch { chat.unlock() } }, Modifier.padding(top = 4.dp).width(240.dp))
        }
        return
    }

    val list = rememberLazyListState()
    LaunchedEffect(messages.size) { if (messages.isNotEmpty()) list.animateScrollToItem(messages.size - 1) }
    Column(Modifier.fillMaxSize().imePadding()) {
        LazyColumn(Modifier.weight(1f).fillMaxWidth(), state = list, contentPadding = androidx.compose.foundation.layout.PaddingValues(12.dp)) {
            items(messages, key = { it.msgId }) { m ->
                Bubble(m, retry = { scope.launch { chat.retry(m.msgId) } }, report = if (m.outgoing) null else ({ reportingMsg = m.msgId })) {
                    when (val a = m.attachment) {
                        null -> Unit
                        is Attachment.Unsupported -> Text("something this version can't show", style = mono(11.5.sp, color = HQColor.textMuted))
                        is Attachment.Media ->
                            MediaBlock(
                                m,
                                a.summary,
                                contact,
                                state.media[m.msgId],
                                media,
                                allow = { kind -> scope.launch { runCatching { chat.setMediaAllowed(peer, kind, true) }.onFailure { error = it.message } } },
                                fetch = { scope.launch { runCatching { chat.fetchMedia(peer, m.msgId) }.onFailure { error = it.message } } },
                            )
                    }
                }
            }
        }
        ErrorText(error)
        if (peer in state.clockSkew) {
            Column(Modifier.padding(12.dp).card(HQColor.warning).testTag("clock-skew"), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text("check this device's clock", style = mono(12.sp, FontWeight.Bold, HQColor.warning))
                Text(
                    "@$name's keys for this week don't match the date and time set here, so nothing could be sent. Set the clock to automatic, then try again.",
                    style = ui(12.5.sp, color = HQColor.textMuted),
                )
            }
        }
        if (peer in state.resetRequests) {
            Column(Modifier.padding(12.dp).card(HQColor.warning).testTag("reset-request"), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text("@$name asks to reset your secure session", style = mono(12.sp, FontWeight.Bold, HQColor.warning))
                Text(
                    "Accept if messages stopped arriving between you. If you didn't expect this, compare safety numbers first: someone holding @$name's key could ask too.",
                    style = ui(12.5.sp, color = HQColor.textMuted),
                )
                Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    InlineAction("accept", { scope.launch { runCatching { chat.acceptReset(peer) }.onFailure { error = it.message } } }, tint = HQColor.green)
                    InlineAction("decline", { scope.launch { runCatching { chat.declineReset(peer) }.onFailure { error = it.message } } }, tint = HQColor.dangerLight)
                }
            }
        }
        when {
            contact?.blocked == true ->
                Row(Modifier.padding(12.dp).card(HQColor.warning).testTag("blocked-bar"), verticalAlignment = Alignment.CenterVertically) {
                    Column(Modifier.weight(1f)) {
                        Text("blocked", style = mono(12.sp, FontWeight.Bold, HQColor.warning))
                        Text("nothing can be sent to @$name, and they can't add you again.", style = ui(12.5.sp, color = HQColor.textMuted))
                    }
                    InlineAction("unblock", { scope.launch { runCatching { chat.unblock(peer) }.onFailure { error = it.message } } }, tint = HQColor.warning)
                }
            contact?.vanished == true ->
                Column(Modifier.padding(12.dp).card(HQColor.warning)) {
                    Text("you can't reply to this identity", style = mono(12.sp, FontWeight.Bold, HQColor.warning))
                    Text("@$name signs in with a different key now, which makes them a separate contact.", style = ui(12.5.sp, color = HQColor.textMuted))
                }
            else -> {
                var preparing by remember { mutableStateOf<MediaKind?>(null) }
                val pick =
                    media?.rememberPicker(
                        preparing = { preparing = it },
                        send = { file ->
                            preparing = null
                            val failure = runCatching { chat.sendFile(peer, file) }.exceptionOrNull()
                            error = failure?.let { (it as? AppError)?.message ?: "It wasn't sent." }
                        },
                        failed = {
                            preparing = null
                            error = it
                        },
                    )
                when (preparing) {
                    null -> {}
                    // Software AV1 on the phone: about as long as the video, or more.
                    MediaKind.VIDEO -> Text("preparing the video… this can take a minute", Modifier.padding(horizontal = 16.dp).testTag("preparing"), style = mono(11.5.sp, color = HQColor.textDim))
                    else -> Text("preparing the photo…", Modifier.padding(horizontal = 16.dp).testTag("preparing"), style = mono(11.5.sp, color = HQColor.textDim))
                }
                Composer(
                    attach =
                        pick?.let {
                            {
                                error = null
                                it()
                            }
                        },
                ) { text ->
                    val failure = runCatching { chat.send(text, peer) }.exceptionOrNull()
                    error = failure?.let { (it as? AppError)?.message ?: "Not sent." }
                    failure == null
                }
            }
        }
    }

    if (reporting || reportingMsg != null) {
        val reported = messages.firstOrNull { it.msgId == reportingMsg }
        val file = (reported?.attachment as? Attachment.Media)?.summary?.kind
        // A file goes only sealed to the moderation key; a build without it reports the person instead.
        val msgId = reportingMsg?.takeIf { file == null || chat.canReportFiles }
        val close = {
            reporting = false
            reportingMsg = null
        }
        ReportDialog(
            name,
            uploadsText = msgId != null && file == null,
            onDismiss = close,
            file = file?.let(Presentation::kindLabel),
            fileHandedIn = msgId != null,
        ) { category, note, alsoBlock ->
            close()
            scope.launch { runCatching { chat.report(peer, category, note, msgId, alsoBlock) }.onFailure { error = it.message } }
        }
    }
    if (blocking) {
        Confirm(
            title = "Block $name?",
            text = "They can't message you or see you online. You can unblock them later.",
            action = "block",
            onConfirm = {
                blocking = false
                scope.launch { runCatching { chat.block(peer) }.onFailure { error = it.message } }
            },
            onDismiss = { blocking = false },
        )
    }
}

@Composable
private fun Bubble(
    m: Message,
    retry: () -> Unit,
    /** Theirs only: a long press reports it. */
    report: (() -> Unit)?,
    /** What it carries besides text, above it. */
    attachment: @Composable () -> Unit = {},
) {
    val time = remember(m.at) { java.text.DateFormat.getTimeInstance(java.text.DateFormat.SHORT).format(java.util.Date(m.at)) }
    Row(Modifier.fillMaxWidth().padding(vertical = 4.dp), horizontalArrangement = if (m.outgoing) Arrangement.End else Arrangement.Start) {
        val pressToReport = if (report != null) Modifier.pointerInput(m.msgId) { detectTapGestures(onLongPress = { report() }) } else Modifier
        Column(Modifier.widthIn(max = 300.dp), horizontalAlignment = if (m.outgoing) Alignment.End else Alignment.Start, verticalArrangement = Arrangement.spacedBy(4.dp)) {
            if (m.attachment != null) Box(pressToReport) { attachment() }
            if (m.attachment == null || m.text.isNotBlank()) Text(
                m.text,
                Modifier
                    .then(pressToReport)
                    .background(if (m.outgoing) HQColor.green.copy(alpha = 0.10f) else Color.White.copy(alpha = 0.035f))
                    .border(1.dp, if (m.outgoing) HQColor.green.copy(alpha = 0.22f) else HQColor.hairline)
                    .padding(horizontal = 13.dp, vertical = 10.dp),
                style = ui(14.5.sp, color = if (m.outgoing) HQColor.inkOnGreenBubble else HQColor.inkOnGreyBubble),
            )
            val (status, color) =
                when (m.delivery) {
                    null -> null to HQColor.textDim
                    Delivery.SENDING -> "sending" to HQColor.textDim
                    Delivery.QUEUED -> "queued" to HQColor.warning
                    Delivery.SENT -> "sent" to HQColor.textSecond
                    Delivery.DELIVERED -> "delivered" to HQColor.green
                    Delivery.FAILED -> "not sent · tap to retry" to HQColor.danger
                }
            Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(time.lowercase(), style = mono(10.sp, color = HQColor.textDim))
                if (status != null) {
                    Text(
                        status,
                        if (m.delivery == Delivery.FAILED) Modifier.clickable(onClick = retry) else Modifier,
                        style = mono(10.sp, FontWeight.Medium, color),
                    )
                }
            }
        }
    }
}

@Composable
/** [send] says whether it went; if not, the text comes back to the field. [attach] opens the photo picker. */
private fun Composer(
    attach: (() -> Unit)? = null,
    send: suspend (String) -> Boolean,
) {
    var text by remember { mutableStateOf("") }
    val scope = rememberCoroutineScope()
    val go = {
        val out = text.trim()
        text = ""
        scope.launch { if (!send(out) && text.isEmpty()) text = out }
    }
    Row(Modifier.fillMaxWidth().padding(10.dp), verticalAlignment = Alignment.Bottom, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        if (attach != null) {
            Box(
                Modifier.size(48.dp).border(1.dp, HQColor.hairline).clickable(role = Role.Button, onClick = attach).semantics { contentDescription = "send a photo or video" },
                contentAlignment = Alignment.Center,
            ) { Text("+", style = ui(22.sp, FontWeight.Medium, HQColor.textSecond)) }
        }
        LineField(
            value = text,
            onValueChange = { text = it },
            placeholder = "type a message…",
            modifier = Modifier.weight(1f).testTag("composer"),
            singleLine = false,
            maxLines = 5,
            caret = ">",
        )
        val enabled = text.isNotBlank()
        Box(
            Modifier
                .size(48.dp)
                .alpha(if (enabled) 1f else 0.45f)
                .background(Brush.linearGradient(listOf(HQColor.greenBright, HQColor.greenDeep)))
                .clickable(enabled = enabled, role = Role.Button) { go() }
                .semantics { contentDescription = "send" },
            contentAlignment = Alignment.Center,
        ) { Text("↑", style = ui(20.sp, FontWeight.Bold, HQColor.onGreen)) }
    }
}

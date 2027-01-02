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
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.sizeIn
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
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import hqchat.app.Chat
import hqchat.app.ChatState
import hqchat.app.Contact
import hqchat.app.GroupChat
import hqchat.app.Presentation
import hqchat.app.words
import hqchat.core.Attachment
import hqchat.core.Delivery
import hqchat.core.MediaKind
import hqchat.core.Message
import kotlinx.coroutines.launch

/** What the chat list holds: a person or a group, each one conversation. */
private sealed interface ChatRow {
    val key: String
    val at: Long

    data class Person(val contact: Contact) : ChatRow {
        override val key get() = contact.id
        override val at get() = contact.lastMessage?.at ?: Long.MIN_VALUE
    }

    data class Group(val group: GroupChat) : ChatRow {
        override val key get() = "g:" + group.id
        override val at get() = group.lastMessage?.at ?: Long.MIN_VALUE
    }
}

@Composable
fun ChatListScreen(
    chat: Chat,
    open: (String) -> Unit,
    addContact: () -> Unit,
    openGroup: (String) -> Unit = {},
    newGroup: () -> Unit = {},
) {
    val state by chat.state.collectAsState()
    val friends = state.contacts.filter { it.kind == Contact.Kind.FRIEND }
    if (friends.isEmpty() && state.groups.isEmpty()) {
        EmptyState("no conversations yet", "add someone in contacts to start messaging securely", "add a contact", addContact)
        return
    }
    // People and groups in one list, the newest first; a group the user left sinks to the end.
    val rows =
        (friends.map(ChatRow::Person) + state.groups.map(ChatRow::Group))
            .sortedWith(compareBy<ChatRow> { (it as? ChatRow.Group)?.group?.left == true }.thenByDescending { it.at })
    val now = System.currentTimeMillis()
    Column(Modifier.fillMaxSize()) {
        LazyColumn(Modifier.weight(1f), contentPadding = PaddingValues(horizontal = HQMetric.gutter, vertical = 10.dp)) {
            items(rows, key = { it.key }) { row ->
                when (row) {
                    is ChatRow.Group -> GroupRow(row.group, state.unlocked, now) { openGroup(row.group.id) }
                    is ChatRow.Person -> {
                        val c = row.contact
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
                                style = ui(14.sp, color = if (c.unread > 0u) HQColor.textPrimary else HQColor.textMuted),
                            )
                        }
                    }
                }
            }
        }
        Column(Modifier.fillMaxWidth().padding(horizontal = HQMetric.gutter).padding(top = 10.dp, bottom = 14.dp)) {
            OutlineButton("new group", newGroup, Modifier.testTag("new-group"), icon = Icons.plus)
        }
    }
}

/**
 * A person in a list (ContactRows.swift), on the list's solid surface with a
 * hairline under it: avatar, name and time, a line under them with the unread
 * count at its end, and the row's own actions.
 */
@Composable
fun ContactRow(
    c: Contact,
    onClick: (() -> Unit)?,
    stamp: String? = null,
    trailing: @Composable () -> Unit = {},
    detail: @Composable () -> Unit = { ContactLine(c) },
) {
    ListRow({ Avatar(c.username, 44.dp, online = c.online) }, c.username, onClick, verified = c.verified, stamp = stamp, unread = c.unread, trailing = trailing, detail = detail)
}

/** The row itself, whoever it is about: a person, a group, an invitation to one. */
@Composable
internal fun ListRow(
    avatar: @Composable () -> Unit,
    name: String,
    onClick: (() -> Unit)?,
    modifier: Modifier = Modifier,
    verified: Boolean = false,
    stamp: String? = null,
    unread: UInt = 0u,
    nameColor: Color = HQColor.textPrimary,
    trailing: @Composable () -> Unit = {},
    detail: @Composable () -> Unit,
) {
    Row(
        modifier
            .fillMaxWidth()
            .heightIn(min = HQMetric.row)
            .background(HQColor.surface)
            .drawBehind { drawRect(HQColor.hairline, Offset(0f, size.height - 1.dp.toPx()), Size(size.width, 1.dp.toPx())) }
            .then(if (onClick != null) Modifier.clickable(onClick = onClick) else Modifier)
            .padding(horizontal = 12.dp, vertical = 9.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        avatar()
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                // The name takes the row; the time ends on the row's edge, over the unread count.
                Row(Modifier.weight(1f), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text(name, Modifier.weight(1f, fill = false), style = ui(16.sp, FontWeight.SemiBold, nameColor), maxLines = 1, overflow = TextOverflow.Ellipsis)
                    if (verified) Icon(Icons.check, contentDescription = "verified", Modifier.size(14.dp), tint = HQColor.green)
                }
                if (stamp != null) Text(stamp, style = mono(12.sp, color = HQColor.textDim))
            }
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Box(Modifier.weight(1f)) { detail() }
                // Under the time, so the names and the lines under them end on one edge.
                if (unread > 0u) {
                    Box(Modifier.sizeIn(minWidth = 22.dp, minHeight = 22.dp).background(HQColor.greenBright).padding(horizontal = 6.dp), contentAlignment = Alignment.Center) {
                        Text(unread.toString(), style = mono(12.sp, FontWeight.Bold, HQColor.onGreen))
                    }
                }
            }
        }
        trailing()
    }
}

/** Where a contact stands, in the row's monospace status line. */
@Composable
fun ContactLine(c: Contact) {
    Text(Presentation.contactLine(c), style = mono(12.sp, color = contactTint(c)), maxLines = 1, overflow = TextOverflow.Ellipsis)
}

/** The colour of a contact's status line. */
internal fun contactTint(c: Contact): Color =
    when {
        c.kind == Contact.Kind.INVITE_SENT || c.vanished -> HQColor.warning
        c.kind == Contact.Kind.INVITE_RECEIVED -> HQColor.purpleLight
        c.blocked -> HQColor.dangerLight
        c.online -> HQColor.green
        else -> HQColor.textMuted
    }

/**
 * A friend's line under their name in the conversation: where they are, then
 * whether their key was compared. Amber as a whole until it is: never green
 * while unverified.
 */
@Composable
private fun SessionLine(c: Contact) {
    val friend = c.kind == Contact.Kind.FRIEND && !c.readOnly && c.hasKey
    if (!friend) return ContactLine(c)
    Text(
        Presentation.contactLine(c) + if (c.verified) " · verified" else " · not verified",
        style = mono(12.sp, color = if (c.verified) HQColor.green else HQColor.warning),
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
    )
}

@Composable
fun ConversationScreen(
    chat: Chat,
    peer: String,
    back: () -> Unit,
    /** Opens this contact's screen: verification, what they may send, block, report, remove. */
    person: () -> Unit,
    /** The platform's media; none on a build that can't open or send files. */
    media: MediaSupport? = null,
) {
    val state by chat.state.collectAsState()
    val contact = state.contacts.firstOrNull { it.id == peer }
    val messages = state.conversations[peer].orEmpty()
    val scope = rememberCoroutineScope()
    // A message of theirs, long-pressed: reported with its text.
    var reportingMsg by remember { mutableStateOf<String?>(null) }
    var error by remember { mutableStateOf<String?>(null) }
    val name = contact?.username ?: peer.take(8)

    LaunchedEffect(peer, state.unlocked) {
        chat.open(peer)
        chat.markRead(peer)
    }

    // One smooth bar, no boxes: the bar is the surface and its controls are
    // bright glyphs on it, each HQMetric.tap to hit. A bare glyph is centred in
    // its target, so the bar's own inset is small: the glyphs' ink, not their
    // targets, lands on the gutter the bubbles and the composer share.
    Row(
        Modifier.fillMaxWidth().background(HQColor.screen.copy(alpha = 0.7f)).padding(horizontal = 4.dp, vertical = 6.dp).testTag("prompt:$name"),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(2.dp),
    ) {
        BackControl(back, bare = true)
        // The name and the status open this person's screen; the green settings
        // glyph after them says so, and does the same.
        Row(
            Modifier
                .weight(1f)
                .heightIn(min = HQMetric.tap)
                .clickable(role = Role.Button, onClickLabel = "open this contact", onClick = person)
                .testTag("contact-detail"),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Avatar(name, 38.dp, online = contact?.online)
            Column(verticalArrangement = Arrangement.spacedBy(1.dp)) {
                Text(name, style = ui(17.sp, FontWeight.SemiBold, HQColor.textPrimary), maxLines = 1, overflow = TextOverflow.Ellipsis)
                if (contact != null) SessionLine(contact)
            }
        }
        IconControl(Icons.settings, "contact settings", person, tint = HQColor.green, bare = true)
    }
    Rule(color = HQColor.hairline)

    if (!state.unlocked) {
        UnlockToRead(chat, state)
        return
    }

    val list = rememberLazyListState()
    FollowEnd(list, messages.size)
    Column(Modifier.fillMaxSize().imePadding()) {
        LazyColumn(Modifier.weight(1f).fillMaxWidth(), state = list, contentPadding = PaddingValues(horizontal = HQMetric.gutter, vertical = 12.dp)) {
            items(messages, key = { it.msgId }) { m ->
                Bubble(m, retry = { scope.launch { chat.retry(m.msgId) } }, report = if (m.outgoing) null else ({ reportingMsg = m.msgId })) {
                    when (val a = m.attachment) {
                        null -> Unit
                        is Attachment.Unsupported -> Text("something this version can't show", style = mono(12.sp, color = HQColor.textMuted))
                        is Attachment.Media ->
                            MediaBlock(
                                m,
                                a.summary,
                                contact,
                                state.media[m.msgId],
                                media,
                                allow = { kind -> scope.launch { runCatching { chat.setMediaAllowed(peer, kind, true) }.onFailure { error = it.words() } } },
                                fetch = { scope.launch { runCatching { chat.fetchMedia(peer, m.msgId) }.onFailure { error = it.words() } } },
                                sending = state.uploading[m.msgId],
                            )
                    }
                }
            }
        }
        ErrorText(error)
        if (peer in state.clockSkew) {
            Column(Modifier.padding(horizontal = HQMetric.gutter, vertical = 6.dp).card(HQColor.warning).testTag("clock-skew"), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text("check this device's clock", style = mono(13.sp, FontWeight.Bold, HQColor.warning))
                Text(
                    "@$name's keys for this week don't match the date and time set here, so nothing could be sent. Set the clock to automatic, then try again.",
                    style = ui(13.sp, color = HQColor.textOnCard),
                )
            }
        }
        if (peer in state.resetRequests) {
            Column(Modifier.padding(horizontal = HQMetric.gutter, vertical = 6.dp).card(HQColor.warning).testTag("reset-request"), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text("@$name asks to reset your secure session", style = mono(13.sp, FontWeight.Bold, HQColor.warning))
                Text(
                    "Accept if messages stopped arriving between you. If you didn't expect this, compare safety numbers first: someone holding @$name's key could ask too.",
                    style = ui(13.sp, color = HQColor.textOnCard),
                )
                Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    InlineAction("accept", { scope.launch { runCatching { chat.acceptReset(peer) }.onFailure { error = it.words() } } }, tint = HQColor.green)
                    InlineAction("decline", { scope.launch { runCatching { chat.declineReset(peer) }.onFailure { error = it.words() } } }, tint = HQColor.dangerLight)
                }
            }
        }
        when {
            contact?.blocked == true ->
                Row(Modifier.padding(horizontal = HQMetric.gutter, vertical = 6.dp).card(HQColor.warning).testTag("blocked-bar"), verticalAlignment = Alignment.CenterVertically) {
                    Column(Modifier.weight(1f)) {
                        Text("blocked", style = mono(13.sp, FontWeight.Bold, HQColor.warning))
                        Text("nothing can be sent to @$name, and they can't add you again.", style = ui(13.sp, color = HQColor.textOnCard))
                    }
                    InlineAction("unblock", { scope.launch { runCatching { chat.unblock(peer) }.onFailure { error = it.words() } } }, tint = HQColor.warning)
                }
            contact?.vanished == true ->
                Column(Modifier.padding(horizontal = HQMetric.gutter, vertical = 6.dp).card(HQColor.warning)) {
                    Text("you can't reply to this identity", style = mono(13.sp, FontWeight.Bold, HQColor.warning))
                    Text("@$name signs in with a different key now, which makes them a separate contact.", style = ui(13.sp, color = HQColor.textOnCard))
                }
            else -> {
                var preparing by remember { mutableStateOf<Preparing?>(null) }
                val pick =
                    media?.rememberPicker(
                        preparing = { preparing = it },
                        send = { file ->
                            preparing = null
                            val failure = runCatching { chat.sendFile(peer, file) }.exceptionOrNull()
                            error = failure?.words()
                        },
                        failed = {
                            preparing = null
                            error = it
                        },
                    )
                preparing?.let { now ->
                    PreparingRow(now) {
                        pick?.cancel?.invoke()
                        preparing = null
                    }
                }
                Composer(
                    attach =
                        pick?.let {
                            {
                                error = null
                                it.open()
                            }
                        },
                ) { text ->
                    val failure = runCatching { chat.send(text, peer) }.exceptionOrNull()
                    error = failure?.words()
                    failure == null
                }
            }
        }
    }

    if (reportingMsg != null) {
        val reported = messages.firstOrNull { it.msgId == reportingMsg }
        val file = (reported?.attachment as? Attachment.Media)?.summary?.kind
        // A file goes only sealed to the moderation key; a build without it reports the person instead.
        val msgId = reportingMsg?.takeIf { file == null || chat.canReportFiles }
        val close = { reportingMsg = null }
        ReportDialog(
            name,
            uploadsText = msgId != null && file == null,
            onDismiss = close,
            file = file?.let(Presentation::kindLabel),
            fileHandedIn = msgId != null,
        ) { category, note, alsoBlock -> chat.report(peer, category, note, msgId, alsoBlock) }
    }
}

/** A conversation while the profile is locked: nothing to read, and the way to unlock. */
@Composable
internal fun UnlockToRead(
    chat: Chat,
    state: ChatState,
) {
    val scope = rememberCoroutineScope()
    Column(
        Modifier.fillMaxSize().padding(horizontal = 32.dp),
        verticalArrangement = Arrangement.spacedBy(14.dp, Alignment.CenterVertically),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Icon(Icons.lock, contentDescription = null, Modifier.size(30.dp), tint = HQColor.textSecond)
        Text("unlock to read your messages", style = ui(17.sp, FontWeight.SemiBold, HQColor.textPrimary))
        if (state.unlockDeclined) Text("you declined the unlock", style = mono(13.sp, color = HQColor.textMuted))
        state.unlockFailed?.let { Text(it, Modifier.testTag("unlock-failed"), style = mono(13.sp, color = HQColor.dangerLight)) }
        PrimaryButton("unlock", { scope.launch { chat.unlock() } }, Modifier.padding(top = 4.dp).width(260.dp), icon = Icons.lock)
    }
}

@Composable
internal fun Bubble(
    m: Message,
    retry: () -> Unit,
    /** Theirs only: offered on a long press. */
    report: (() -> Unit)?,
    /** In a group, how many of those it was sealed for have it, in place of "sent" and "delivered". */
    reach: String? = null,
    /** What it carries besides text, above it. */
    attachment: @Composable () -> Unit = {},
) {
    val time = remember(m.at) { java.text.DateFormat.getTimeInstance(java.text.DateFormat.SHORT).format(java.util.Date(m.at)) }
    Row(Modifier.fillMaxWidth().padding(vertical = 4.dp), horizontalArrangement = if (m.outgoing) Arrangement.End else Arrangement.Start) {
        // A long press offers what can be done with a message; a screen reader gets the same as actions.
        var menu by remember { mutableStateOf(false) }
        @Suppress("DEPRECATION")
        val clipboard = LocalClipboardManager.current
        val offers =
            buildList<Pair<String, () -> Unit>> {
                if (m.text.isNotBlank()) add("copy" to { clipboard.setText(AnnotatedString(m.text)) })
                if (report != null) add("report" to report)
            }
        val press = if (offers.isEmpty()) Modifier else Modifier.pointerInput(m.msgId) { detectTapGestures(onLongPress = { menu = true }) }
        val spoken =
            Modifier.semantics {
                customActions =
                    offers.map { (label, act) ->
                        CustomAccessibilityAction(label) {
                            act()
                            true
                        }
                    }
            }
        DropdownMenu(menu, onDismissRequest = { menu = false }, containerColor = HQColor.menu) {
            for ((label, act) in offers) {
                DropdownMenuItem(
                    text = { Text(label, style = ui(16.sp, color = if (label == "report") HQColor.dangerLight else HQColor.textPrimary)) },
                    onClick = {
                        menu = false
                        act()
                    },
                    modifier = Modifier.testTag("message-$label"),
                )
            }
        }
        Column(Modifier.widthIn(max = 300.dp), horizontalAlignment = if (m.outgoing) Alignment.End else Alignment.Start, verticalArrangement = Arrangement.spacedBy(4.dp)) {
            if (m.attachment != null) Box(press) { attachment() }
            if (m.attachment == null || m.text.isNotBlank()) Text(
                m.text,
                Modifier
                    .then(press)
                    .then(spoken)
                    .background(HQColor.surface)
                    .background(if (m.outgoing) HQColor.green.copy(alpha = 0.20f) else Color.White.copy(alpha = 0.05f))
                    .border(1.dp, if (m.outgoing) HQColor.green.copy(alpha = 0.55f) else Color.White.copy(alpha = 0.18f))
                    .padding(horizontal = 14.dp, vertical = 10.dp),
                style = ui(16.sp, color = if (m.outgoing) HQColor.inkOnGreenBubble else HQColor.inkOnGreyBubble),
            )
            val (status, color) =
                when (m.delivery) {
                    null -> null to HQColor.textSecond
                    Delivery.SENDING -> "sending" to HQColor.textSecond
                    Delivery.QUEUED -> "queued" to HQColor.warning
                    Delivery.SENT -> (reach ?: "sent") to HQColor.textSecond
                    Delivery.DELIVERED -> (reach ?: "delivered") to HQColor.green
                    Delivery.FAILED -> "not sent" to HQColor.dangerLight
                }
            Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                // A file with no words of its own is acted on from its time.
                Text(time.lowercase(), if (m.text.isBlank()) spoken else Modifier, style = mono(12.sp, color = HQColor.textSecond))
                if (status != null) Text(status, style = mono(12.sp, FontWeight.Medium, color))
                // A key, not a word to aim at.
                if (m.delivery == Delivery.FAILED) InlineAction("retry", retry, tint = HQColor.dangerLight)
            }
        }
    }
}

@Composable
/** [send] says whether it went; if not, the text comes back to the field. [attach] opens the photo picker. */
internal fun Composer(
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
    // Three keys of one height, on the gutter the bubbles are on.
    Row(Modifier.fillMaxWidth().padding(horizontal = HQMetric.gutter, vertical = 10.dp), verticalAlignment = Alignment.Bottom, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        if (attach != null) IconControl(Icons.photo, "send a photo or video", attach)
        LineField(
            value = text,
            onValueChange = { text = it },
            placeholder = "type a message…",
            modifier = Modifier.weight(1f).testTag("composer"),
            singleLine = false,
            maxLines = 5,
            caret = ">",
            minHeight = HQMetric.tap,
        )
        IconControl(Icons.send, "send", { go() }, solid = true, enabled = text.isNotBlank())
    }
}

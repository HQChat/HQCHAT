package hqchat.app.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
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
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import hqchat.app.AppError
import hqchat.app.Chat
import hqchat.app.Contact
import hqchat.app.GroupChat
import hqchat.app.Presentation
import hqchat.app.words
import hqchat.core.Attachment
import hqchat.core.GroupInviteView
import hqchat.core.MediaKind
import hqchat.core.Message
import kotlinx.coroutines.launch

// A group in the lists people already use, and its conversation
// (Views/Groups on Apple). Drawn with the pieces a contact's row and a
// conversation with one person are made of, so a group reads as one more
// conversation; its tile glows green where a person's glows violet.

/** The group, or a placeholder for the moment after it is forgotten. */
internal fun GroupChat?.orGone(id: String): GroupChat = this ?: GroupChat(id = id, name = null, admin = null, members = emptyList(), left = true)

/** A group in the chat list: its name, who wrote last and what, when, and how much is unread. */
@Composable
fun GroupRow(
    group: GroupChat,
    unlocked: Boolean,
    now: Long,
    onClick: () -> Unit,
) {
    val preview = Presentation.groupPreview(group)
    ListRow(
        avatar = { Row(Modifier.alpha(if (group.left) 0.5f else 1f)) { Avatar(group.title, 44.dp, glow = HQColor.green) } },
        name = group.title,
        onClick = onClick,
        modifier = Modifier.testTag("group:${group.title}"),
        stamp = group.lastMessage?.let { Presentation.stamp(it.at, now) },
        unread = group.unread,
        nameColor = if (group.left) HQColor.textMuted else HQColor.textPrimary,
    ) {
        when {
            group.left || preview == null ->
                Text(
                    Presentation.groupStatus(group.members.size, group.left, group.frozen),
                    style = mono(12.sp, color = if (group.left) HQColor.textSecond else HQColor.green),
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            else ->
                Text(
                    if (unlocked) preview else "locked",
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    style = ui(14.sp, color = if (group.unread > 0u) HQColor.textPrimary else HQColor.textMuted),
                )
        }
    }
}

/**
 * An invitation to a group, among the contacts tab's questions: who asks, how
 * many are in it, and the two answers. A group's name is sealed for its
 * members, so there is none to show before joining.
 */
@Composable
fun GroupInviteRow(
    invite: GroupInviteView,
    join: () -> Unit,
    decline: () -> Unit,
    /** An answer is on its way to the server: the row says so in place of its two answers. */
    working: Boolean = false,
) {
    val from = invite.fromUsername ?: invite.from.take(8)
    ListRow(
        avatar = { Avatar(from, 44.dp, glow = HQColor.green) },
        name = "$from's group",
        onClick = null,
        trailing = {
            if (working) {
                Working()
            } else {
                Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                    InlineAction("decline", decline, Modifier.testTag("decline-group:$from"), tint = null)
                    InlineAction("join", join, Modifier.testTag("join-group:$from"))
                }
            }
        },
    ) {
        // The section says it is an invitation; beside two answers there is room for one fact.
        Text(Presentation.members(invite.members.toInt()), style = mono(12.sp, color = HQColor.green), maxLines = 1, overflow = TextOverflow.Ellipsis)
    }
}

/**
 * A person in a card of a group's screens: their tile, their name, one line
 * about them, and whatever the list puts at the end. The whole row is the
 * control when it has one.
 */
@Composable
internal fun PersonRow(
    name: String,
    detail: String,
    modifier: Modifier = Modifier,
    detailTint: Color = HQColor.textSecond,
    onClick: (() -> Unit)? = null,
    trailing: @Composable () -> Unit = {},
) {
    Row(
        modifier
            .fillMaxWidth()
            .heightIn(min = HQMetric.row)
            .then(if (onClick != null) Modifier.clickable(role = Role.Button, onClick = onClick) else Modifier)
            .padding(horizontal = 14.dp, vertical = 9.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Avatar(name, 38.dp)
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(name, style = ui(16.sp, FontWeight.SemiBold, HQColor.textPrimary), maxLines = 1, overflow = TextOverflow.Ellipsis)
            Text(detail, style = mono(12.sp, FontWeight.Medium, detailTint), maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        trailing()
    }
}

/** Never green while unverified, as on a contact. */
internal fun memberTint(m: hqchat.core.GroupMemberView): Color =
    when {
        m.blocked -> HQColor.warning
        m.verified -> HQColor.green
        m.friend -> HQColor.textSecond
        else -> HQColor.warning
    }

/**
 * A group's conversation: the same bar, bubbles and composer as a
 * conversation with one person, with a name over what others wrote and one
 * line under what this user wrote saying how many it reached.
 */
@Composable
fun GroupConversationScreen(
    chat: Chat,
    group: String,
    back: () -> Unit,
    /** Opens the group's own screen: members, invitations, leaving. */
    info: () -> Unit,
    /** Opens one member's screen. */
    member: (String) -> Unit,
    /** The platform's media; none on a build that can't open or send files. */
    media: MediaSupport? = null,
) {
    val state by chat.state.collectAsState()
    val g = state.groups.firstOrNull { it.id == group }.orGone(group)
    val messages = state.groupConversations[group].orEmpty()
    val scope = rememberCoroutineScope()
    // A message of someone else's, long-pressed: reported with its text.
    var reportingMsg by remember { mutableStateOf<String?>(null) }
    var error by remember { mutableStateOf<String?>(null) }
    val run = { block: suspend () -> Unit ->
        scope.launch { runCatching { block() }.onFailure { error = it.words() } }
        Unit
    }

    LaunchedEffect(group, state.unlocked) { chat.openGroup(group) }
    // Read as it arrives, while this screen is the one in front.
    LaunchedEffect(group, state.unlocked, messages.size) { chat.markGroupRead(group) }

    // The bar a conversation with one person wears: back, who it is with
    // (which opens their screen), and the green settings glyph.
    Row(
        Modifier.fillMaxWidth().background(HQColor.screen.copy(alpha = 0.7f)).padding(horizontal = 4.dp, vertical = 6.dp).testTag("prompt:${g.title}"),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(2.dp),
    ) {
        BackControl(back, bare = true)
        Row(
            Modifier
                .weight(1f)
                .heightIn(min = HQMetric.tap)
                .clickable(role = Role.Button, onClickLabel = "open this group", onClick = info)
                .testTag("group-detail"),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Avatar(g.title, 38.dp, glow = HQColor.green)
            Column(verticalArrangement = Arrangement.spacedBy(1.dp)) {
                Text(g.title, style = ui(17.sp, FontWeight.SemiBold, HQColor.textPrimary), maxLines = 1, overflow = TextOverflow.Ellipsis)
                Text(
                    Presentation.groupStatus(g.members.size, g.left, g.frozen),
                    style = mono(12.sp, color = if (g.left || g.frozen) HQColor.warning else HQColor.green),
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
        IconControl(Icons.settings, "group settings", info, tint = HQColor.green, bare = true)
    }
    Rule(color = HQColor.hairline)

    if (!state.unlocked) {
        UnlockToRead(chat, state)
        return
    }

    /** Whoever wrote [m], in the shape a contact's screens take: the contact when they are one, the member otherwise. */
    fun sender(m: Message): Contact =
        state.contacts.firstOrNull { it.id == m.peer && it.kind == Contact.Kind.FRIEND }
            ?: g.member(m.peer)?.let(Contact::of)
            ?: Contact(m.peer, m.peer.take(8), Contact.Kind.FRIEND)

    val list = rememberLazyListState()
    FollowEnd(list, messages.size)
    Column(Modifier.fillMaxSize().imePadding()) {
        LazyColumn(Modifier.weight(1f).fillMaxWidth(), state = list, contentPadding = PaddingValues(horizontal = HQMetric.gutter, vertical = 12.dp)) {
            itemsIndexed(messages, key = { _, m -> m.msgId }) { i, m ->
                val previous = messages.getOrNull(i - 1)
                if (m.missed > 0u) {
                    Text(
                        Presentation.missed(m.missed, g.nameOf(m.peer)),
                        Modifier.padding(vertical = 6.dp).card(HQColor.warning, 10.dp).testTag("missed"),
                        style = mono(13.sp, FontWeight.Medium, HQColor.warning),
                    )
                }
                // Named when it is someone else's and the one before was not theirs.
                if (!m.outgoing && (m.missed > 0u || previous == null || previous.outgoing || previous.peer != m.peer)) {
                    SenderLine(g, m.peer) { member(m.peer) }
                }
                Bubble(
                    m,
                    retry = { scope.launch { chat.retry(m.msgId) } },
                    report = if (m.outgoing) null else ({ reportingMsg = m.msgId }),
                    reach = Presentation.groupDelivery(m.delivered, m.recipients),
                ) {
                    when (val a = m.attachment) {
                        null -> Unit
                        is Attachment.Unsupported -> Text("something this version can't show", style = mono(12.sp, color = HQColor.textMuted))
                        is Attachment.Media ->
                            MediaBlock(
                                m,
                                a.summary,
                                sender(m),
                                state.media[m.msgId],
                                media,
                                allow = { kind -> run { chat.setMediaAllowed(m.peer, kind, true) } },
                                fetch = { run { chat.fetchGroupMedia(group, m.msgId) } },
                                sending = state.uploading[m.msgId],
                            )
                    }
                }
            }
        }
        ErrorText(error)
        // Said once, when the group was made: which of its first invitations did not go.
        state.groupNotices[group]?.let { notice ->
            Row(Modifier.padding(horizontal = HQMetric.gutter, vertical = 6.dp).card(HQColor.warning).testTag("group-notice"), verticalAlignment = Alignment.CenterVertically) {
                Text(notice, Modifier.weight(1f), style = ui(13.sp, color = HQColor.textOnCard))
                InlineAction("ok", { chat.dismissGroupNotice(group) }, Modifier.testTag("group-notice-ok"), tint = HQColor.warning)
            }
        }
        if (g.frozen && !g.left) {
            Column(Modifier.padding(horizontal = HQMetric.gutter, vertical = 6.dp).card(HQColor.warning).testTag("group-frozen")) {
                Text("no admin any more", style = mono(13.sp, FontWeight.Bold, HQColor.warning))
                Text("nobody can be added to this group or removed from it.", style = ui(13.sp, color = HQColor.textOnCard))
            }
        }
        if (g.adminIsBlocked && !g.left) {
            Row(Modifier.padding(horizontal = HQMetric.gutter, vertical = 6.dp).card(HQColor.warning).testTag("admin-blocked"), verticalAlignment = Alignment.CenterVertically) {
                Column(Modifier.weight(1f)) {
                    Text("you blocked this group's admin", style = mono(13.sp, FontWeight.Bold, HQColor.warning))
                    Text("changes to the group no longer reach you.", style = ui(13.sp, color = HQColor.textOnCard))
                }
                InlineAction("group", info, tint = HQColor.warning)
            }
        }
        if (g.left) {
            Row(Modifier.padding(horizontal = HQMetric.gutter, vertical = 10.dp).card(HQColor.warning).testTag("group-left"), verticalAlignment = Alignment.CenterVertically) {
                Column(Modifier.weight(1f)) {
                    Text("you left this group", style = mono(13.sp, FontWeight.Bold, HQColor.warning))
                    Text("what you have of it stays on this device until you delete it.", style = ui(13.sp, color = HQColor.textOnCard))
                }
                InlineAction("delete", info, tint = HQColor.dangerLight)
            }
        } else {
            var preparing by remember { mutableStateOf<Preparing?>(null) }
            val pick =
                media?.rememberPicker(
                    preparing = { preparing = it },
                    send = { file ->
                        preparing = null
                        val failure = runCatching { chat.sendFileToGroup(group, file) }.exceptionOrNull()
                        error = failure?.let { (it as? AppError)?.message ?: "It wasn't sent." }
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
                val failure = runCatching { chat.sendToGroup(text, group) }.exceptionOrNull()
                error = failure?.let { (it as? AppError)?.message ?: "Not sent." }
                failure == null
            }
        }
    }

    if (reportingMsg != null) {
        val reported = messages.firstOrNull { it.msgId == reportingMsg }
        val writer = reported?.peer
        val file = (reported?.attachment as? Attachment.Media)?.summary?.kind
        // A file goes only sealed to the moderation key; a build without it reports the person instead.
        val msgId = reportingMsg?.takeIf { file == null || chat.canReportFiles }
        val close = { reportingMsg = null }
        ReportDialog(
            writer?.let(g::nameOf).orEmpty(),
            uploadsText = msgId != null && file == null,
            onDismiss = close,
            file = file?.let(Presentation::kindLabel),
            fileHandedIn = msgId != null,
        ) { category, note, alsoBlock ->
            close()
            if (writer != null) run { chat.reportInGroup(group, writer, category, note, msgId, alsoBlock) }
        }
    }
}

/**
 * `@pavel_k`, and that they are not a contact when they are not: a name in a
 * group is only as good as the key behind it. Opens their screen.
 */
@Composable
private fun SenderLine(
    group: GroupChat,
    peer: String,
    open: () -> Unit,
) {
    val who = group.member(peer)
    Row(
        Modifier
            .padding(top = 6.dp)
            .then(if (who != null) Modifier.clickable(role = Role.Button, onClickLabel = "open this member", onClick = open) else Modifier)
            .semantics(mergeDescendants = true) {}
            .testTag("sender:${group.nameOf(peer)}"),
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Text("@${group.nameOf(peer)}", style = mono(12.sp, FontWeight.SemiBold, HQColor.purpleLight))
        if (who != null && !who.friend && !who.me) Text("· not a contact", style = mono(12.sp, FontWeight.Medium, HQColor.warning))
    }
}

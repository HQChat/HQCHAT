package hqchat.app.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import hqchat.app.Chat
import hqchat.app.Contact
import hqchat.app.GroupChat
import hqchat.app.Presentation
import hqchat.app.words
import hqchat.core.GroupMemberView
import hqchat.core.MediaKind
import kotlinx.coroutines.launch

// A group's own screens (Views/Groups on Apple), laid out as a contact's: what
// it is, who is in it, who was asked, and the way out. What only the admin
// can do shows only to the admin.

private enum class GroupAsk { LEAVE, FORGET }

/** Contacts who can be written to, by name: whom a group can ask in. */
private fun invitable(contacts: List<Contact>): List<Contact> =
    contacts.filter { it.kind == Contact.Kind.FRIEND && !it.readOnly }.sortedBy { it.username.lowercase() }

@Composable
fun GroupScreen(
    chat: Chat,
    group: String,
    back: () -> Unit,
    /** Opens one member's screen. */
    member: (String) -> Unit,
    /** Opens the list of contacts to invite. */
    invite: () -> Unit,
    /** The group has left the list: there is nothing left to show about it. */
    gone: () -> Unit,
) {
    val state by chat.state.collectAsState()
    val g = state.groups.firstOrNull { it.id == group }.orGone(group)
    val scope = rememberCoroutineScope()
    var error by remember { mutableStateOf<String?>(null) }
    var asking by remember { mutableStateOf<GroupAsk?>(null) }
    var renaming by remember { mutableStateOf(false) }
    // What the full group answers to "invite a contact", under the members.
    var refusal by remember { mutableStateOf<String?>(null) }
    val run = { block: suspend () -> Unit ->
        scope.launch { error = runCatching { block() }.exceptionOrNull()?.words() }
        Unit
    }

    Header("groups/${Presentation.groupPath(g.name)}", back = back)
    Column(
        Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(HQMetric.gutter),
        verticalArrangement = Arrangement.spacedBy(22.dp),
    ) {
        Column(Modifier.card(HQColor.green, 16.dp), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Avatar(g.title, 76.dp, glow = HQColor.green)
            Text(g.title, style = ui(22.sp, FontWeight.Bold, HQColor.textPrimary), maxLines = 2, overflow = TextOverflow.Ellipsis, textAlign = TextAlign.Center)
            val status = Presentation.groupStatus(g.members.size, g.left, g.frozen)
            Text(
                if (g.iAmAdmin) "$status · you are the admin" else status,
                style = mono(12.sp, color = if (g.left || g.frozen) HQColor.warning else HQColor.green),
                textAlign = TextAlign.Center,
            )
        }
        ErrorText(error, inset = 0.dp)

        if (g.left) {
            // After leaving: only the copy on this device is left to deal with.
            Group("this device", footer = "you are no longer in this group. nothing written in it reaches you.") {
                ActionRow(Icons.chats, "read the conversation", back, subtitle = "what arrived while you were in it", trailing = Trailing.CHEVRON)
                RowDivider()
                ActionRow(
                    Icons.trash,
                    "delete from this device",
                    { asking = GroupAsk.FORGET },
                    Modifier.testTag("group-forget"),
                    tint = HQColor.danger,
                    titleColor = HQColor.dangerLight,
                    subtitle = "removes its messages and files here",
                )
            }
            return@Column
        }

        if (g.canChange) {
            Group("group", HQColor.green) {
                ActionRow(Icons.pencil, "rename", { renaming = true }, Modifier.testTag("group-rename"), subtitle = "only members can read the name", trailing = Trailing.CHEVRON)
            }
        }

        val full = g.members.size + g.invited.size >= GroupChat.MEMBER_LIMIT
        val footer =
            when {
                refusal != null -> refusal?.lowercase()
                g.frozen -> "this group has no admin any more, so nobody can be added or removed."
                g.adminIsBlocked -> "you blocked this group's admin: changes to it no longer reach you. leaving is the way out."
                full && g.canChange -> "this group is full."
                else -> null
            }
        Group(if (g.iAmAdmin) "members · ${g.members.size} of ${GroupChat.MEMBER_LIMIT}" else "members · ${g.members.size}", HQColor.purpleLight, footer = footer) {
            if (g.canChange) {
                ActionRow(
                    Icons.plus,
                    "invite a contact",
                    {
                        refusal = if (full) "This group is full." else null
                        if (!full) invite()
                    },
                    Modifier.testTag("group-invite"),
                    tint = if (full) HQColor.textDim else HQColor.green,
                    subtitle = "they join once they accept",
                    trailing = Trailing.CHEVRON,
                    titleColor = if (full) HQColor.textOff else HQColor.textPrimary,
                )
                RowDivider()
            }
            // This user first, then the admin, then by name.
            val sorted = g.members.sortedWith(compareBy<GroupMemberView> { !it.me }.thenBy { it.id != g.admin }.thenBy { g.nameOf(it.id).lowercase() })
            sorted.forEachIndexed { i, m ->
                if (i > 0) RowDivider()
                val name = g.nameOf(m.id)
                if (m.me) {
                    PersonRow(name, if (m.id == g.admin) "you · admin" else "you")
                } else {
                    PersonRow(name, Presentation.memberLine(m, g.admin), Modifier.testTag("member:$name"), detailTint = memberTint(m), onClick = { member(m.id) }) {
                        Icon(Icons.forward, contentDescription = null, Modifier.size(18.dp), tint = HQColor.textSecond)
                    }
                }
            }
        }

        if (g.iAmAdmin && g.invited.isNotEmpty()) {
            val now = System.currentTimeMillis()
            Group("invited · ${g.invited.size}", HQColor.warning, footer = "only you see these. each joins once they accept.") {
                g.invited.forEachIndexed { i, invitee ->
                    if (i > 0) RowDivider()
                    val name = invitee.username ?: invitee.id.take(8)
                    PersonRow(name, "invite sent · ${Presentation.stamp(invitee.sentAt, now)}", detailTint = HQColor.warning) {
                        InlineAction("withdraw", { run { chat.cancelGroupInvite(group, invitee.id) } }, Modifier.testTag("withdraw:$name"), tint = null)
                    }
                }
            }
        }

        Group("this group") {
            ActionRow(
                Icons.leave,
                "leave group",
                { asking = GroupAsk.LEAVE },
                Modifier.testTag("group-leave"),
                tint = HQColor.danger,
                titleColor = HQColor.dangerLight,
                subtitle =
                    if (g.iAmAdmin && g.members.size > 1) {
                        "hand it to someone first, or it stays without an admin"
                    } else {
                        "nothing written after you leave reaches you"
                    },
            )
        }
    }

    if (renaming) {
        RenameDialog(g.name.orEmpty(), onDismiss = { renaming = false }) { name ->
            renaming = false
            run { chat.renameGroup(group, name) }
        }
    }
    when (asking) {
        null -> Unit
        GroupAsk.LEAVE ->
            Confirm(
                title = "Leave ${g.title}?",
                text =
                    if (g.iAmAdmin && g.members.size > 1) {
                        "You are the admin. If you leave without handing it to someone, nobody can be added or removed any more. Nothing written after you leave reaches you."
                    } else {
                        "Nothing written after you leave reaches you. What you have stays on this device, read-only."
                    },
                action = "leave",
                onConfirm = {
                    asking = null
                    run { chat.leaveGroup(group) }
                },
                onDismiss = { asking = null },
            )
        GroupAsk.FORGET ->
            Confirm(
                title = "Delete ${g.title}?",
                text = "Its messages and files are removed from this device.",
                action = "delete",
                onConfirm = {
                    asking = null
                    scope.launch {
                        error = runCatching { chat.forgetGroup(group) }.exceptionOrNull()?.message
                        if (error == null) gone()
                    }
                },
                onDismiss = { asking = null },
            )
    }
}

/** A new name for a group, asked for the way a confirmation is. */
@Composable
private fun RenameDialog(
    current: String,
    onDismiss: () -> Unit,
    onSave: (String) -> Unit,
) {
    var name by remember { mutableStateOf(current) }
    AlertDialog(
        onDismissRequest = onDismiss,
        containerColor = HQColor.menu,
        title = { Text("Rename group", style = ui(18.sp, FontWeight.SemiBold, HQColor.textPrimary)) },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                Text("Only members can read a group's name.", style = ui(15.sp, color = HQColor.textOnCard))
                LineField(name, { name = it }, "group name", Modifier.testTag("group-name"))
            }
        },
        confirmButton = {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                OutlineButton("cancel", onDismiss, Modifier.weight(1f))
                OutlineButton("save", { onSave(name.trim()) }, Modifier.weight(1f).testTag("confirm"), enabled = GroupChat.isValidName(name) && name.trim() != current)
            }
        },
    )
}

private enum class MemberAsk { REMOVE, HAND_OVER, BLOCK }

/**
 * One member of a group, as this user sees them from inside it: whether their
 * key was compared, what they may send, what the admin can do about them, and
 * the ways to keep them away. A member who is a contact keeps their contact
 * screen; this one is the group's side of them.
 */
@Composable
fun GroupMemberScreen(
    chat: Chat,
    group: String,
    member: String,
    back: () -> Unit,
    /** Opens their contact screen; they are a contact. */
    contact: () -> Unit,
    /** Opens the safety number. */
    verify: () -> Unit,
    /** The platform's media; none on a build that can't open files, which then offers no switches for them. */
    media: MediaSupport? = null,
) {
    val state by chat.state.collectAsState()
    val g = state.groups.firstOrNull { it.id == group }.orGone(group)
    // The member, or what is left of them a moment after they are removed.
    val inGroup = g.member(member)
    val who = inGroup ?: GroupMemberView(id = member, username = null, me = false, friend = false, verified = false)
    val name = g.nameOf(member)
    val scope = rememberCoroutineScope()
    var error by remember { mutableStateOf<String?>(null) }
    var asking by remember { mutableStateOf<MemberAsk?>(null) }
    var reporting by remember { mutableStateOf(false) }
    // A request to be contacts went out from here.
    var askedAsContact by remember { mutableStateOf(false) }
    val run = { block: suspend () -> Unit ->
        scope.launch { error = runCatching { block() }.exceptionOrNull()?.words() }
        Unit
    }

    Header("groups/${Presentation.groupPath(g.name)}/$name", back = back)
    Column(
        Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(HQMetric.gutter),
        verticalArrangement = Arrangement.spacedBy(22.dp),
    ) {
        Column(Modifier.card(HQColor.purple, 16.dp), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Avatar(name, 76.dp)
            Text("@$name", style = ui(22.sp, FontWeight.Bold, HQColor.textPrimary), maxLines = 1, overflow = TextOverflow.Ellipsis)
            Text(
                if (inGroup != null) "in ${g.title} · ${Presentation.memberLine(who, g.admin)}" else "no longer in ${g.title}",
                style = mono(12.sp, color = if (inGroup != null) memberTint(who) else HQColor.warning),
                textAlign = TextAlign.Center,
            )
            Text("id ${Presentation.fingerprint(member)}", style = mono(13.sp, color = HQColor.textSecond))
        }
        ErrorText(error, inset = 0.dp)
        if (inGroup == null) return@Column

        val number = remember(member, state.groups) { chat.safetyNumber(member) }
        Group("encryption", if (who.verified) HQColor.green else HQColor.warning) {
            val (title, detail) =
                when {
                    number == null -> "waiting for their key" to "it arrives with the first message either of you writes here, and is checked against their id"
                    who.verified -> "key verified" to "you compared safety numbers: what you write here is end-to-end encrypted to this person"
                    else -> "key not verified" to "what you write here is end-to-end encrypted to each member, but nothing yet proves this key is @$name's"
                }
            InfoRow(if (who.verified) Icons.shieldOk else Icons.shieldWarn, title, detail, tint = if (who.verified) HQColor.green else HQColor.warning)
            if (number != null) {
                RowDivider()
                ActionRow(
                    Icons.number,
                    if (who.verified) "safety number" else "verify safety number",
                    verify,
                    Modifier.testTag("member-verify"),
                    subtitle = "compare it with @$name, in person or on a call you trust",
                    trailing = Trailing.CHEVRON,
                )
            }
        }

        // What this person may send, here and anywhere else they reach this user.
        if (media != null && !who.blocked) {
            Group("photos and videos", HQColor.purpleLight, footer = "nothing of theirs is downloaded until its type is on.") {
                SwitchRow(
                    "photos from @$name",
                    MediaKind.IMAGE in who.mediaAllowed,
                    { on -> run { chat.setMediaAllowed(member, MediaKind.IMAGE, on) } },
                    Modifier.testTag("allow-photos"),
                    tint = HQColor.purpleLight,
                )
                RowDivider()
                SwitchRow(
                    "videos from @$name",
                    MediaKind.VIDEO in who.mediaAllowed,
                    { on -> run { chat.setMediaAllowed(member, MediaKind.VIDEO, on) } },
                    Modifier.testTag("allow-videos"),
                    tint = HQColor.purpleLight,
                )
            }
        }

        if (g.canChange) {
            Group("admin · only you see this", HQColor.green) {
                ActionRow(Icons.key, "make admin", { asking = MemberAsk.HAND_OVER }, Modifier.testTag("member-hand-over"), subtitle = "hands the group to @$name. you stay a member")
                RowDivider()
                ActionRow(
                    Icons.trash,
                    "remove from group",
                    { asking = MemberAsk.REMOVE },
                    Modifier.testTag("member-remove"),
                    tint = HQColor.danger,
                    titleColor = HQColor.dangerLight,
                    subtitle = "nothing written from now on reaches them",
                )
            }
        }

        Group("this person") {
            val report = @Composable { ActionRow(Icons.flag, "report", { reporting = true }, Modifier.testTag("member-report"), tint = HQColor.warning, subtitle = "tell Frncaa's moderators about @$name") }
            if (who.friend) {
                // Message, block and remove are on their own screen, as ever.
                ActionRow(Icons.contacts, "contact", contact, Modifier.testTag("member-contact"), subtitle = "message @$name, block or remove them", trailing = Trailing.CHEVRON)
                RowDivider()
                report()
            } else {
                if (!who.blocked && who.username != null) {
                    ActionRow(
                        Icons.plus,
                        if (askedAsContact) "request sent" else "add contact",
                        {
                            if (!askedAsContact) {
                                scope.launch {
                                    error = runCatching { chat.invite(name) }.exceptionOrNull()?.message
                                    askedAsContact = error == null
                                }
                            }
                        },
                        Modifier.testTag("member-add-contact"),
                        subtitle = if (askedAsContact) "@$name is a contact once they accept" else "sends @$name a request, to write to each other outside the group",
                    )
                    RowDivider()
                }
                report()
                RowDivider()
                if (who.blocked) {
                    ActionRow(Icons.check, "unblock", { run { chat.unblock(member) } }, Modifier.testTag("member-unblock"), subtitle = "what they write in your groups reaches you again")
                } else {
                    ActionRow(Icons.block, "block", { asking = MemberAsk.BLOCK }, Modifier.testTag("member-block"), tint = HQColor.warning, subtitle = "nothing they write reaches you, in any group")
                }
            }
        }
    }

    if (reporting) {
        ReportDialog(name, uploadsText = false, onDismiss = { reporting = false }) { category, note, alsoBlock ->
            reporting = false
            run { chat.reportInGroup(group, member, category, note, null, alsoBlock) }
        }
    }
    when (asking) {
        null -> Unit
        MemberAsk.REMOVE ->
            Confirm(
                title = "Remove $name from ${g.title}?",
                text = "Nothing written from now on reaches them. What they already received stays with them.",
                action = "remove",
                onConfirm = {
                    asking = null
                    scope.launch {
                        error = runCatching { chat.removeFromGroup(group, member) }.exceptionOrNull()?.message
                        if (error == null) back()
                    }
                },
                onDismiss = { asking = null },
            )
        MemberAsk.HAND_OVER ->
            Confirm(
                title = "Hand ${g.title} to $name?",
                text = "They become its only admin. You stay a member, and only they can give it back.",
                action = "make admin",
                onConfirm = {
                    asking = null
                    run { chat.handOverGroup(group, member) }
                },
                onDismiss = { asking = null },
            )
        MemberAsk.BLOCK ->
            Confirm(
                title = "Block $name?",
                text = "Nothing they write reaches you, in this group or any other, and nothing you write is sent to them. The others still see what both of you write.",
                action = "block",
                onConfirm = {
                    asking = null
                    run { chat.block(member) }
                },
                onDismiss = { asking = null },
            )
    }
}

/** The form for a new group: its name, and the contacts to ask in. */
@Composable
fun NewGroupScreen(
    chat: Chat,
    back: () -> Unit,
    /** The group was made: the form gives way to it. */
    made: (String) -> Unit,
) {
    val state by chat.state.collectAsState()
    var name by remember { mutableStateOf("") }
    var picked by remember { mutableStateOf(setOf<String>()) }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    val scope = rememberCoroutineScope()
    val contacts = invitable(state.contacts)
    // The admin counts too.
    val room = GroupChat.MEMBER_LIMIT - 1
    val create = {
        busy = true
        error = null
        // In the list's order, so the invitations go out as they read.
        val peers = contacts.map { it.id }.filter { it in picked }
        scope.launch {
            val result = runCatching { chat.createGroup(name.trim(), peers) }
            busy = false
            result.onSuccess(made).onFailure { error = it.words() }
        }
    }

    Header("groups/new", back = back)
    Column(Modifier.fillMaxSize().imePadding()) {
        Column(Modifier.weight(1f).verticalScroll(rememberScrollState()).padding(HQMetric.gutter), verticalArrangement = Arrangement.spacedBy(16.dp)) {
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                FieldLabel("group name", Modifier.padding(bottom = 3.dp), HQColor.purpleLight)
                LineField(name, { name = it; error = null }, "weekend hike", Modifier.testTag("group-name"))
                Text("only members can read the name.", style = mono(12.sp, color = HQColor.textMuted))
            }
            if (contacts.isEmpty()) {
                Text("you have no contacts to invite yet. you can make the group now and invite them later.", style = ui(14.sp, color = HQColor.textMuted))
            } else {
                Group(
                    if (picked.isEmpty()) "invite contacts" else "invite contacts · ${picked.size} picked",
                    HQColor.green,
                    footer = if (picked.size >= room) "this group is full." else null,
                ) {
                    contacts.forEachIndexed { i, c ->
                        if (i > 0) RowDivider()
                        val on = c.id in picked
                        PersonRow(
                            c.username,
                            Presentation.contactLine(c),
                            Modifier
                                .toggleable(value = on, role = Role.Checkbox) { now -> picked = if (!now) picked - c.id else if (picked.size < room) picked + c.id else picked }
                                .testTag("pick:${c.username}"),
                            detailTint = contactTint(c),
                        ) {
                            Box(
                                Modifier.size(24.dp).background(if (on) HQColor.green else HQColor.controlOff).border(1.dp, if (on) HQColor.green else HQColor.controlBorder),
                                contentAlignment = Alignment.Center,
                            ) { if (on) Icon(Icons.check, contentDescription = null, Modifier.size(16.dp), tint = HQColor.onGreen) }
                        }
                    }
                }
            }
        }
        Column(Modifier.fillMaxWidth().padding(horizontal = HQMetric.gutter).padding(top = 10.dp, bottom = 14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            ErrorText(error, inset = 0.dp)
            PrimaryButton(
                when {
                    busy -> "creating…"
                    picked.isEmpty() -> "create group"
                    else -> "create group · invite ${picked.size}"
                },
                { create() },
                Modifier.testTag("create-group"),
                enabled = !busy && GroupChat.isValidName(name),
            )
            Text("each person has to accept. you are the admin, and you can hand that over.", style = ui(13.sp, color = HQColor.textMuted))
        }
    }
}

/** The contacts who are not in a group yet, each one tap from an invitation. */
@Composable
fun InviteToGroupScreen(
    chat: Chat,
    group: String,
    back: () -> Unit,
) {
    val state by chat.state.collectAsState()
    val g = state.groups.firstOrNull { it.id == group }.orGone(group)
    val scope = rememberCoroutineScope()
    // Invitations on their way to the server.
    var sending by remember { mutableStateOf(setOf<String>()) }
    // What the server said about the last one it refused, under the list.
    var refusal by remember { mutableStateOf<String?>(null) }
    val inside = g.members.map { it.id }.toSet()
    val invited = g.invited.map { it.id }.toSet()
    val candidates = invitable(state.contacts).filter { it.id !in inside }
    val act = { peer: String, block: suspend () -> Unit ->
        if (peer !in sending) {
            sending = sending + peer
            refusal = null
            scope.launch {
                refusal = runCatching { block() }.exceptionOrNull()?.message
                sending = sending - peer
            }
        }
    }

    Header("groups/${Presentation.groupPath(g.name)}/invite", back = back)
    if (candidates.isEmpty()) {
        EmptyState("nobody left to invite", "every contact of yours is in this group already. only a contact can be invited.")
        return
    }
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(HQMetric.gutter)) {
        Group("your contacts", HQColor.green, footer = refusal?.lowercase() ?: "each joins once they accept. only a contact can be invited.") {
            candidates.forEachIndexed { i, c ->
                if (i > 0) RowDivider()
                val asked = c.id in invited
                PersonRow(c.username, if (asked) "invite sent" else Presentation.contactLine(c), detailTint = if (asked) HQColor.warning else contactTint(c)) {
                    if (asked) {
                        InlineAction("withdraw", { act(c.id) { chat.cancelGroupInvite(group, c.id) } }, Modifier.testTag("withdraw:${c.username}"), tint = null)
                    } else {
                        InlineAction("invite", { act(c.id) { chat.inviteToGroup(group, c.id) } }, Modifier.testTag("invite:${c.username}"))
                    }
                }
            }
        }
    }
}

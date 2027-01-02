package hqchat.app.ui

import androidx.compose.runtime.LaunchedEffect
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.foundation.relocation.bringIntoViewRequester
import androidx.compose.foundation.relocation.BringIntoViewRequester
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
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
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import hqchat.app.Chat
import hqchat.app.Contact
import hqchat.app.Presentation
import hqchat.app.UsernameRule
import hqchat.app.words
import hqchat.core.MediaKind
import kotlinx.coroutines.launch

@Composable
fun ContactsScreen(
    chat: Chat,
    /** Opens a friend's screen. */
    open: (String) -> Unit,
    add: () -> Unit,
) {
    val state by chat.state.collectAsState()
    val scope = rememberCoroutineScope()
    var error by remember { mutableStateOf<String?>(null) }
    // The rows whose action waits for the server: an answer can take as long as the link is slow.
    var busy by remember { mutableStateOf(setOf<String>()) }
    val act = { row: String, block: suspend () -> Unit ->
        if (row !in busy) {
            busy = busy + row
            scope.launch {
                error = runCatching { block() }.exceptionOrNull()?.words()
                busy = busy - row
            }
        }
    }
    val received = state.contacts.filter { it.kind == Contact.Kind.INVITE_RECEIVED }
    val sent = state.contacts.filter { it.kind == Contact.Kind.INVITE_SENT }
    val friends = state.contacts.filter { it.kind == Contact.Kind.FRIEND }

    Column(Modifier.fillMaxWidth().padding(horizontal = HQMetric.gutter).padding(top = 10.dp)) {
        OutlineButton("add contact", add, icon = Icons.plus)
    }
    ErrorText(error)
    LazyColumn(contentPadding = PaddingValues(start = HQMetric.gutter, end = HQMetric.gutter, bottom = 16.dp)) {
        // A friend asks this user into a group: a question like the ones under it.
        if (state.groupInvites.isNotEmpty()) {
            item { SectionTitle("invited to a group · ${state.groupInvites.size}", HQColor.green) }
            items(state.groupInvites, key = { "g:" + it.group }) { invite ->
                val row = "g:" + invite.group
                GroupInviteRow(invite, join = { act(row) { chat.acceptGroup(invite.group) } }, decline = { act(row) { chat.declineGroup(invite.group) } }, working = row in busy)
            }
        }
        if (received.isNotEmpty()) {
            item { SectionTitle("requests", HQColor.purpleLight) }
            items(received, key = { "r:" + it.id }) { c ->
                val row = "r:" + c.id
                ContactRow(c, onClick = null, trailing = {
                    if (row in busy) {
                        Working()
                    } else {
                        Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                            InlineAction("decline", { act(row) { chat.cancel(c) } }, Modifier.testTag("decline:${c.username}"), tint = null)
                            InlineAction("accept", { act(row) { chat.accept(c.id) } }, Modifier.testTag("accept:${c.username}"))
                        }
                    }
                })
            }
        }
        if (sent.isNotEmpty()) {
            item { SectionTitle("sent", HQColor.warning) }
            items(sent, key = { "s:" + it.id }) { c ->
                val row = "s:" + c.id
                ContactRow(c, onClick = null, trailing = {
                    if (row in busy) {
                        Working()
                    } else {
                        InlineAction("withdraw", { act(row) { chat.cancel(c) } }, Modifier.testTag("cancel:${c.username}"), tint = null)
                    }
                })
            }
        }
        item { SectionTitle("contacts", HQColor.green) }
        if (friends.isEmpty()) item { Text("no contacts yet: send a request.", Modifier.padding(vertical = 12.dp), style = ui(14.sp, color = HQColor.textMuted)) }
        // The chevron says the row opens their screen, where everything about them is.
        items(friends, key = { "f:" + it.id }) { c ->
            ContactRow(c, onClick = { open(c.id) }, trailing = { Icon(Icons.forward, contentDescription = null, Modifier.size(18.dp), tint = HQColor.textSecond) })
        }
    }
}

private enum class Ask { BLOCK, REMOVE, RESET }

/**
 * One person (ContactDetailView.swift): who they are, whether their key was
 * compared, what they may send, and what you can do about them. Everything
 * the conversation's `✓` and `⋯` used to hide is here, each in a row of its
 * own.
 */
@Composable
fun ContactScreen(
    chat: Chat,
    peer: String,
    back: () -> Unit,
    /** Opens the conversation with them. */
    message: () -> Unit,
    /** Opens the safety number. */
    verify: () -> Unit,
    /** They were removed: this screen has nothing left to show. */
    removed: () -> Unit,
    /** The platform's media; none on a build that can't open files, which then offers no switches for them. */
    media: MediaSupport? = null,
) {
    val state by chat.state.collectAsState()
    val contact = state.contacts.firstOrNull { it.id == peer }
    val name = contact?.username ?: peer.take(8)
    val scope = rememberCoroutineScope()
    var error by remember { mutableStateOf<String?>(null) }
    var asking by remember { mutableStateOf<Ask?>(null) }
    var reporting by remember { mutableStateOf(false) }
    val run = { block: suspend () -> Unit ->
        scope.launch { error = runCatching { block() }.exceptionOrNull()?.words() }
        Unit
    }

    Header("contacts/$name", back = back)
    // Above what scrolls: an action at the end of the screen that fails is still told here.
    ErrorText(error)
    Column(
        Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(HQMetric.gutter),
        verticalArrangement = Arrangement.spacedBy(22.dp),
    ) {
        Column(Modifier.card(HQColor.purple, 16.dp), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Avatar(name, 76.dp, online = contact?.online)
            Text("@$name", style = ui(22.sp, FontWeight.Bold, HQColor.textPrimary), maxLines = 1, overflow = TextOverflow.Ellipsis)
            if (contact != null) ContactLine(contact)
            Text("id ${Presentation.fingerprint(peer)}", style = mono(13.sp, color = HQColor.textSecond))
        }
        if (contact == null) return@Column

        if (contact.readOnly) {
            OutlineButton("read the conversation", message)
        } else {
            PrimaryButton("message", message, icon = Icons.chats)
        }

        val verified = contact.verified && !contact.vanished
        Group("encryption", if (verified) HQColor.green else HQColor.warning) {
            val (title, detail) =
                when {
                    contact.vanished -> "this identity is gone" to "@$name signs in with a different key now, which makes them a separate contact"
                    !contact.hasKey -> "waiting for their key" to "they need to finish setting up"
                    verified -> "key verified" to "you compared safety numbers: messages are end-to-end encrypted to this person"
                    else -> "key not verified" to "messages are end-to-end encrypted, but nothing yet proves this key is @$name's"
                }
            InfoRow(if (verified) Icons.shieldOk else Icons.shieldWarn, title, detail, tint = if (verified) HQColor.green else HQColor.warning)
            RowDivider()
            ActionRow(
                Icons.number,
                if (verified) "safety number" else "verify safety number",
                verify,
                subtitle = "compare it with @$name, in person or on a call you trust",
                trailing = Trailing.CHEVRON,
            )
            if (!contact.readOnly) {
                RowDivider()
                ActionRow(
                    Icons.reset,
                    "reset secure session",
                    { asking = Ask.RESET },
                    Modifier.testTag("reset-session"),
                    tint = HQColor.warning,
                    subtitle = "only if messages stopped arriving between you",
                )
            }
        }

        if (media != null && !contact.readOnly) {
            Group("photos and videos", HQColor.purpleLight, footer = "nothing of theirs is downloaded until its type is on.") {
                SwitchRow(
                    "photos from @$name",
                    MediaKind.IMAGE in contact.mediaAllowed,
                    { on -> run { chat.setMediaAllowed(peer, MediaKind.IMAGE, on) } },
                    Modifier.testTag("allow-photos"),
                    tint = HQColor.purpleLight,
                )
                RowDivider()
                SwitchRow(
                    "videos from @$name",
                    MediaKind.VIDEO in contact.mediaAllowed,
                    { on -> run { chat.setMediaAllowed(peer, MediaKind.VIDEO, on) } },
                    Modifier.testTag("allow-videos"),
                    tint = HQColor.purpleLight,
                )
            }
        }

        Group("this contact") {
            if (!contact.readOnly) {
                ActionRow(Icons.flag, "report", { reporting = true }, tint = HQColor.warning, subtitle = "tell Frncaa's moderators about @$name")
                RowDivider()
            }
            if (contact.blocked) {
                ActionRow(Icons.check, "unblock", { run { chat.unblock(peer) } })
                RowDivider()
            } else if (!contact.vanished) {
                ActionRow(Icons.block, "block", { asking = Ask.BLOCK }, tint = HQColor.warning, subtitle = "they can't message you or see you online")
                RowDivider()
            }
            // An identity that is gone has no friendship left to end: only the history goes.
            ActionRow(
                Icons.trash,
                if (contact.vanished) "delete conversation" else "remove contact",
                { asking = Ask.REMOVE },
                tint = HQColor.danger,
                titleColor = HQColor.dangerLight,
                subtitle = if (contact.vanished) "the messages are removed from this phone" else "your conversation and shared keys are deleted from this phone",
            )
        }
    }

    if (reporting) {
        ReportDialog(name, uploadsText = false, onDismiss = { reporting = false }) { category, note, alsoBlock -> chat.report(peer, category, note, null, alsoBlock) }
    }
    when (asking) {
        null -> Unit
        Ask.BLOCK ->
            Confirm(
                title = "Block $name?",
                text = "They can't message you, see you online or add you again. Your conversation stays on this phone, read-only, and you can unblock them later.",
                action = "block",
                onConfirm = {
                    asking = null
                    run { chat.block(peer) }
                },
                onDismiss = { asking = null },
            )
        Ask.REMOVE ->
            Confirm(
                title = if (contact?.vanished == true) "Delete this conversation?" else "Remove $name?",
                text =
                    if (contact?.vanished == true) {
                        "It's with an identity that no longer exists, so nothing is unfriended: the messages are just removed from this phone."
                    } else {
                        "Your conversation and shared keys are deleted from this phone."
                    },
                action = if (contact?.vanished == true) "delete" else "remove",
                onConfirm = {
                    asking = null
                    val gone = contact
                    if (gone != null) {
                        scope.launch {
                            error = runCatching { chat.remove(gone) }.exceptionOrNull()?.words()
                            if (error == null) removed()
                        }
                    }
                },
                onDismiss = { asking = null },
            )
        Ask.RESET ->
            Confirm(
                title = "Reset the secure session with $name?",
                text = "Only if messages stopped arriving. $name is asked to accept, and your messages they never received go again on the new session.",
                action = "reset",
                onConfirm = {
                    asking = null
                    run { chat.resetSession(peer) }
                },
                onDismiss = { asking = null },
            )
    }
}

@Composable
fun AddContactScreen(
    chat: Chat,
    back: () -> Unit,
) {
    var name by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    val scope = rememberCoroutineScope()
    val reason = UsernameRule.rejectionReason(name).takeIf { name.isNotEmpty() }
    val send = {
        busy = true
        error = null
        scope.launch {
            val failure = runCatching { chat.invite(UsernameRule.normalized(name)) }.exceptionOrNull()
            busy = false
            if (failure == null) back() else error = failure.words()
        }
    }

    Header("contacts/add", back = back)
    Column(Modifier.fillMaxWidth().padding(HQMetric.gutter), verticalArrangement = Arrangement.spacedBy(16.dp)) {
        Text("send a request to their username. you can talk once they accept.", style = ui(15.sp, color = HQColor.textOnCard))
        Column {
            FieldLabel("username", Modifier.padding(bottom = 9.dp))
            UsernameField(name, { name = it; error = null }, reason)
        }
        ErrorText(error, inset = 0.dp)
        PrimaryButton(if (busy) "sending…" else "send request", { send() }, enabled = !busy && UsernameRule.isValid(name))
    }
}

/** A username field that keeps only what a username may hold, and says why one is refused. */
@Composable
fun UsernameField(
    value: String,
    onChange: (String) -> Unit,
    reason: String?,
) {
    // The line under the field says why a name is refused. A scrolling screen
    // keeps only the field itself above the keyboard, so the line is brought
    // into view with it: when the field is entered, as the keyboard takes its
    // room, and when what the line says changes.
    val whole = remember { BringIntoViewRequester() }
    var entered by remember { mutableStateOf(false) }
    val keyboard = WindowInsets.ime.getBottom(LocalDensity.current)
    LaunchedEffect(entered, keyboard, reason) { if (entered) whole.bringIntoView() }
    Column(
        Modifier.bringIntoViewRequester(whole).onFocusChanged { entered = it.hasFocus },
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        LineField(
            value = value,
            onValueChange = { onChange(UsernameRule.sanitized(it)) },
            placeholder = "handle",
            modifier = Modifier.testTag("username"),
            prefix = "@",
            monospaced = true,
            keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.None, autoCorrectEnabled = false, imeAction = ImeAction.Done),
        )
        Text(reason ?: UsernameRule.HINT, style = mono(12.sp, color = if (reason != null) HQColor.dangerLight else HQColor.textMuted))
    }
}

package hqchat.app.android.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Badge
import androidx.compose.material3.Button
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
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
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import hqchat.app.AppError
import hqchat.app.Chat
import hqchat.app.Contact
import hqchat.core.ConnState
import hqchat.core.Delivery
import hqchat.core.Message
import kotlinx.coroutines.launch

@Composable
fun ConnectionLine(state: ConnState) {
    val text =
        when (state) {
            ConnState.CONNECTED -> return
            ConnState.OFFLINE -> "offline"
            ConnState.CONNECTING -> "connecting…"
            ConnState.AUTHENTICATING -> "signing in…"
        }
    Text(text, Modifier.padding(horizontal = 16.dp), style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.outline)
}

@Composable
fun ChatListScreen(
    chat: Chat,
    open: (String) -> Unit,
    addContact: () -> Unit,
) {
    val state by chat.state.collectAsState()
    val friends =
        state.contacts.filter { it.kind == Contact.Kind.FRIEND }.sortedByDescending { it.lastMessage?.at ?: Long.MIN_VALUE }
    Header("chats")
    ConnectionLine(state.connection)
    if (friends.isEmpty()) {
        Column(Modifier.fillMaxSize().padding(24.dp), verticalArrangement = Arrangement.Center, horizontalAlignment = Alignment.CenterHorizontally) {
            Text("No conversations yet.", style = MaterialTheme.typography.bodyLarge)
            TextButton(onClick = addContact) { Text("add a contact") }
        }
        return
    }
    LazyColumn {
        items(friends, key = { it.id }) { c ->
            ContactRow(c, onClick = { open(c.id) }) {
                val preview =
                    when {
                        c.blocked -> "blocked"
                        c.vanished -> "this account is gone"
                        !state.unlocked -> "locked"
                        else -> c.lastMessage?.text ?: "no messages yet"
                    }
                Text(preview, maxLines = 1, overflow = TextOverflow.Ellipsis, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            HorizontalDivider()
        }
    }
}

@Composable
fun ContactRow(
    c: Contact,
    onClick: (() -> Unit)?,
    trailing: @Composable () -> Unit = {},
    detail: @Composable () -> Unit = {},
) {
    Row(
        Modifier.fillMaxWidth().then(if (onClick != null) Modifier.clickable(onClick = onClick) else Modifier).padding(16.dp, 12.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(Modifier.size(10.dp).background(if (c.online) Color(0xFF2EB67D) else Color.Transparent, CircleShape))
        Spacer(Modifier.size(10.dp))
        Column(Modifier.weight(1f)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(c.username, style = MaterialTheme.typography.titleMedium)
                if (c.verified) Text("  ✓", color = MaterialTheme.colorScheme.primary)
            }
            detail()
        }
        if (c.unread > 0u) Badge { Text(c.unread.toString()) }
        trailing()
    }
}

@Composable
fun ConversationScreen(
    chat: Chat,
    peer: String,
    back: () -> Unit,
    verify: () -> Unit,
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

    Header(name, back = back) {
        Glyph("✓", "verify", verify)
        Box {
            Glyph("⋯", "more", { menu = true })
            DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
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
    ConnectionLine(state.connection)

    if (!state.unlocked) {
        Column(Modifier.fillMaxSize().padding(24.dp), verticalArrangement = Arrangement.Center, horizontalAlignment = Alignment.CenterHorizontally) {
            Text("Unlock to read your messages.", style = MaterialTheme.typography.bodyLarge)
            if (state.unlockDeclined) Text("You declined the unlock.", color = MaterialTheme.colorScheme.outline)
            state.unlockFailed?.let { Text(it, Modifier.padding(top = 8.dp).testTag("unlock-failed"), color = MaterialTheme.colorScheme.error) }
            Button(onClick = { scope.launch { chat.unlock() } }, Modifier.padding(top = 12.dp)) { Text("unlock") }
        }
        return
    }

    val list = rememberLazyListState()
    LaunchedEffect(messages.size) { if (messages.isNotEmpty()) list.animateScrollToItem(messages.size - 1) }
    Column(Modifier.fillMaxSize().imePadding()) {
        LazyColumn(Modifier.weight(1f).fillMaxWidth(), state = list, contentPadding = androidx.compose.foundation.layout.PaddingValues(12.dp)) {
            items(messages, key = { it.msgId }) { m ->
                Bubble(m, retry = { scope.launch { chat.retry(m.msgId) } }, report = if (m.outgoing) null else ({ reportingMsg = m.msgId }))
            }
        }
        ErrorText(error)
        when {
            contact?.blocked == true ->
                Row(Modifier.fillMaxWidth().padding(16.dp), verticalAlignment = Alignment.CenterVertically) {
                    Text("blocked", Modifier.weight(1f), color = MaterialTheme.colorScheme.error)
                    TextButton(onClick = { scope.launch { runCatching { chat.unblock(peer) }.onFailure { error = it.message } } }) { Text("unblock") }
                }
            contact?.vanished == true -> Text("This account is gone.", Modifier.padding(16.dp), color = MaterialTheme.colorScheme.outline)
            else ->
                Composer { text ->
                    val failure = runCatching { chat.send(text, peer) }.exceptionOrNull()
                    error = failure?.let { (it as? AppError)?.message ?: "Not sent." }
                    failure == null
                }
        }
    }

    if (reporting || reportingMsg != null) {
        val msgId = reportingMsg
        val close = {
            reporting = false
            reportingMsg = null
        }
        ReportDialog(name, uploadsText = msgId != null, onDismiss = close) { category, note, alsoBlock ->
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
) {
    Row(Modifier.fillMaxWidth().padding(vertical = 3.dp), horizontalArrangement = if (m.outgoing) Arrangement.End else Arrangement.Start) {
        Column(horizontalAlignment = if (m.outgoing) Alignment.End else Alignment.Start) {
            Text(
                m.text,
                Modifier
                    .widthIn(max = 300.dp)
                    .then(if (report != null) Modifier.pointerInput(m.msgId) { detectTapGestures(onLongPress = { report() }) } else Modifier)
                    .background(
                        if (m.outgoing) MaterialTheme.colorScheme.primaryContainer else MaterialTheme.colorScheme.surfaceVariant,
                        RoundedCornerShape(14.dp),
                    ).padding(12.dp, 8.dp),
            )
            val status =
                when (m.delivery) {
                    null -> null
                    Delivery.SENDING -> "sending"
                    Delivery.QUEUED -> "queued"
                    Delivery.SENT -> "sent"
                    Delivery.DELIVERED -> "delivered"
                    Delivery.FAILED -> "not sent · tap to retry"
                }
            if (status != null) {
                Text(
                    status,
                    Modifier.then(if (m.delivery == Delivery.FAILED) Modifier.clickable(onClick = retry) else Modifier).padding(horizontal = 4.dp),
                    style = MaterialTheme.typography.labelSmall,
                    color = if (m.delivery == Delivery.FAILED) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.outline,
                )
            }
        }
    }
}

@Composable
/** [send] says whether it went; if not, the text comes back to the field. */
private fun Composer(send: suspend (String) -> Boolean) {
    var text by remember { mutableStateOf("") }
    val scope = rememberCoroutineScope()
    Row(Modifier.fillMaxWidth().padding(8.dp), verticalAlignment = Alignment.CenterVertically) {
        OutlinedTextField(
            value = text,
            onValueChange = { text = it },
            modifier = Modifier.weight(1f).testTag("composer"),
            placeholder = { Text("type a message…") },
            maxLines = 5,
        )
        Glyph("↑", "send", enabled = text.isNotBlank(), onClick = {
            val out = text.trim()
            text = ""
            scope.launch { if (!send(out) && text.isEmpty()) text = out }
        })
    }
}

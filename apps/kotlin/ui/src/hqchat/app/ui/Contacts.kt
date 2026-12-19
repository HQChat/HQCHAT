package hqchat.app.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import hqchat.app.Chat
import hqchat.app.Contact
import hqchat.app.UsernameRule
import kotlinx.coroutines.launch

@Composable
fun ContactsScreen(
    chat: Chat,
    open: (String) -> Unit,
    add: () -> Unit,
) {
    val state by chat.state.collectAsState()
    val scope = rememberCoroutineScope()
    var error by remember { mutableStateOf<String?>(null) }
    val act = { block: suspend () -> Unit -> scope.launch { error = runCatching { block() }.exceptionOrNull()?.message } }
    val received = state.contacts.filter { it.kind == Contact.Kind.INVITE_RECEIVED }
    val sent = state.contacts.filter { it.kind == Contact.Kind.INVITE_SENT }
    val friends = state.contacts.filter { it.kind == Contact.Kind.FRIEND }

    Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 10.dp)) {
        OutlineButton("add contact", add)
    }
    ErrorText(error)
    LazyColumn {
        if (received.isNotEmpty()) {
            item { SectionTitle("requests", HQColor.purpleLight) }
            items(received, key = { "r:" + it.id }) { c ->
                ContactRow(c, onClick = null, trailing = {
                    Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        InlineAction("decline", { act { chat.cancel(c) } }, Modifier.testTag("decline:${c.username}"), tint = HQColor.textMuted)
                        InlineAction("accept", { act { chat.accept(c.id) } }, Modifier.testTag("accept:${c.username}"))
                    }
                })
            }
        }
        if (sent.isNotEmpty()) {
            item { SectionTitle("sent", HQColor.warning) }
            items(sent, key = { "s:" + it.id }) { c ->
                ContactRow(c, onClick = null, trailing = {
                    InlineAction("withdraw", { act { chat.cancel(c) } }, Modifier.testTag("cancel:${c.username}"), tint = HQColor.textMuted)
                })
            }
        }
        item { SectionTitle("friends", HQColor.green) }
        if (friends.isEmpty()) item { Text("no friends yet: send a request.", Modifier.padding(16.dp), style = ui(13.sp, color = HQColor.textMuted)) }
        items(friends, key = { "f:" + it.id }) { c -> ContactRow(c, onClick = { open(c.id) }) }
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
            if (failure == null) back() else error = failure.message
        }
    }

    Header("contacts/add", back = back)
    Column(Modifier.fillMaxWidth().padding(16.dp), verticalArrangement = Arrangement.spacedBy(14.dp)) {
        Text("send a request to their username. you can talk once they accept.", style = ui(14.sp, color = HQColor.textOnCard))
        Column {
            FieldLabel("username", Modifier.padding(bottom = 9.dp))
            UsernameField(name, { name = it; error = null }, reason)
        }
        ErrorText(error)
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
    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        LineField(
            value = value,
            onValueChange = { onChange(UsernameRule.sanitized(it)) },
            placeholder = "handle",
            modifier = Modifier.testTag("username"),
            prefix = "@",
            monospaced = true,
            keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.None, autoCorrectEnabled = false, imeAction = ImeAction.Done),
        )
        Text(reason ?: UsernameRule.HINT, style = mono(11.sp, color = if (reason != null) HQColor.dangerLight else HQColor.textMuted))
    }
}

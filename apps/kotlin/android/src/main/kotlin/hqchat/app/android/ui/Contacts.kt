package hqchat.app.android.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.Button
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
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

    Header("contacts") { Button(onClick = add, Modifier.padding(end = 8.dp)) { Text("add contact") } }
    ErrorText(error)
    LazyColumn {
        if (received.isNotEmpty()) {
            item { SectionTitle("requests") }
            items(received, key = { "r:" + it.id }) { c ->
                ContactRow(c, onClick = null, trailing = {
                    Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                        TextButton(onClick = { act { chat.cancel(c) } }, Modifier.testTag("decline:${c.username}")) { Text("decline") }
                        Button(onClick = { act { chat.accept(c.id) } }, Modifier.testTag("accept:${c.username}")) { Text("accept") }
                    }
                })
            }
        }
        if (sent.isNotEmpty()) {
            item { SectionTitle("sent") }
            items(sent, key = { "s:" + it.id }) { c ->
                ContactRow(c, onClick = null, trailing = {
                    TextButton(onClick = { act { chat.cancel(c) } }, Modifier.testTag("cancel:${c.username}")) { Text("withdraw") }
                }) { Text("waiting for them to accept", color = MaterialTheme.colorScheme.outline) }
            }
        }
        item { SectionTitle("friends") }
        if (friends.isEmpty()) item { Text("No friends yet: send a request.", Modifier.padding(16.dp), color = MaterialTheme.colorScheme.outline) }
        items(friends, key = { "f:" + it.id }) { c ->
            ContactRow(c, onClick = { open(c.id) }) {
                when {
                    c.blocked -> Text("blocked", color = MaterialTheme.colorScheme.error)
                    c.vanished -> Text("this account is gone", color = MaterialTheme.colorScheme.outline)
                    !c.hasKey -> Text("setting up…", color = MaterialTheme.colorScheme.outline)
                }
            }
            HorizontalDivider()
        }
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
    Column(Modifier.fillMaxWidth().padding(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Text("Send a request to their username. You can talk once they accept.")
        UsernameField(name, { name = it; error = null }, reason)
        ErrorText(error)
        OutlinedButton(onClick = { send() }, enabled = !busy && UsernameRule.isValid(name), modifier = Modifier.fillMaxWidth()) {
            Text(if (busy) "sending…" else "send request")
        }
    }
}

/** A username field that keeps only what a username may hold, and says why one is refused. */
@Composable
fun UsernameField(
    value: String,
    onChange: (String) -> Unit,
    reason: String?,
) {
    OutlinedTextField(
        value = value,
        onValueChange = { onChange(UsernameRule.sanitized(it)) },
        modifier = Modifier.fillMaxWidth().testTag("username"),
        label = { Text("username") },
        prefix = { Text("@") },
        singleLine = true,
        isError = reason != null,
        supportingText = { Text(reason ?: UsernameRule.HINT) },
        keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.None, autoCorrectEnabled = false, imeAction = ImeAction.Done),
    )
}

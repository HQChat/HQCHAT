package hqchat.app.android.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.selection.selectable
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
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
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import hqchat.app.Chat
import kotlinx.coroutines.launch

/** The safety number both phones show; matching, the friend is marked verified. */
@Composable
fun VerifyScreen(
    chat: Chat,
    peer: String,
    back: () -> Unit,
) {
    val state by chat.state.collectAsState()
    val contact = state.contacts.firstOrNull { it.id == peer }
    val name = contact?.username ?: peer.take(8)
    val number = remember(peer, contact?.hasKey) { chat.safetyNumber(peer) }
    val scope = rememberCoroutineScope()
    var error by remember { mutableStateOf<String?>(null) }

    Header("$name/verify", back = back)
    Column(Modifier.fillMaxWidth().padding(16.dp), verticalArrangement = Arrangement.spacedBy(16.dp), horizontalAlignment = Alignment.CenterHorizontally) {
        Text("Compare this number with the one on $name's phone, in person or on a call you trust. If they match, no one is in the middle.")
        if (number == null) {
            Text("No key from $name yet: they need to finish setting up.", color = MaterialTheme.colorScheme.outline)
            return@Column
        }
        Text(number, style = MaterialTheme.typography.headlineSmall, fontFamily = FontFamily.Monospace, textAlign = TextAlign.Center)
        val verified = contact?.verified == true
        if (verified) Text("✓ verified", color = MaterialTheme.colorScheme.primary)
        ErrorText(error)
        val toggle = {
            scope.launch { error = runCatching { chat.setVerified(peer, !verified) }.exceptionOrNull()?.message }
        }
        if (verified) {
            OutlinedButton(onClick = { toggle() }) { Text("mark as not verified") }
        } else {
            Button(onClick = { toggle() }) { Text("mark as verified") }
        }
    }
}

private val CATEGORIES = listOf("spam", "harassment", "impersonation", "illegal content", "other")

/** What to report, an optional note, and whether to block too. */
@Composable
fun ReportDialog(
    name: String,
    /** A message is reported: its text goes with the report. */
    uploadsText: Boolean,
    onDismiss: () -> Unit,
    onSend: (category: String, note: String?, block: Boolean) -> Unit,
) {
    var category by remember { mutableStateOf<String?>(null) }
    var note by remember { mutableStateOf("") }
    var block by remember { mutableStateOf(false) }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(if (uploadsText) "Report this message" else "Report $name") },
        text = {
            Column {
                if (uploadsText) {
                    Text(
                        "This message's text is sent to HQChat's moderators with your report, and can't be taken back. Your other messages stay encrypted.",
                        Modifier.testTag("report-uploads-text"),
                    )
                } else {
                    Text("The report goes to HQChat's moderators with $name's username. Your messages stay encrypted.")
                }
                for (c in CATEGORIES) {
                    Row(Modifier.fillMaxWidth().selectable(selected = c == category, onClick = { category = c }), verticalAlignment = Alignment.CenterVertically) {
                        RadioButton(selected = c == category, onClick = null)
                        Text(c, Modifier.padding(start = 8.dp))
                    }
                }
                OutlinedTextField(note, { note = it.take(500) }, Modifier.fillMaxWidth(), label = { Text("note (optional)") }, maxLines = 3)
                Row(Modifier.fillMaxWidth().padding(top = 8.dp), verticalAlignment = Alignment.CenterVertically) {
                    Text("also block $name", Modifier.weight(1f))
                    Switch(checked = block, onCheckedChange = { block = it }, modifier = Modifier.testTag("also-block"))
                }
            }
        },
        confirmButton = {
            Button(onClick = { category?.let { onSend(it, note.trim().ifEmpty { null }, block) } }, enabled = category != null) { Text("send report") }
        },
        dismissButton = { TextButton(onClick = onDismiss) { Text("cancel") } },
    )
}

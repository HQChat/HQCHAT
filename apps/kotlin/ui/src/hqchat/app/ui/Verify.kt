package hqchat.app.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.selection.selectable
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.RadioButton
import androidx.compose.material3.RadioButtonDefaults
import androidx.compose.material3.Switch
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
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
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
        Text(
            "Compare this number with the one on $name's phone, in person or on a call you trust. If they match, no one is in the middle.",
            style = ui(14.sp, color = HQColor.textOnCard),
        )
        if (number == null) {
            Text("No key from $name yet: they need to finish setting up.", style = mono(12.sp, color = HQColor.textMuted))
            return@Column
        }
        FieldLabel("safety number", tint = HQColor.purpleLight)
        Text(
            number,
            Modifier.card(HQColor.purpleLight, 18.dp),
            style = mono(20.sp, FontWeight.SemiBold, HQColor.textPrimary).copy(letterSpacing = 1.sp, lineHeight = 30.sp),
            textAlign = TextAlign.Center,
        )
        val verified = contact?.verified == true
        if (verified) Text("✓ verified", style = mono(13.sp, FontWeight.Bold, HQColor.green))
        ErrorText(error)
        val toggle = {
            scope.launch { error = runCatching { chat.setVerified(peer, !verified) }.exceptionOrNull()?.message }
        }
        if (verified) {
            OutlineButton("mark as not verified", { toggle() })
        } else {
            PrimaryButton("mark as verified", { toggle() })
        }
        if (contact != null && !contact.readOnly) {
            var confirming by remember { mutableStateOf(false) }
            OutlineButton("reset secure session", { confirming = true }, Modifier.testTag("reset-session"), danger = true)
            Text("If messages stopped arriving between you.", style = mono(11.5.sp, color = HQColor.textMuted))
            if (confirming) {
                AlertDialog(
                    onDismissRequest = { confirming = false },
                    containerColor = HQColor.menu,
                    title = { Text("Reset the secure session with $name?", style = ui(18.sp, FontWeight.SemiBold, HQColor.textPrimary)) },
                    text = { Text("Only if messages stopped arriving. $name is asked to accept, and your messages they never received go again on the new session.") },
                    confirmButton = {
                        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            OutlineButton("cancel", { confirming = false }, Modifier.weight(1f))
                            OutlineButton("reset", {
                                confirming = false
                                scope.launch {
                                    error = runCatching { chat.resetSession(peer) }.exceptionOrNull()?.message
                                    if (error == null) back()
                                }
                            }, Modifier.weight(1f).testTag("reset-confirm"), danger = true)
                        }
                    },
                )
            }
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
    /** A file of theirs is reported: its kind ("photo"). */
    file: String? = null,
    /** The file goes with the report, sealed to the moderators; false on a build that can't hand files in. */
    fileHandedIn: Boolean = false,
    onSend: (category: String, note: String?, block: Boolean) -> Unit,
) {
    var category by remember { mutableStateOf<String?>(null) }
    var note by remember { mutableStateOf("") }
    var block by remember { mutableStateOf(false) }
    val title =
        when {
            file != null && fileHandedIn -> "Report this $file"
            uploadsText -> "Report this message"
            else -> "Report $name"
        }
    AlertDialog(
        onDismissRequest = onDismiss,
        containerColor = HQColor.menu,
        title = { Text(title, style = ui(18.sp, FontWeight.SemiBold, HQColor.textPrimary)) },
        text = {
            Column {
                if (file != null && fileHandedIn) {
                    Text(
                        "This $file is sent to HQChat's moderators with your report, sealed so only they can open it, and can't be taken back. Your other messages stay encrypted.",
                        Modifier.testTag("report-uploads-file"),
                    )
                } else if (file != null) {
                    Text(
                        "This version can't hand in the $file itself: the report goes to HQChat's moderators with $name's username. Your messages stay encrypted.",
                        Modifier.testTag("report-file-withheld"),
                    )
                } else if (uploadsText) {
                    Text(
                        "This message's text is sent to HQChat's moderators with your report, and can't be taken back. Your other messages stay encrypted.",
                        Modifier.testTag("report-uploads-text"),
                    )
                } else {
                    Text("The report goes to HQChat's moderators with $name's username. Your messages stay encrypted.")
                }
                for (c in CATEGORIES) {
                    Row(Modifier.fillMaxWidth().selectable(selected = c == category, onClick = { category = c }), verticalAlignment = Alignment.CenterVertically) {
                        RadioButton(selected = c == category, onClick = null, colors = RadioButtonDefaults.colors(selectedColor = HQColor.green))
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
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                OutlineButton("cancel", onDismiss, Modifier.weight(1f))
                OutlineButton("send report", { category?.let { onSend(it, note.trim().ifEmpty { null }, block) } }, Modifier.weight(1f), danger = true, enabled = category != null)
            }
        },
    )
}

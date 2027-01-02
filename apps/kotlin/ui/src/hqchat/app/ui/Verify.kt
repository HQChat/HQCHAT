package hqchat.app.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Icon
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.RadioButton
import androidx.compose.material3.RadioButtonDefaults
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
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import hqchat.app.Chat
import hqchat.app.Contact
import hqchat.app.Presentation
import hqchat.app.words
import hqchat.core.reportCategories
import kotlinx.coroutines.launch

/**
 * The safety number both phones show; matching, the friend is marked verified.
 * Resetting the session is on the contact's screen, with the rest of what can
 * be done about them.
 */
@Composable
fun VerifyScreen(
    chat: Chat,
    peer: String,
    back: () -> Unit,
    /** The group [peer] is a member of, when the number is asked for from inside it: they need not be a contact. */
    group: String? = null,
) {
    val state by chat.state.collectAsState()
    val inGroup = group?.let { id -> state.groups.firstOrNull { it.id == id } }
    val contact = inGroup?.member(peer)?.let(Contact::of) ?: state.contacts.firstOrNull { it.id == peer }
    val name = contact?.username ?: peer.take(8)
    val number = remember(peer, contact?.hasKey) { chat.safetyNumber(peer) }
    val scope = rememberCoroutineScope()
    var error by remember { mutableStateOf<String?>(null) }

    Header(if (inGroup != null) "groups/${Presentation.groupPath(inGroup.name)}/$name/verify" else "contacts/$name/verify", back = back)
    Column(Modifier.fillMaxWidth().padding(HQMetric.gutter), verticalArrangement = Arrangement.spacedBy(16.dp), horizontalAlignment = Alignment.CenterHorizontally) {
        Text(
            "Compare this number with the one on $name's phone, in person or on a call you trust. If they match, no one is in the middle.",
            style = ui(15.sp, color = HQColor.textOnCard),
        )
        if (number == null) {
            Text("No key from $name yet: they need to finish setting up.", style = mono(13.sp, color = HQColor.textMuted))
            return@Column
        }
        FieldLabel("safety number", tint = HQColor.purpleLight)
        SelectionContainer {
            Text(
                number,
                Modifier.card(HQColor.purpleLight, 18.dp),
                style = mono(20.sp, FontWeight.SemiBold, HQColor.textPrimary).copy(letterSpacing = 1.sp, lineHeight = 30.sp),
                textAlign = TextAlign.Center,
            )
        }
        val verified = contact?.verified == true
        if (verified) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                Icon(Icons.check, contentDescription = null, Modifier.size(16.dp), tint = HQColor.green)
                Text("verified", style = mono(14.sp, FontWeight.Bold, HQColor.green))
            }
        }
        ErrorText(error, inset = 0.dp)
        val toggle = {
            scope.launch { error = runCatching { chat.setVerified(peer, !verified) }.exceptionOrNull()?.words() }
        }
        if (verified) {
            OutlineButton("mark as not verified", { toggle() })
        } else {
            PrimaryButton("mark as verified", { toggle() }, icon = Icons.check)
        }
    }
}

/**
 * What to report, an optional note, and whether to block too. It stays open
 * until the answer: a report that did not go says why with what was filled
 * in still there, and one that did is confirmed.
 */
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
    /** Files the report; throws what there is to say when it does not go. */
    onSend: suspend (category: String, note: String?, block: Boolean) -> Unit,
) {
    val categories = remember { reportCategories() }
    var category by remember { mutableStateOf<String?>(null) }
    var note by remember { mutableStateOf("") }
    var block by remember { mutableStateOf(false) }
    var sending by remember { mutableStateOf(false) }
    var sent by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    val scope = rememberCoroutineScope()
    val send = { what: String ->
        sending = true
        error = null
        scope.launch {
            error = runCatching { onSend(what, note.trim().ifEmpty { null }, block) }.exceptionOrNull()?.words()
            sending = false
            sent = error == null
        }
    }
    if (sent) {
        AlertDialog(
            onDismissRequest = onDismiss,
            containerColor = HQColor.menu,
            title = { Text("Report sent", style = ui(18.sp, FontWeight.SemiBold, HQColor.textPrimary)) },
            text = {
                Text(
                    if (block) "Frncaa's moderators will read it. $name is blocked." else "Frncaa's moderators will read it.",
                    Modifier.testTag("report-sent"),
                    style = ui(15.sp, color = HQColor.textOnCard),
                )
            },
            confirmButton = { OutlineButton("done", onDismiss, Modifier.testTag("report-done")) },
        )
        return
    }
    val title =
        when {
            file != null && fileHandedIn -> "Report this $file"
            uploadsText -> "Report this message"
            else -> "Report $name"
        }
    AlertDialog(
        onDismissRequest = { if (!sending) onDismiss() },
        containerColor = HQColor.menu,
        title = { Text(title, style = ui(18.sp, FontWeight.SemiBold, HQColor.textPrimary)) },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState())) {
                if (file != null && fileHandedIn) {
                    Text(
                        "This $file is sent to Frncaa's moderators with your report, sealed so only they can open it, and can't be taken back. Your other messages stay encrypted.",
                        Modifier.testTag("report-uploads-file"),
                    )
                } else if (file != null) {
                    Text(
                        "This version can't hand in the $file itself: the report goes to Frncaa's moderators with $name's username. Your messages stay encrypted.",
                        Modifier.testTag("report-file-withheld"),
                    )
                } else if (uploadsText) {
                    Text(
                        "This message's text is sent to Frncaa's moderators with your report, and can't be taken back. Your other messages stay encrypted.",
                        Modifier.testTag("report-uploads-text"),
                    )
                } else {
                    Text("The report goes to Frncaa's moderators with $name's username. Your messages stay encrypted.")
                }
                // Each a row as tall as a button: the row is the choice, not its 20 dp ring.
                for (c in categories) {
                    Row(
                        Modifier.fillMaxWidth().heightIn(min = HQMetric.tap).selectable(selected = c.id == category, role = Role.RadioButton, onClick = { category = c.id }),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        RadioButton(selected = c.id == category, onClick = null, colors = RadioButtonDefaults.colors(selectedColor = HQColor.green, unselectedColor = HQColor.textSecond))
                        Text(c.label, Modifier.padding(start = 10.dp), style = ui(16.sp, color = HQColor.textPrimary))
                    }
                }
                OutlinedTextField(note, { note = it.take(500) }, Modifier.fillMaxWidth(), label = { Text("note (optional)") }, maxLines = 3)
                SwitchRow("also block $name", block, { block = it }, Modifier.padding(top = 8.dp).testTag("also-block"), inset = 0.dp)
                ErrorText(error, inset = 0.dp)
            }
        },
        confirmButton = {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                OutlineButton("cancel", onDismiss, Modifier.weight(1f), enabled = !sending)
                OutlineButton(if (sending) "sending…" else "send report", { category?.let { send(it) } }, Modifier.weight(1f), danger = true, enabled = category != null && !sending)
            }
        },
    )
}

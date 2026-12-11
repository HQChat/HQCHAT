package hqchat.app.android.ui

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.unit.dp
import hqchat.app.Deployment
import kotlinx.coroutines.launch

@Composable
fun SettingsScreen(
    account: Account,
    actions: AccountActions,
) {
    val scope = rememberCoroutineScope()
    val links = LocalUriHandler.current
    var deleting by remember { mutableStateOf(false) }
    var erasing by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    val pad = Modifier.padding(horizontal = 16.dp)

    Header("settings")
    Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState())) {
        SectionTitle("account")
        Text(account.username?.let { "@$it" } ?: "no username yet", pad, style = MaterialTheme.typography.titleMedium)
        account.usernameRejected?.let {
            Text("@$it was taken before you could claim it. Pick another from a new profile.", pad, color = MaterialTheme.colorScheme.error)
        }

        SectionTitle("security")
        Text("Your key: ", pad, color = MaterialTheme.colorScheme.outline)
        Text(account.protection, pad)
        if (account.softwareOnly) {
            Text(
                "This phone keeps your key in software, not in a secure chip: someone who gets into its storage could copy it. Messages are still end-to-end encrypted.",
                pad.padding(top = 6.dp).testTag("software-warning"),
                color = MaterialTheme.colorScheme.error,
            )
        }
        TextButton(onClick = actions::lock, Modifier.padding(start = 4.dp)) { Text("lock now") }

        SectionTitle("notifications")
        Row(pad.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f)) {
                Text("keep connected")
                Text(
                    "A quiet notification keeps HQChat running, so messages arrive even when push is late.",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.outline,
                )
            }
            Switch(checked = account.keepConnected, onCheckedChange = actions::setKeepConnected, modifier = Modifier.testTag("keep-connected"))
        }

        SectionTitle("about")
        Row(Modifier.padding(start = 4.dp)) {
            TextButton(onClick = { links.openUri(Deployment.PRIVACY_URL) }) { Text("privacy") }
            TextButton(onClick = { links.openUri(Deployment.TERMS_URL) }) { Text("terms") }
            TextButton(onClick = { links.openUri(Deployment.SUPPORT_URL) }) { Text("support") }
        }

        SectionTitle("danger zone")
        ErrorText(error)
        TextButton(onClick = { deleting = true }, Modifier.padding(start = 4.dp)) { Text("delete account", color = MaterialTheme.colorScheme.error) }
        TextButton(onClick = { erasing = true }, Modifier.padding(start = 4.dp)) { Text("erase this device", color = MaterialTheme.colorScheme.error) }
    }

    if (deleting) {
        Confirm(
            title = "Delete your account?",
            text = "Your account, your contacts and your messages are deleted from the server and from this phone. This can't be undone.",
            action = "delete",
            onConfirm = {
                deleting = false
                scope.launch { error = runCatching { actions.deleteAccount() }.exceptionOrNull()?.message }
            },
            onDismiss = { deleting = false },
        )
    }
    if (erasing) {
        Confirm(
            title = "Erase everything on this device?",
            text = "Every profile, key and message on this phone is erased. Your accounts stay on the server, but without their keys they can't be used again.",
            action = "erase",
            onConfirm = {
                erasing = false
                actions.resetAllData()
            },
            onDismiss = { erasing = false },
        )
    }
}

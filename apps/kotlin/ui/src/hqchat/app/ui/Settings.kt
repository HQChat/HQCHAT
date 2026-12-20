package hqchat.app.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Switch
import androidx.compose.material3.SwitchDefaults
import androidx.compose.material3.Text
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
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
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

    Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(horizontal = 16.dp).padding(bottom = 24.dp)) {
        SettingsLabel("account", HQColor.green)
        Column(Modifier.card(HQColor.green), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Text(account.username?.let { "@$it" } ?: "no username yet", style = mono(17.sp, FontWeight.SemiBold, HQColor.textPrimary))
            account.usernameRejected?.let {
                Text("@$it was taken before you could claim it. Pick another from a new profile.", style = ui(13.sp, color = HQColor.dangerLight))
            }
        }

        SettingsLabel("security", HQColor.purpleLight)
        Column(Modifier.card(HQColor.purpleLight), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Text("Your key: ", style = mono(11.sp, FontWeight.SemiBold, HQColor.textDim))
            Text(account.protection, style = ui(14.sp, color = HQColor.textOnCard))
            if (account.softwareOnly) {
                Text(
                    "This phone keeps your key in software, not in a secure chip: someone who gets into its storage could copy it. Messages are still end-to-end encrypted.",
                    Modifier.testTag("software-warning"),
                    style = ui(13.sp, color = HQColor.warning),
                )
            }
            InlineAction("lock now", actions::lock, tint = HQColor.purpleLight)
        }

        SettingsLabel("notifications", HQColor.textDim)
        Row(Modifier.card(), verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f).padding(end = 12.dp), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                Text("keep connected", style = ui(15.sp, FontWeight.SemiBold, HQColor.textPrimary))
                Text(
                    "A quiet notification keeps HQChat running, so messages arrive even when push is late.",
                    style = ui(12.5.sp, color = HQColor.textMuted),
                )
            }
            Switch(
                checked = account.keepConnected,
                onCheckedChange = actions::setKeepConnected,
                modifier = Modifier.testTag("keep-connected"),
                colors = SwitchDefaults.colors(checkedTrackColor = HQColor.green, checkedThumbColor = HQColor.onGreen),
            )
        }

        SettingsLabel("media", HQColor.textDim)
        Row(Modifier.card(), verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f).padding(end = 12.dp), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                Text("never show sensitive pictures", style = ui(15.sp, FontWeight.SemiBold, HQColor.textPrimary))
                Text(
                    "A check on this phone blurs pictures that may be sensitive and tells no one. On: they stay blurred, with no \"show anyway\".",
                    style = ui(12.5.sp, color = HQColor.textMuted),
                )
            }
            Switch(
                checked = account.neverShowSensitive,
                onCheckedChange = actions::setNeverShowSensitive,
                modifier = Modifier.testTag("never-show-sensitive"),
                colors = SwitchDefaults.colors(checkedTrackColor = HQColor.green, checkedThumbColor = HQColor.onGreen),
            )
        }

        SettingsLabel("about", HQColor.textDim)
        Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            InlineAction("privacy", { links.openUri(Deployment.PRIVACY_URL) }, tint = HQColor.textSecond)
            InlineAction("terms", { links.openUri(Deployment.TERMS_URL) }, tint = HQColor.textSecond)
            InlineAction("support", { links.openUri(Deployment.SUPPORT_URL) }, tint = HQColor.textSecond)
        }

        SettingsLabel("danger zone", HQColor.danger)
        ErrorText(error)
        Column(Modifier.card(HQColor.danger), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            OutlineButton("delete account", { deleting = true }, danger = true)
            OutlineButton("erase this device", { erasing = true }, danger = true)
        }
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

@Composable
private fun SettingsLabel(
    text: String,
    tint: androidx.compose.ui.graphics.Color,
) {
    FieldLabel(text, Modifier.padding(top = 22.dp, bottom = 9.dp), tint)
}

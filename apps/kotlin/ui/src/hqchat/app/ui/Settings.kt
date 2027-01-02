package hqchat.app.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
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
import hqchat.app.words
import kotlinx.coroutines.launch

@Composable
fun SettingsScreen(
    account: Account,
    actions: AccountActions,
) {
    val scope = rememberCoroutineScope()
    val links = LocalUriHandler.current
    var deleting by remember { mutableStateOf(false) }
    // The server is being asked to delete the account: it can take as long as the link is slow.
    var removing by remember { mutableStateOf(false) }
    var erasing by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }

    // Groups of rows, each row one control as wide as its card: nothing to aim at.
    Column(
        Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(horizontal = HQMetric.gutter).padding(top = 14.dp, bottom = 24.dp),
        verticalArrangement = Arrangement.spacedBy(22.dp),
    ) {
        Row(Modifier.card(HQColor.green), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(14.dp)) {
            Avatar(account.username ?: "?", 52.dp, glow = HQColor.green)
            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Text(account.username?.let { "@$it" } ?: "claiming your username…", style = mono(18.sp, FontWeight.SemiBold, HQColor.textPrimary))
            }
        }

        Group("security", HQColor.purpleLight) {
            InfoRow(Icons.key, "your key", account.protection, tint = HQColor.purpleLight)
            if (account.softwareOnly) {
                Text(
                    "This phone keeps your key in software, not in a secure chip: someone who gets into its storage could copy it. Messages are still end-to-end encrypted.",
                    Modifier.padding(start = 14.dp, end = 14.dp, bottom = 12.dp).testTag("software-warning"),
                    style = ui(13.sp, color = HQColor.warning),
                )
            }
            RowDivider()
            ActionRow(Icons.lock, "lock now", actions::lock, tint = HQColor.purpleLight)
        }

        if (account.offersHide) {
            Group("network") {
                SwitchRow(
                    "hide from the network",
                    account.hide,
                    actions::setHide,
                    Modifier.testTag("hide-mode"),
                    subtitle =
                        if (account.hide) {
                            "Hide mode: to a network this looks like someone scrolling a media app. It uses megabytes of data a minute while open, and texts leave and arrive some seconds later."
                        } else {
                            "Speed mode: the lightest path, for weak networks. A network can tell which app this is and when messages pass, never what they say."
                        },
                )
            }
        }

        Group("notifications") {
            SwitchRow(
                "keep connected",
                account.keepConnected,
                actions::setKeepConnected,
                Modifier.testTag("keep-connected"),
                subtitle = "A quiet notification keeps Frncaa running, so messages arrive even when push is late.",
            )
        }

        Group("media") {
            SwitchRow(
                "never show sensitive pictures",
                account.neverShowSensitive,
                actions::setNeverShowSensitive,
                Modifier.testTag("never-show-sensitive"),
                subtitle = "A check on this phone blurs pictures that may be sensitive and tells no one. On: they stay blurred, with no \"show anyway\".",
            )
        }

        Group("about") {
            ActionRow(Icons.page, "privacy", { links.openUri(Deployment.PRIVACY_URL) }, tint = HQColor.textSecond, trailing = Trailing.EXTERNAL)
            RowDivider()
            ActionRow(Icons.page, "terms", { links.openUri(Deployment.TERMS_URL) }, tint = HQColor.textSecond, trailing = Trailing.EXTERNAL)
            RowDivider()
            ActionRow(Icons.chats, "support", { links.openUri(Deployment.SUPPORT_URL) }, tint = HQColor.textSecond, trailing = Trailing.EXTERNAL)
        }

        Column {
            Group("danger zone", HQColor.danger) {
                ActionRow(
                    Icons.contacts,
                    "delete my account",
                    { if (!removing) deleting = true },
                    Modifier.testTag("delete-account"),
                    tint = HQColor.danger,
                    titleColor = HQColor.dangerLight,
                    subtitle = if (removing) "deleting…" else "from the server and from this phone",
                )
                RowDivider()
                ActionRow(
                    Icons.trash,
                    "reset all data on this device",
                    { erasing = true },
                    tint = HQColor.danger,
                    titleColor = HQColor.dangerLight,
                    subtitle = "every profile, key and message on this phone",
                )
            }
            ErrorText(error, inset = 2.dp)
        }
    }

    if (deleting) {
        Confirm(
            title = "Delete your account?",
            text = "Your account, your contacts and your messages are deleted from the server and from this phone. This can't be undone.",
            action = "delete",
            onConfirm = {
                deleting = false
                removing = true
                scope.launch {
                    error = runCatching { actions.deleteAccount() }.exceptionOrNull()?.words()
                    removing = false
                }
            },
            onDismiss = { deleting = false },
        )
    }
    if (erasing) ResetEverything({ erasing = false }, actions::resetAllData)
}

/** The question before every profile on this phone goes. */
@Composable
internal fun ResetEverything(
    onDismiss: () -> Unit,
    reset: () -> Unit,
) {
    Confirm(
        title = "Reset all data on this device?",
        text = "Every profile, key and message on this phone is deleted. Your accounts stay on the server, but without their keys they can't be used again. To remove an account, delete it instead.",
        action = "reset",
        onConfirm = {
            onDismiss()
            reset()
        },
        onDismiss = onDismiss,
    )
}

package hqchat.app.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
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
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import hqchat.app.Deployment
import hqchat.app.UsernameRule
import kotlinx.coroutines.launch

/** The first screen (WelcomeHero.swift, CreateProfileSheet.swift): pick a username, and a profile is made. */
@Composable
fun Onboarding(onCreate: suspend (String) -> Unit) {
    var name by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    val scope = rememberCoroutineScope()
    val links = LocalUriHandler.current
    val reason = UsernameRule.rejectionReason(name).takeIf { name.isNotEmpty() }

    Backdrop {
        // The field takes the keyboard at launch, so the button that makes the profile
        // sits under what scrolls, not in it: it stays in sight over the keyboard.
        Column(Modifier.fillMaxSize().safeDrawingPadding().imePadding()) {
            Column(
                Modifier.weight(1f).verticalScroll(rememberScrollState()).padding(horizontal = HQMetric.gutter).padding(top = 32.dp, bottom = 16.dp),
                verticalArrangement = Arrangement.spacedBy(22.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
            ) {
                LogoMark(72.dp)
                Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Wordmark(34.sp)
                    Text("private, post-quantum messaging", style = mono(12.sp, FontWeight.SemiBold, HQColor.textSecond).copy(letterSpacing = 2.sp))
                }
                Column(Modifier.card(), verticalArrangement = Arrangement.spacedBy(14.dp)) {
                    Feature(Icons.lock, "end-to-end encrypted", "HQC + AES-256 on every message", HQColor.green)
                    Feature(Icons.key, "keys stay on your device", "secured by the Android Keystore", HQColor.purpleLight)
                    Feature(Icons.contacts, "just a username", "no phone number, no email address", HQColor.green)
                }
                Column(Modifier.fillMaxWidth().padding(top = 4.dp)) {
                    FieldLabel("username", Modifier.padding(bottom = 9.dp))
                    UsernameField(name, { name = it; error = null }, reason)
                }
                ErrorText(error)
                Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    Text("a fresh keypair is forged on-device · keys never leave this phone", style = mono(12.sp, color = HQColor.textMuted), textAlign = TextAlign.Center)
                    Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                        InlineAction("terms", { links.openUri(Deployment.TERMS_URL) }, tint = null)
                        InlineAction("privacy", { links.openUri(Deployment.PRIVACY_URL) }, tint = null)
                    }
                    Text("By making a profile you accept the terms.", style = ui(13.sp, color = HQColor.textMuted), textAlign = TextAlign.Center)
                }
            }
            PrimaryButton(
                if (busy) "making your keys…" else "new profile",
                icon = if (busy) null else Icons.plus,
                onClick = {
                    busy = true
                    error = null
                    scope.launch {
                        error = runCatching { onCreate(UsernameRule.normalized(name)) }.exceptionOrNull()?.let { it.message ?: "The profile couldn't be made." }
                        busy = false
                    }
                },
                enabled = !busy && UsernameRule.isValid(name),
                modifier = Modifier.padding(horizontal = HQMetric.gutter).padding(top = 8.dp, bottom = 16.dp),
            )
        }
    }
}

@Composable
private fun Feature(
    icon: ImageVector,
    title: String,
    subtitle: String,
    tint: Color,
) {
    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(14.dp), verticalAlignment = Alignment.CenterVertically) {
        IconTile(icon, tint, 38.dp)
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(title, style = ui(16.sp, FontWeight.Bold, HQColor.textPrimary))
            Text(subtitle, style = ui(13.sp, color = HQColor.textMuted))
        }
    }
}

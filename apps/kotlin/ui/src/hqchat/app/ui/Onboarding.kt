package hqchat.app.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Icon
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
        Column(
            Modifier.fillMaxSize().safeDrawingPadding().imePadding().verticalScroll(rememberScrollState()).padding(horizontal = 24.dp, vertical = 32.dp),
            verticalArrangement = Arrangement.spacedBy(22.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            LogoMark(72.dp)
            Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Wordmark(34.sp)
                Text("private, post-quantum messaging", style = mono(11.sp, FontWeight.SemiBold, HQColor.textDim).copy(letterSpacing = 2.sp))
            }
            Column(Modifier.padding(horizontal = 8.dp), verticalArrangement = Arrangement.spacedBy(14.dp)) {
                Feature(Icons.lock, "end-to-end encrypted", "HQC + AES-256 on every message", HQColor.green)
                Feature(Icons.key, "keys stay on your device", "secured by the Android Keystore", HQColor.purpleLight)
                Feature(Icons.contacts, "just a username", "no phone number, no email address", HQColor.green)
            }
            Column(Modifier.fillMaxWidth().padding(top = 4.dp)) {
                FieldLabel("username", Modifier.padding(bottom = 9.dp))
                UsernameField(name, { name = it; error = null }, reason)
            }
            ErrorText(error)
            PrimaryButton(
                if (busy) "making your keys…" else "new profile",
                onClick = {
                    busy = true
                    error = null
                    scope.launch {
                        error = runCatching { onCreate(UsernameRule.normalized(name)) }.exceptionOrNull()?.let { it.message ?: "The profile couldn't be made." }
                        busy = false
                    }
                },
                enabled = !busy && UsernameRule.isValid(name),
            )
            Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Text("a fresh keypair is forged on-device · keys never leave this phone", style = mono(11.sp, color = HQColor.textMuted), textAlign = TextAlign.Center)
                Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    InlineAction("terms", { links.openUri(Deployment.TERMS_URL) }, tint = HQColor.textSecond)
                    InlineAction("privacy", { links.openUri(Deployment.PRIVACY_URL) }, tint = HQColor.textSecond)
                }
                Text("By making a profile you accept the terms.", style = ui(12.sp, color = HQColor.textMuted), textAlign = TextAlign.Center)
            }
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
        val shape = RoundedCornerShape(5.dp)
        Box(Modifier.size(38.dp).background(tint.copy(alpha = 0.1f), shape).border(1.dp, tint.copy(alpha = 0.35f), shape), contentAlignment = Alignment.Center) {
            Icon(icon, contentDescription = null, Modifier.size(18.dp), tint = tint)
        }
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(title, style = ui(15.sp, FontWeight.Bold, HQColor.textPrimary))
            Text(subtitle, style = ui(12.5.sp, color = HQColor.textMuted))
        }
    }
}

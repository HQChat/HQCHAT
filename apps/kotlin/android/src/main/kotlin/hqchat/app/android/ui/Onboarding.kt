package hqchat.app.android.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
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
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.dp
import hqchat.app.Deployment
import hqchat.app.UsernameRule
import kotlinx.coroutines.launch

/** The first screen: pick a username, and a profile (an identity on this phone) is made. */
@Composable
fun Onboarding(onCreate: suspend (String) -> Unit) {
    var name by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    val scope = rememberCoroutineScope()
    val links = LocalUriHandler.current
    val reason = UsernameRule.rejectionReason(name).takeIf { name.isNotEmpty() }

    Column(
        Modifier.fillMaxSize().safeDrawingPadding().padding(24.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp, Alignment.CenterVertically),
    ) {
        Text("hqchat", style = MaterialTheme.typography.displaySmall, fontFamily = FontFamily.Monospace)
        Text("Messages only you and your friends can read, protected against tomorrow's quantum computers.")
        UsernameField(name, { name = it; error = null }, reason)
        ErrorText(error)
        Button(
            onClick = {
                busy = true
                error = null
                scope.launch {
                    error = runCatching { onCreate(UsernameRule.normalized(name)) }.exceptionOrNull()?.let { it.message ?: "The profile couldn't be made." }
                    busy = false
                }
            },
            enabled = !busy && UsernameRule.isValid(name),
            modifier = Modifier.fillMaxWidth(),
        ) { Text(if (busy) "making your keys…" else "new profile") }
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.Center) {
            TextButton(onClick = { links.openUri(Deployment.TERMS_URL) }) { Text("terms") }
            TextButton(onClick = { links.openUri(Deployment.PRIVACY_URL) }) { Text("privacy") }
        }
        Text(
            "By making a profile you accept the terms.",
            Modifier.fillMaxWidth(),
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.outline,
        )
    }
}

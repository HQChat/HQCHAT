package hqchat.app.android

import android.Manifest
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.view.WindowManager
import androidx.activity.ComponentActivity
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.compose.setContent
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import hqchat.app.CoreVersion
import hqchat.app.ui.ChatApp
import hqchat.app.ui.HQColor
import hqchat.app.ui.HQTheme
import hqchat.app.ui.Onboarding

/** The one activity. It checks the core before anything else touches it. */
class MainActivity : ComponentActivity() {
    private val core by lazy { CoreVersion.check() }
    private val model: AppModel? get() = if (core == CoreVersion.Compatible) (application as HQChatApp).model else null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // No screenshots, recents thumbnails or screen recording of messages.
        window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        // Always the dark hqchat look, as on iOS: light system-bar icons.
        enableEdgeToEdge(SystemBarStyle.dark(android.graphics.Color.TRANSPARENT), SystemBarStyle.dark(android.graphics.Color.TRANSPARENT))
        val core = core
        setContent {
            HQChatTheme {
                Surface(Modifier.fillMaxSize().testTag("app"), color = HQColor.bgTop) {
                    when (core) {
                        CoreVersion.Compatible -> AppRoot((application as HQChatApp).model)
                        is CoreVersion.Mismatch ->
                            Refusal(stringResource(R.string.core_mismatch, core.expected.toInt(), core.found.toInt()))
                        is CoreVersion.Unloadable -> Refusal(stringResource(R.string.core_unloadable))
                    }
                }
            }
        }
    }

    override fun onStart() {
        super.onStart()
        model?.foreground()
    }

    override fun onStop() {
        model?.background()
        super.onStop()
    }
}

@Composable
fun HQChatTheme(content: @Composable () -> Unit) = HQTheme(content)

@Composable
private fun AppRoot(model: AppModel) {
    val phase by model.phase.collectAsState()
    val updateRequired by model.updateRequired.collectAsState()
    if (updateRequired) return Refusal(stringResource(R.string.update_required))
    when (val p = phase) {
        AppModel.Phase.Onboarding -> {
            val account by model.account.collectAsState()
            Onboarding(offersHide = account.offersHide, onCreate = model::create)
        }
        is AppModel.Phase.Failed ->
            Column(Modifier.fillMaxSize().safeDrawingPadding().padding(24.dp), verticalArrangement = Arrangement.Center) {
                Text(p.message, style = MaterialTheme.typography.bodyLarge)
                TextButton(onClick = model::resetAllData) { Text("erase this device and start again") }
            }
        is AppModel.Phase.Ready -> {
            val account by model.account.collectAsState()
            AskForNotifications()
            // Opening the app opens the keys: one prompt, and the conversations can be read.
            LaunchedEffect(p.session) {
                val state = p.session.store.state.value
                if (!state.unlocked && !state.unlockDeclined) p.session.store.unlock()
            }
            Box(Modifier.safeDrawingPadding()) { ChatApp(p.session.store, account, model, media = p.session.media) }
        }
    }
}

@Composable
private fun AskForNotifications() {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return
    val context = LocalContext.current
    val ask = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) {}
    LaunchedEffect(Unit) {
        if (context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            ask.launch(Manifest.permission.POST_NOTIFICATIONS)
        }
    }
}

@Composable
private fun Refusal(text: String) {
    Box(Modifier.fillMaxSize().safeDrawingPadding().padding(24.dp).testTag("core-refused"), contentAlignment = Alignment.Center) {
        Text(text, style = MaterialTheme.typography.bodyLarge)
    }
}

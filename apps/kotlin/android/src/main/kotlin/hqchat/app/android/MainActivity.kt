package hqchat.app.android

import android.os.Bundle
import android.view.WindowManager
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import hqchat.app.CoreVersion

/** The one activity. It checks the core before anything else touches it. */
class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // No screenshots, recents thumbnails or screen recording of messages.
        window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        enableEdgeToEdge()
        val core = CoreVersion.check()
        setContent {
            HQChatTheme {
                Surface(Modifier.fillMaxSize().testTag("app")) {
                    when (core) {
                        CoreVersion.Compatible -> Home()
                        is CoreVersion.Mismatch ->
                            Refusal(stringResource(R.string.core_mismatch, core.expected.toInt(), core.found.toInt()))
                        is CoreVersion.Unloadable -> Refusal(stringResource(R.string.core_unloadable))
                    }
                }
            }
        }
    }
}

@Composable
fun HQChatTheme(content: @Composable () -> Unit) {
    MaterialTheme(colorScheme = if (isSystemInDarkTheme()) darkColorScheme() else lightColorScheme(), content = content)
}

@Composable
private fun Home() {
    Box(Modifier.fillMaxSize().safeDrawingPadding(), contentAlignment = Alignment.Center) {
        Text(stringResource(R.string.app_name), style = MaterialTheme.typography.headlineMedium)
    }
}

@Composable
private fun Refusal(text: String) {
    Box(Modifier.fillMaxSize().safeDrawingPadding().padding(24.dp).testTag("core-refused"), contentAlignment = Alignment.Center) {
        Text(text, style = MaterialTheme.typography.bodyLarge)
    }
}

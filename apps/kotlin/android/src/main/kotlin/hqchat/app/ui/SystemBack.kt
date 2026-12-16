// The shared screens (apps/kotlin/ui) ask each app for its back gesture.
package hqchat.app.ui

import androidx.activity.compose.BackHandler
import androidx.compose.runtime.Composable

/** Android's back gesture and button, while `enabled`. */
@Composable
fun SystemBack(enabled: Boolean, onBack: () -> Unit) = BackHandler(enabled, onBack)

// The on-screen keyboard in a screen test. It rises on its own time after a
// field is focused, and the test framework does not wait for it: a test that
// says where things are with the keyboard up waits for it here first.

package hqchat.app.android

import androidx.compose.ui.test.SemanticsNodeInteraction
import androidx.compose.ui.test.junit4.ComposeTestRule
import androidx.compose.ui.test.performClick

/**
 * Focuses [field] and waits until the keyboard has taken its room: [mover],
 * something the screen keeps above the keyboard, has moved up and stopped.
 * Called before anything else raises the keyboard.
 */
fun ComposeTestRule.raiseKeyboard(
    field: SemanticsNodeInteraction,
    mover: SemanticsNodeInteraction = field,
) {
    fun bottom() = mover.fetchSemanticsNode().boundsInRoot.bottom
    val start = bottom()
    field.performClick()
    var last = start
    waitUntil(10_000) {
        val now = bottom()
        (now < start && now == last).also { last = now }
    }
}

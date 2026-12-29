// The app on a device: its core loads from the APK and is the one it was
// built for, and the first screen shows.

package hqchat.app.android

import android.view.WindowManager
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.test.ext.junit.runners.AndroidJUnit4
import hqchat.app.CoreVersion
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import kotlin.test.assertEquals

@RunWith(AndroidJUnit4::class)
class LaunchTest {
    @get:Rule
    val compose = createAndroidComposeRule<MainActivity>()

    @Test
    fun theShippedCoreIsTheOneThisBuildExpects() {
        assertEquals(CoreVersion.Compatible, CoreVersion.check())
    }

    @Test
    fun theAppOpens() {
        compose.onNodeWithTag("app").assertIsDisplayed()
    }

    @Test
    fun theKeyboardIsLeftToTheScreens() {
        // The screens make room for the keyboard themselves; a window that
        // also moves up for it would shift them twice.
        val adjust = compose.activity.window.attributes.softInputMode and WindowManager.LayoutParams.SOFT_INPUT_MASK_ADJUST
        assertEquals(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE, adjust)
    }
}

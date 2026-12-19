// The app on a device: its core loads from the APK and is the one it was
// built for, and the first screen shows.

package hqchat.app.android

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
}

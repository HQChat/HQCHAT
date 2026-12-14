// What the app asks of Android for its data: nothing in backups or device
// transfers (the blobs are bound to this device's key), and no screenshots,
// recents thumbnails or screen recording of its windows.

package hqchat.app.android

import android.content.pm.ApplicationInfo
import android.view.WindowManager
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.ext.junit.rules.ActivityScenarioRule
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import kotlin.test.assertEquals
import kotlin.test.assertTrue

@RunWith(AndroidJUnit4::class)
class AppSecurityTest {
    @get:Rule
    val activity = ActivityScenarioRule(MainActivity::class.java)

    @Test
    fun theAppIsLeftOutOfBackups() {
        val info = InstrumentationRegistry.getInstrumentation().targetContext.applicationInfo
        assertEquals(0, info.flags and ApplicationInfo.FLAG_ALLOW_BACKUP, "allowBackup is off")
    }

    @Test
    fun itsWindowIsSecure() {
        activity.scenario.onActivity { a ->
            assertTrue(a.window.attributes.flags and WindowManager.LayoutParams.FLAG_SECURE != 0, "FLAG_SECURE is set")
        }
    }
}

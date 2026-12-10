// The device's screen lock, driven through adb's shell as a user would: a
// key cannot be bound to a user without a screen lock, and unlocking through
// the lock screen is that user's authentication.

package hqchat.app.android

import android.app.KeyguardManager
import android.view.KeyEvent
import androidx.test.platform.app.InstrumentationRegistry

object ScreenLock {
    const val PIN = "1357"
    private val instrumentation get() = InstrumentationRegistry.getInstrumentation()
    private val context get() = instrumentation.targetContext

    fun shell(command: String): String =
        instrumentation.uiAutomation.executeShellCommand(command).use { fd ->
            java.io.FileInputStream(fd.fileDescriptor).readBytes().decodeToString()
        }

    /** Turns the screen off and waits until Android counts the device as locked. */
    fun lock() {
        val keyguard = context.getSystemService(KeyguardManager::class.java)
        shell("input keyevent ${KeyEvent.KEYCODE_SLEEP}")
        repeat(100) {
            if (keyguard.isDeviceLocked) return
            Thread.sleep(100)
        }
        check(keyguard.isDeviceLocked) { "the device did not lock" }
    }

    /** Locks the screen, then unlocks it with the PIN: the user's authentication. */
    fun unlockWithPin() {
        if (shell("locksettings get-disabled").trim() == "true" || !context.getSystemService(KeyguardManager::class.java).isDeviceSecure) {
            shell("input keyevent ${KeyEvent.KEYCODE_WAKEUP}")
            shell("wm dismiss-keyguard")
            return
        }
        val keyguard = context.getSystemService(KeyguardManager::class.java)
        lock()
        // The lock screen takes its time to come up and to take input: try a few times.
        repeat(4) {
            shell("input keyevent ${KeyEvent.KEYCODE_WAKEUP}")
            Thread.sleep(500)
            shell("wm dismiss-keyguard")
            Thread.sleep(1200)
            shell("input text $PIN")
            shell("input keyevent ${KeyEvent.KEYCODE_ENTER}")
            repeat(30) {
                if (!keyguard.isDeviceLocked) return
                Thread.sleep(100)
            }
        }
        check(!keyguard.isDeviceLocked) { "the lock screen did not open" }
    }

    /** A PIN, locking as soon as the screen goes off; left unlocked. */
    fun set() {
        shell("locksettings set-pin $PIN")
        shell("settings put secure lock_screen_lock_after_timeout 0")
        unlockWithPin()
    }

    /** Back as the device was: awake, unlocked, no screen lock. */
    fun clear() {
        unlockWithPin()
        shell("locksettings clear --old $PIN")
    }
}

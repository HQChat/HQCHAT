// The look the iOS app has (Helpers/Design, Views/Shell): the logo and
// wordmark on the welcome screen, a shell prompt heading every tab with the
// link's status chip, squircle avatars with initials, and a green chevron to
// go back from a pushed screen. One design, so testing both apps compares like
// with like.

package hqchat.app.android

import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertTextEquals
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.test.ext.junit.runners.AndroidJUnit4
import hqchat.app.ui.Account
import hqchat.app.ui.AccountActions
import hqchat.app.ui.ChatApp
import hqchat.app.ui.Onboarding
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class IosLookTest {
    @get:Rule val rule = createComposeRule()

    private val actions =
        object : AccountActions {
            override fun setKeepConnected(on: Boolean) = Unit

            override suspend fun deleteAccount() = Unit

            override fun resetAllData() = Unit

            override fun lock() = Unit
        }

    private fun launch() =
        rule.setContent {
            HQChatTheme { ChatApp(DemoChat(), Account("me", "StrongBox, with your fingerprint", false, false), actions) }
        }

    @Test
    fun theWelcomeScreenShowsTheLogoAndTheWordmark() {
        rule.setContent { HQChatTheme { Onboarding(onCreate = { _, _ -> }) } }
        rule.onNodeWithTag("logo").assertIsDisplayed()
        rule.onNodeWithTag("wordmark").assertIsDisplayed().assertTextEquals("frncaa")
        rule.onNodeWithText("private, post-quantum messaging").assertIsDisplayed()
    }

    @Test
    fun everyTabWearsTheShellPrompt() {
        launch()
        rule.onNodeWithTag("prompt:chats").assertIsDisplayed()
        rule.onNodeWithTag("tab:contacts").performClick()
        rule.onNodeWithTag("prompt:contacts").assertIsDisplayed()
        rule.onNodeWithTag("tab:settings").performClick()
        rule.onNodeWithTag("prompt:settings").assertIsDisplayed()
    }

    @Test
    fun thePromptCarriesTheLinksStatus() {
        launch()
        rule.onNodeWithTag("status-chip").assertIsDisplayed()
        rule.onNodeWithContentDescription("Connected · end-to-end encrypted").assertIsDisplayed()
    }

    @Test
    fun theInitialsOfAnAvatarAreNotReadBesideTheName() {
        launch()
        rule.onNodeWithText("sarah_k").assertIsDisplayed()
        rule.onNodeWithText("SK").assertDoesNotExist()
    }

    @Test
    fun aConversationGoesBackWithTheChevron() {
        launch()
        rule.onNodeWithText("sarah_k").performClick()
        rule.onNodeWithText("[<]").assertDoesNotExist()
        rule.onNodeWithContentDescription("back").performClick()
        rule.onNodeWithTag("prompt:chats").assertIsDisplayed()
    }

    @Test
    fun theWelcomeScreenListsWhatTheAppPromises() {
        rule.setContent { HQChatTheme { Onboarding(onCreate = { _, _ -> }) } }
        for (line in listOf("end-to-end encrypted", "keys stay on your device")) {
            rule.onAllNodesWithText(line)[0].assertIsDisplayed()
        }
    }
}

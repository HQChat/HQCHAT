// The app's screens, end to end over an in-memory profile (the Apple
// HQChatUITests, which run in DEMO_MODE): tabs, conversations, contacts and
// requests, verification, report and block, settings and their confirmations,
// and onboarding's username rule.

package hqchat.app.android

import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.longClick
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTouchInput
import androidx.test.ext.junit.runners.AndroidJUnit4
import hqchat.app.Contact
import hqchat.app.ui.Account
import hqchat.app.ui.AccountActions
import hqchat.app.ui.ChatApp
import hqchat.app.ui.Onboarding
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import kotlin.test.assertEquals
import kotlin.test.assertTrue

@RunWith(AndroidJUnit4::class)
class ChatScreensTest {
    @get:Rule val rule = createComposeRule()

    private class Actions : AccountActions {
        var keepConnected: Boolean? = null
        var deleted = 0
        var erased = 0
        var locked = 0

        override fun setKeepConnected(on: Boolean) {
            keepConnected = on
        }

        override suspend fun deleteAccount() {
            deleted++
        }

        override fun resetAllData() {
            erased++
        }

        override fun lock() {
            locked++
        }
    }

    private val actions = Actions()
    private val account = Account(username = "me", protection = "StrongBox, with your fingerprint", softwareOnly = false, keepConnected = false)

    private fun launch(
        chat: DemoChat = DemoChat(),
        account: Account = this.account,
    ): DemoChat {
        rule.setContent { HQChatTheme { ChatApp(chat, account, actions) } }
        return chat
    }

    private fun tab(name: String) = rule.onNodeWithTag("tab:$name").performClick()

    // Chats

    @Test
    fun launchesIntoTheChatList() {
        launch()
        rule.onNodeWithText("sarah_k").assertIsDisplayed()
        rule.onNodeWithText("Standing by 👍").assertIsDisplayed()
    }

    @Test
    fun openingAConversationShowsItsMessagesAndMarksItRead() {
        val chat = launch()
        rule.onNodeWithText("sarah_k").performClick()
        rule.onNodeWithText("Are you on site?").assertIsDisplayed()
        rule.onNodeWithText("Standing by 👍").assertIsDisplayed()
        rule.waitUntil { chat.state.value.contacts.first { it.id == DemoChat.SARAH }.unread == 0u }
    }

    @Test
    fun theComposerSendsAndTheMessageAppears() {
        val chat = launch()
        rule.onNodeWithText("sarah_k").performClick()
        rule.onNodeWithTag("composer").performTextInput("on it")
        rule.onNodeWithContentDescription("send").performClick()
        rule.onNodeWithText("on it").assertIsDisplayed()
        assertEquals(listOf(DemoChat.SARAH to "on it"), chat.sent)
    }

    @Test
    fun anEmptyMessageCannotBeSent() {
        launch()
        rule.onNodeWithText("sarah_k").performClick()
        rule.onNodeWithContentDescription("send").assertIsNotEnabled()
    }

    @Test
    fun whileLockedAConversationAsksToUnlockAndShowsNothing() {
        launch(DemoChat(unlocked = false))
        rule.onNodeWithText("sarah_k").performClick()
        rule.onNodeWithText("Are you on site?").assertDoesNotExist()
        rule.onNodeWithText("unlock").performClick()
        rule.onNodeWithText("Are you on site?").assertIsDisplayed()
    }

    // Tabs

    @Test
    fun theTabBarExposesAllThreeDestinations() {
        launch()
        for (name in listOf("chats", "contacts", "settings")) rule.onNodeWithTag("tab:$name").assertIsDisplayed()
    }

    // Contacts

    @Test
    fun contactsSeparateRequestsFromFriendsAndAcceptInline() {
        val chat = launch()
        tab("contacts")
        rule.onNodeWithText("REQUESTS").assertIsDisplayed()
        rule.onNodeWithText("jordan").assertIsDisplayed()
        rule.onNodeWithText("riley").assertIsDisplayed()
        rule.onNodeWithTag("accept:jordan").performClick()
        rule.waitUntil { chat.state.value.contacts.first { it.username == "jordan" }.kind == Contact.Kind.FRIEND }
    }

    @Test
    fun addingAContactSendsARequestOrSaysWhyNot() {
        val chat = launch()
        tab("contacts")
        rule.onNodeWithText("add contact").performClick()
        rule.onNodeWithText("contacts/add").assertIsDisplayed()
        rule.onNodeWithTag("username").performTextInput("nobody")
        rule.onNodeWithText("send request").performClick()
        rule.onNodeWithText("No account with that username.").assertIsDisplayed()
        rule.onNodeWithTag("username").performTextInput("2")
        rule.onNodeWithText("send request").performClick()
        rule.waitUntil { chat.state.value.contacts.any { it.username == "nobody2" && it.kind == Contact.Kind.INVITE_SENT } }
    }

    @Test
    fun anInvalidUsernameIsRefusedBeforeAnythingIsSent() {
        launch()
        tab("contacts")
        rule.onNodeWithText("add contact").performClick()
        rule.onNodeWithTag("username").performTextInput("ab")
        rule.onNodeWithText("at least 3 characters").assertIsDisplayed()
        rule.onNodeWithText("send request").assertIsNotEnabled()
    }

    // Verification, report, block

    @Test
    fun verifyingShowsTheSafetyNumberAndMarksTheFriend() {
        val chat = launch()
        rule.onNodeWithText("sarah_k").performClick()
        rule.onNodeWithContentDescription("verify").performClick()
        rule.onNodeWithText("37462 01948 55120 93841 20476 66013").assertIsDisplayed()
        rule.onNodeWithText("mark as verified").performClick()
        rule.waitUntil { chat.state.value.contacts.first { it.id == DemoChat.SARAH }.verified }
    }

    @Test
    fun reportingCanAlsoBlock() {
        val chat = launch()
        rule.onNodeWithText("sarah_k").performClick()
        rule.onNodeWithContentDescription("more").performClick()
        rule.onNodeWithText("report").performClick()
        rule.onNodeWithText("spam").performClick()
        rule.onNodeWithTag("also-block").performClick()
        rule.onNodeWithText("send report").performClick()
        rule.waitUntil { chat.reports.isNotEmpty() }
        assertEquals(DemoChat.Report(DemoChat.SARAH, "spam", null, true), chat.reports.single())
        assertTrue(chat.state.value.contacts.first { it.id == DemoChat.SARAH }.blocked)
        rule.onNodeWithTag("blocked-bar").assertIsDisplayed()
        rule.onNodeWithText("unblock").assertIsDisplayed()
    }

    @Test
    fun aMessageTheyFiledIsReportedByLongPressSayingItsTextIsUploaded() {
        val chat = launch()
        rule.onNodeWithText("sarah_k").performClick()
        rule.onNodeWithText("Standing by 👍").performTouchInput { longClick() }
        rule.onNodeWithTag("report-uploads-text").assertIsDisplayed()
        rule.onNodeWithText("harassment").performClick()
        rule.onNodeWithText("send report").performClick()
        rule.waitUntil { chat.reports.isNotEmpty() }
        val report = chat.reports.single()
        assertEquals("harassment", report.category)
        val reported = chat.state.value.conversations.getValue(DemoChat.SARAH).last()
        assertEquals(reported.msgId, report.msgId)
    }

    @Test
    fun aMessageISentCannotBeReported() {
        launch()
        rule.onNodeWithText("sarah_k").performClick()
        rule.onNodeWithText("On my way").performTouchInput { longClick() }
        rule.onNodeWithText("send report").assertDoesNotExist()
    }

    @Test
    fun blockingAsksFirst() {
        val chat = launch()
        rule.onNodeWithText("sarah_k").performClick()
        rule.onNodeWithContentDescription("more").performClick()
        rule.onNodeWithText("block").performClick()
        rule.onNodeWithText("Block sarah_k?").assertIsDisplayed()
        rule.onNodeWithText("cancel").performClick()
        assertTrue(!chat.state.value.contacts.first { it.id == DemoChat.SARAH }.blocked)
    }

    // Settings

    @Test
    fun settingsShowAccountAndSecurity() {
        launch()
        tab("settings")
        rule.onNodeWithText("@me").assertIsDisplayed()
        rule.onNodeWithText("StrongBox, with your fingerprint").assertIsDisplayed()
    }

    @Test
    fun aKeyKeptInSoftwareIsWarnedAbout() {
        launch(account = account.copy(protection = "software", softwareOnly = true))
        tab("settings")
        rule.onNodeWithTag("software-warning").assertIsDisplayed()
    }

    @Test
    fun keepConnectedIsTheUsersSwitch() {
        launch()
        tab("settings")
        rule.onNodeWithTag("keep-connected").performClick()
        assertEquals(true, actions.keepConnected)
    }

    @Test
    fun deletingTheAccountAsksForConfirmation() {
        launch()
        tab("settings")
        rule.onNodeWithText("delete account").performClick()
        rule.onNodeWithText("Delete your account?").assertIsDisplayed()
        rule.onNodeWithText("cancel").performClick()
        assertEquals(0, actions.deleted)
        rule.onNodeWithText("delete account").performClick()
        rule.onNodeWithTag("confirm").performClick()
        rule.waitUntil { actions.deleted == 1 }
    }

    @Test
    fun erasingAllDataAsksForConfirmation() {
        launch()
        tab("settings")
        rule.onNodeWithText("erase this device").performClick()
        rule.onNodeWithText("Erase everything on this device?").assertIsDisplayed()
        rule.onNodeWithTag("confirm").performClick()
        assertEquals(1, actions.erased)
    }

    // Onboarding

    @Test
    fun onboardingChecksTheUsernameThenCreates() {
        var created: String? = null
        rule.setContent { HQChatTheme { Onboarding(onCreate = { created = it }) } }
        rule.onNodeWithText("new profile").assertIsNotEnabled()
        rule.onNodeWithTag("username").performTextInput("admin")
        rule.onNodeWithText("that username is reserved").assertIsDisplayed()
        rule.onNodeWithTag("username").performTextInput("_7")
        rule.onNodeWithText("new profile").performClick()
        rule.waitUntil { created == "admin_7" }
    }
}

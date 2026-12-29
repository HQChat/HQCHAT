// The redesign's rules, the ones the Apple UI tests hold the iOS app to: every
// control is big enough to tap, the conversation's header opens the contact's
// screen, and what you can do to a contact is on that screen, in plain rows,
// not behind a glyph or a menu.

package hqchat.app.android

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.requiredHeight
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.SemanticsNode
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.assertHasClickAction
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import hqchat.app.ui.Account
import hqchat.app.ui.AccountActions
import hqchat.app.ui.ChatApp
import hqchat.app.ui.Onboarding
import hqchat.core.MediaKind
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import kotlin.test.assertEquals
import kotlin.test.assertTrue

@RunWith(AndroidJUnit4::class)
class ControlsTest {
    @get:Rule val rule = createComposeRule()

    private val actions =
        object : AccountActions {
            override fun setKeepConnected(on: Boolean) = Unit

            override suspend fun deleteAccount() = Unit

            override fun resetAllData() = Unit

            override fun lock() = Unit
        }

    private fun launch(
        chat: DemoChat = DemoChat(),
        media: FakeMedia? = FakeMedia(),
    ): DemoChat {
        rule.setContent {
            HQChatTheme { ChatApp(chat, Account("me", "StrongBox, with your fingerprint", softwareOnly = true, keepConnected = false), actions, media) }
        }
        return chat
    }

    private fun tab(name: String) = rule.onNodeWithTag("tab:$name").performClick()

    private fun back() = rule.onNodeWithContentDescription("back").performClick()

    private fun name(node: SemanticsNode): String {
        val c = node.config
        val said = c.getOrNull(SemanticsProperties.ContentDescription).orEmpty() + c.getOrNull(SemanticsProperties.Text).orEmpty().map { it.text }
        return said.firstOrNull() ?: c.getOrNull(SemanticsProperties.TestTag) ?: "unnamed"
    }

    /** Android's own minimum: nothing you can press is drawn smaller than 48 dp either way. */
    private fun assertControlsAreBigEnough(screen: String) {
        rule.waitForIdle()
        val min = with(rule.density) { 48.dp.toPx() } - 1f
        val small =
            rule.onAllNodes(hasClickAction()).fetchSemanticsNodes().filter { it.size.width < min || it.size.height < min }
        val density = rule.density.density
        assertTrue(
            small.isEmpty(),
            "$screen has controls under 48 dp: " + small.joinToString { "\"${name(it)}\" ${(it.size.width / density).toInt()}×${(it.size.height / density).toInt()}" },
        )
    }

    @Test
    fun everyControlIsBigEnoughToTap() {
        launch(DemoChat(failed = true))
        assertControlsAreBigEnough("chats")
        rule.onNodeWithText("sarah_k").performClick()
        assertControlsAreBigEnough("conversation")
        rule.onNodeWithContentDescription("contact settings").performClick()
        assertControlsAreBigEnough("contact")
        rule.onNodeWithText("report").performScrollTo().performClick()
        assertControlsAreBigEnough("report")
        rule.onNodeWithText("cancel").performClick()
        rule.onNodeWithText("verify safety number").performScrollTo().performClick()
        assertControlsAreBigEnough("verify")
        back()
        back()
        back()
        rule.onNodeWithText("milo").performClick()
        assertControlsAreBigEnough("conversation with files")
        back()
        tab("contacts")
        assertControlsAreBigEnough("contacts")
        rule.onNodeWithText("add contact").performClick()
        assertControlsAreBigEnough("add contact")
        back()
        tab("settings")
        assertControlsAreBigEnough("settings")
    }

    @Test
    fun everyControlOfTheWelcomeScreenIsBigEnoughToTap() {
        rule.setContent { HQChatTheme { Onboarding(onCreate = { _, _ -> }) } }
        assertControlsAreBigEnough("welcome")
    }

    /** A phone with its keyboard up leaves about this much room, and the first field takes the keyboard at launch. */
    @Test
    fun theWelcomeScreenKeepsItsButtonInSightOverTheKeyboard() {
        rule.setContent { HQChatTheme { Box(Modifier.requiredHeight(360.dp)) { Onboarding(onCreate = { _, _ -> }) } } }
        rule.onNodeWithText("new profile").assertIsDisplayed()
    }

    @Test
    fun theConversationHeaderOpensTheContactsScreen() {
        launch()
        rule.onNodeWithText("sarah_k").performClick()
        rule.onNodeWithTag("contact-detail").assertHasClickAction().performClick()
        rule.onNodeWithTag("prompt:contacts/sarah_k").assertIsDisplayed()
        back()
        rule.onNodeWithContentDescription("contact settings").performClick()
        rule.onNodeWithTag("prompt:contacts/sarah_k").assertIsDisplayed()
    }

    @Test
    fun nothingAboutAContactHidesBehindAGlyphOrAMenu() {
        launch()
        rule.onNodeWithText("sarah_k").performClick()
        rule.onNodeWithContentDescription("more").assertDoesNotExist()
        rule.onNodeWithContentDescription("verify").assertDoesNotExist()
        rule.onNodeWithContentDescription("contact settings").performClick()
        for (row in listOf("verify safety number", "reset secure session", "report", "block", "remove contact")) {
            rule.onNodeWithText(row).performScrollTo().assertIsDisplayed().assertHasClickAction()
        }
    }

    @Test
    fun aContactOpensItsScreenAndMessageOpensTheConversation() {
        launch()
        tab("contacts")
        rule.onNodeWithText("sarah_k").performClick()
        rule.onNodeWithTag("prompt:contacts/sarah_k").assertIsDisplayed()
        rule.onNodeWithText("message").performClick()
        rule.onNodeWithText("Are you on site?").assertIsDisplayed()
        // One conversation, one contact screen: going back does not pile them up.
        back()
        back()
        rule.onNodeWithTag("prompt:contacts").assertIsDisplayed()
    }

    @Test
    fun photosAndVideosAreSwitchesWholeRowsWide() {
        val chat = launch()
        tab("contacts")
        rule.onNodeWithText("sarah_k").performClick()
        rule.onNodeWithTag("allow-photos").performScrollTo().performClick()
        rule.waitUntil { chat.allowed.isNotEmpty() }
        assertEquals(Triple(DemoChat.SARAH, MediaKind.IMAGE, true), chat.allowed.single())
        val width = rule.onNodeWithTag("allow-photos").fetchSemanticsNode().size.width
        val screen = rule.onNodeWithTag("prompt:contacts/sarah_k").fetchSemanticsNode().size.width
        assertTrue(width > screen * 0.8f, "the whole row is the switch, not a 52 dp track")
    }

    @Test
    fun removingAContactAsksFirstAndLeavesTheirScreen() {
        val chat = launch()
        tab("contacts")
        rule.onNodeWithText("sarah_k").performClick()
        rule.onNodeWithText("remove contact").performScrollTo().performClick()
        rule.onNodeWithText("Remove sarah_k?").assertIsDisplayed()
        rule.onNodeWithText("cancel").performClick()
        assertTrue(chat.state.value.contacts.any { it.id == DemoChat.SARAH })
        rule.onNodeWithText("remove contact").performScrollTo().performClick()
        rule.onNodeWithTag("confirm").performClick()
        rule.waitUntil { chat.state.value.contacts.none { it.id == DemoChat.SARAH } }
        // Back on Contacts, where the removal started: not on another tab.
        rule.onNodeWithTag("prompt:contacts").assertIsDisplayed()
        rule.onNodeWithText("sarah_k").assertDoesNotExist()
    }

    @Test
    fun aMessageThatWasNotSentHasARetryButton() {
        launch(DemoChat(failed = true))
        rule.onNodeWithText("sarah_k").performClick()
        rule.onNodeWithText("retry").assertIsDisplayed().assertHasClickAction()
    }
}

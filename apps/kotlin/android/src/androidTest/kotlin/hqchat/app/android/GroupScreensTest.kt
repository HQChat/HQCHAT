// A group's screens, end to end over an in-memory profile (the Apple group
// views): the chat list, the conversation, the invitation in contacts, the
// group's own screen, a member's, the form for a new one.

package hqchat.app.android

import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTextClearance
import androidx.compose.ui.test.performTextInput
import androidx.test.ext.junit.runners.AndroidJUnit4
import hqchat.app.ui.Account
import hqchat.app.ui.AccountActions
import hqchat.app.ui.ChatApp
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.runBlocking
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import kotlin.test.assertEquals
import kotlin.test.assertTrue

@RunWith(AndroidJUnit4::class)
class GroupScreensTest {
    @get:Rule val rule = createComposeRule()

    private val actions =
        object : AccountActions {
            override fun setKeepConnected(on: Boolean) = Unit

            override suspend fun deleteAccount() = Unit

            override fun resetAllData() = Unit

            override fun lock() = Unit
        }

    private fun launch(chat: DemoChat = DemoChat(groups = true)): DemoChat {
        rule.setContent { HQChatTheme { ChatApp(chat, Account("me", "StrongBox, with your fingerprint", false, false), actions) } }
        return chat
    }

    private fun openGroup() = rule.onNodeWithTag("group:Weekend hike").performClick()

    private fun openGroupPage() {
        openGroup()
        rule.onNodeWithTag("group-detail").performClick()
    }

    private fun back() = rule.onNodeWithContentDescription("back").performClick()

    @Test
    fun aGroupSitsInTheChatListWithWhoWroteLast() {
        launch()
        rule.onNodeWithText("Weekend hike").assertIsDisplayed()
        rule.onNodeWithText("sarah_k: leaving now").assertIsDisplayed()
        rule.onNodeWithText("sarah_k").assertIsDisplayed()
        rule.onNodeWithTag("new-group").assertIsDisplayed()
    }

    @Test
    fun theChatListIsAsItWasForSomeoneInNoGroup() {
        launch(DemoChat())
        rule.onNodeWithText("sarah_k").assertIsDisplayed()
        rule.onNodeWithText("Weekend hike").assertDoesNotExist()
        rule.onNodeWithTag("tab:contacts").performClick()
        rule.onNodeWithText("jordan's group").assertDoesNotExist()
    }

    @Test
    fun aGroupsConversationNamesWhoWroteAndSaysHowManyItReached() {
        val chat = launch()
        openGroup()
        rule.onNodeWithText("3 members · e2e").assertIsDisplayed()
        // Named once for two messages in a row; a contact is not flagged, anyone else is.
        assertEquals(1, rule.onAllNodesWithText("@pavel_k").fetchSemanticsNodes().size)
        rule.onNodeWithText("· not a contact").assertIsDisplayed()
        assertEquals(2, rule.onAllNodesWithText("@sarah_k").fetchSemanticsNodes().size)
        rule.onNodeWithText("delivered to 1 of 2").assertIsDisplayed()
        rule.onNodeWithText("2 messages from @sarah_k never arrived").assertIsDisplayed()

        rule.onNodeWithTag("composer").performTextInput("on my way")
        rule.onNodeWithContentDescription("send").performClick()
        rule.waitUntil { chat.sent == listOf(DemoChat.HIKE to "on my way") }
        rule.onNode(hasText("on my way") and !hasSetTextAction()).assertIsDisplayed()
    }

    @Test
    fun theKeyboardTakesItsRoomFromTheListAndTheLastMessageStaysAboveTheComposer() {
        val chat = launch()
        // More than a screen of messages, so the end is not also the beginning.
        runBlocking { repeat(30) { chat.sendToGroup("line $it", DemoChat.HIKE) } }
        openGroup()
        rule.onNodeWithText("line 29").assertIsDisplayed()
        rule.raiseKeyboard(rule.onNodeWithTag("composer"))
        rule.onNodeWithText("line 29").assertIsDisplayed()
        // The window is not moved up for the keyboard as well: the bar is where it was.
        rule.onNodeWithText("3 members · e2e").assertIsDisplayed()
    }

    @Test
    fun anInvitationToAGroupIsAnsweredAmongTheContactsQuestions() {
        val chat = launch()
        rule.onNodeWithTag("tab:contacts").performClick()
        rule.onNodeWithText("jordan's group").assertIsDisplayed()
        rule.onNodeWithText("INVITED TO A GROUP · 1").assertIsDisplayed()
        rule.onNodeWithText("5 members").assertIsDisplayed()
        rule.onNodeWithTag("join-group:jordan").performClick()
        rule.waitUntil { chat.groupActions == listOf("accept:${DemoChat.BOOKS}") }
        rule.onNodeWithText("jordan's group").assertDoesNotExist()
    }

    @Test
    fun joiningAGroupSaysItIsWorkingUntilTheAnswerIsIn() {
        val chat = launch()
        rule.onNodeWithTag("tab:contacts").performClick()
        val answer = CompletableDeferred<Unit>()
        chat.held = answer
        rule.onNodeWithTag("join-group:jordan").performClick()
        rule.onNodeWithTag("working").assertIsDisplayed()
        rule.onNodeWithTag("join-group:jordan").assertDoesNotExist()
        answer.complete(Unit)
        rule.waitUntil { chat.state.value.groupInvites.isEmpty() }
        rule.onNodeWithTag("working").assertDoesNotExist()
    }

    @Test
    fun anInvitationToAGroupCanBeDeclined() {
        val chat = launch()
        rule.onNodeWithTag("tab:contacts").performClick()
        rule.onNodeWithTag("decline-group:jordan").performClick()
        rule.waitUntil { chat.groupActions == listOf("decline:${DemoChat.BOOKS}") }
    }

    @Test
    fun theAdminRenamesTheGroupAndWithdrawsAnInvitation() {
        val chat = launch()
        openGroupPage()
        rule.onNodeWithTag("prompt:groups/weekend-hike").assertIsDisplayed()
        rule.onNodeWithText("3 members · e2e · you are the admin").assertIsDisplayed()
        rule.onNodeWithText("MEMBERS · 3 OF 32").assertIsDisplayed()
        rule.onNodeWithText("you · admin").assertIsDisplayed()

        rule.onNodeWithTag("group-rename").performClick()
        rule.onNodeWithTag("group-name").performTextClearance()
        rule.onNodeWithTag("group-name").performTextInput("Summer hike")
        rule.onNodeWithTag("confirm").performClick()
        rule.waitUntil { chat.groupActions == listOf("rename:Summer hike") }
        rule.onNodeWithTag("prompt:groups/summer-hike").assertIsDisplayed()

        rule.onNodeWithTag("withdraw:milo").performScrollTo().performClick()
        rule.waitUntil { chat.groupActions.last() == "withdraw:${DemoChat.MILO}" }
        rule.onNodeWithTag("withdraw:milo").assertDoesNotExist()
    }

    @Test
    fun theAdminInvitesAContactWhoIsNotInTheGroupYet() {
        val chat = launch()
        openGroupPage()
        rule.onNodeWithTag("group-invite").performClick()
        rule.onNodeWithTag("prompt:groups/weekend-hike/invite").assertIsDisplayed()
        // Sarah is in it already; Milo was asked and can be un-asked.
        rule.onNodeWithTag("invite:sarah_k").assertDoesNotExist()
        rule.onNodeWithTag("withdraw:milo").performClick()
        rule.waitUntil { chat.groupActions == listOf("withdraw:${DemoChat.MILO}") }
        rule.onNodeWithTag("invite:milo").performClick()
        rule.waitUntil { chat.groupActions.last() == "invite:${DemoChat.MILO}" }
        rule.onNodeWithText("invite sent").assertIsDisplayed()
    }

    @Test
    fun aMemberWhoIsNotAContactIsVerifiedFromInsideTheGroup() {
        launch()
        openGroupPage()
        rule.onNodeWithText("not a contact").assertIsDisplayed()
        rule.onNodeWithTag("member:pavel_k").performClick()
        rule.onNodeWithTag("prompt:groups/weekend-hike/pavel_k").assertIsDisplayed()
        rule.onNodeWithText("key not verified").assertIsDisplayed()
        rule.onNodeWithTag("member-verify").performClick()
        rule.onNodeWithTag("prompt:groups/weekend-hike/pavel_k/verify").assertIsDisplayed()
        rule.onNodeWithText("37462 01948 55120 93841 20476 66013").assertIsDisplayed()
        rule.onNodeWithText("mark as verified").performClick()
        rule.onNodeWithText("mark as not verified").assertIsDisplayed()
        back()
        rule.onNodeWithText("key verified").assertIsDisplayed()
        rule.onNodeWithText("in Weekend hike · not a contact · verified").assertIsDisplayed()
    }

    @Test
    fun aMemberWhoIsNotAContactCanBeAskedToBeOneReportedAndBlocked() {
        val chat = launch()
        openGroupPage()
        rule.onNodeWithTag("member:pavel_k").performClick()
        rule.onNodeWithTag("member-add-contact").performScrollTo().performClick()
        rule.onNodeWithText("request sent").assertIsDisplayed()
        assertTrue(chat.state.value.contacts.any { it.username == "pavel_k" })

        rule.onNodeWithTag("member-block").performScrollTo().performClick()
        rule.onNodeWithText("Block pavel_k?").assertIsDisplayed()
        rule.onNodeWithTag("confirm").performClick()
        rule.onNodeWithTag("member-unblock").performScrollTo().assertIsDisplayed()
        rule.onNodeWithText("in Weekend hike · blocked").assertExists()
    }

    @Test
    fun aMemberWhoIsAContactKeepsTheirContactScreen() {
        launch()
        openGroupPage()
        rule.onNodeWithTag("member:sarah_k").performClick()
        rule.onNodeWithTag("member-block").assertDoesNotExist()
        rule.onNodeWithTag("member-contact").performScrollTo().performClick()
        rule.onNodeWithTag("prompt:contacts/sarah_k").assertIsDisplayed()
    }

    @Test
    fun theAdminHandsTheGroupOverAndRemovesAMember() {
        val chat = launch()
        openGroupPage()
        rule.onNodeWithTag("member:pavel_k").performClick()
        rule.onNodeWithTag("member-remove").performScrollTo().performClick()
        rule.onNodeWithText("Remove pavel_k from Weekend hike?").assertIsDisplayed()
        rule.onNodeWithTag("confirm").performClick()
        rule.waitUntil { chat.groupActions == listOf("remove:${DemoChat.PAVEL}") }
        // Back on the group's screen, without them.
        rule.onNodeWithText("MEMBERS · 2 OF 32").assertIsDisplayed()
        rule.onNodeWithTag("member:pavel_k").assertDoesNotExist()

        rule.onNodeWithTag("member:sarah_k").performClick()
        rule.onNodeWithTag("member-hand-over").performScrollTo().performClick()
        rule.onNodeWithTag("confirm").performClick()
        rule.waitUntil { chat.groupActions.last() == "hand-over:${DemoChat.SARAH}" }
        // No longer the admin: what only the admin sees is gone.
        rule.onNodeWithTag("member-hand-over").assertDoesNotExist()
        rule.onNodeWithTag("member-remove").assertDoesNotExist()
    }

    @Test
    fun someoneWhoIsNotTheAdminSeesNothingOnlyTheAdminCanDo() {
        launch(DemoChat(groups = true, admin = false))
        openGroupPage()
        rule.onNodeWithText("MEMBERS · 3").assertIsDisplayed()
        rule.onNodeWithTag("group-rename").assertDoesNotExist()
        rule.onNodeWithTag("group-invite").assertDoesNotExist()
        rule.onNodeWithText("admin · contact · not verified").assertIsDisplayed()
        rule.onNodeWithTag("member:pavel_k").performClick()
        rule.onNodeWithTag("member-remove").assertDoesNotExist()
        rule.onNodeWithTag("member-hand-over").assertDoesNotExist()
    }

    @Test
    fun aGroupLeftStaysToReadUntilItIsDeleted() {
        val chat = launch()
        openGroupPage()
        rule.onNodeWithTag("group-leave").performScrollTo().performClick()
        rule.onNodeWithText("Leave Weekend hike?").assertIsDisplayed()
        rule.onNodeWithTag("confirm").performClick()
        rule.waitUntil { chat.groupActions == listOf("leave") }
        rule.onNodeWithText("you left this group").assertIsDisplayed()
        rule.onNodeWithTag("group-leave").assertDoesNotExist()

        // Its conversation is still there, with nothing to write in.
        back()
        rule.onNodeWithTag("group-left").assertIsDisplayed()
        rule.onNodeWithTag("composer").assertDoesNotExist()
        rule.onNodeWithText("Who brings the stove?").assertIsDisplayed()

        rule.onNodeWithTag("group-detail").performClick()
        rule.onNodeWithTag("group-forget").performClick()
        rule.onNodeWithTag("confirm").performClick()
        rule.waitUntil { chat.groupActions.last() == "forget" }
        rule.onNodeWithTag("prompt:chats").assertIsDisplayed()
        rule.onNodeWithText("Weekend hike").assertDoesNotExist()
    }

    @Test
    fun aNewGroupAsksInTheContactsPicked() {
        val chat = launch()
        rule.onNodeWithTag("new-group").performClick()
        rule.onNodeWithTag("prompt:groups/new").assertIsDisplayed()
        rule.onNodeWithTag("create-group").assertIsNotEnabled()
        rule.onNodeWithTag("group-name").performTextInput("Road trip")
        rule.onNodeWithTag("pick:sarah_k").performClick()
        rule.onNodeWithText("create group · invite 1").performClick()
        rule.waitUntil { chat.groupActions == listOf("create:Road trip:sarah_k") }
        // The form gives way to the group it made; back leads to the list, not to the form.
        rule.onNodeWithTag("prompt:Road trip").assertIsDisplayed()
        back()
        rule.onNodeWithTag("prompt:chats").assertIsDisplayed()
        rule.onNodeWithText("Road trip").assertIsDisplayed()
    }

    @Test
    fun aNewGroupWhoseInvitationsDidNotGoOpensAndSaysSoOnce() {
        val chat = launch()
        rule.onNodeWithTag("new-group").performClick()
        rule.onNodeWithTag("group-name").performTextInput("half")
        rule.onNodeWithTag("pick:sarah_k").performClick()
        rule.onNodeWithText("create group · invite 1").performClick()
        rule.waitUntil { chat.state.value.groupNotices.isNotEmpty() }
        rule.onNodeWithTag("prompt:half").assertIsDisplayed()
        rule.onNodeWithTag("group-notice").assertIsDisplayed()
        rule.onNodeWithText("the invitation didn't go", substring = true).assertIsDisplayed()
        rule.onNodeWithTag("group-notice-ok").performClick()
        rule.onNodeWithTag("group-notice").assertDoesNotExist()
    }

    @Test
    fun aGroupTheServerRefusesToMakeSaysWhy() {
        launch()
        rule.onNodeWithTag("new-group").performClick()
        rule.onNodeWithTag("group-name").performTextInput("refused")
        rule.onNodeWithTag("create-group").performClick()
        rule.onNodeWithText("You're in as many groups as an account can be.").assertIsDisplayed()
        rule.onNodeWithTag("prompt:groups/new").assertIsDisplayed()
    }
}

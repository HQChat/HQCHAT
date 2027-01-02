// The app's screens, end to end over an in-memory profile (the Apple
// HQChatUITests, which run in DEMO_MODE): tabs, conversations, contacts and
// requests, verification, report and block, settings and their confirmations,
// and onboarding's username rule.

package hqchat.app.android

import android.content.ClipboardManager
import android.content.Context
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.assertTextEquals
import androidx.test.core.app.ApplicationProvider
import hqchat.app.ui.OpenFailed
import hqchat.core.ConnState
import hqchat.app.Presentation
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.semantics.ProgressBarRangeInfo
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertRangeInfoEquals
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.longClick
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTouchInput
import androidx.test.ext.junit.runners.AndroidJUnit4
import hqchat.app.AppError
import androidx.test.platform.app.InstrumentationRegistry
import hqchat.app.Contact
import hqchat.app.ui.Account
import hqchat.app.ui.AccountActions
import hqchat.app.ui.ChatApp
import hqchat.app.ui.MediaSupport
import hqchat.app.ui.Onboarding
import hqchat.app.ui.Preparing
import hqchat.core.Action
import hqchat.core.MediaKind
import hqchat.core.SafetyTier
import hqchat.core.reportCategories
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.runBlocking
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

        /** While set, the deletion waits for it, as on a slow link; completed with an error, it fails. */
        var held: CompletableDeferred<Unit>? = null
        var erased = 0
        var locked = 0
        var hide: Boolean? = null

        override fun setHide(on: Boolean) {
            hide = on
        }

        override fun setKeepConnected(on: Boolean) {
            keepConnected = on
        }

        override suspend fun deleteAccount() {
            deleted++
            held?.await()
        }

        override fun resetAllData() {
            erased++
        }

        override fun lock() {
            locked++
        }

        var reconnected = 0

        override fun reconnect() {
            reconnected++
        }

        val chosen = mutableListOf<String>()
        var refusal: AppError? = null

        override suspend fun chooseUsername(name: String) {
            refusal?.let { throw it }
            chosen += name
        }
    }

    private val actions = Actions()
    private val account = Account(username = "me", protection = "StrongBox, with your fingerprint", softwareOnly = false, keepConnected = false)

    private fun launch(
        chat: DemoChat = DemoChat(),
        account: Account = this.account,
        media: MediaSupport? = null,
    ): DemoChat {
        rule.setContent { HQChatTheme { ChatApp(chat, account, actions, media) } }
        return chat
    }

    private fun tab(name: String) = rule.onNodeWithTag("tab:$name").performClick()

    // A username comes first

    private val nameless = account.copy(username = null, needsUsername = true)

    @Test
    fun aProfileWithNoUsernameIsAskedForOneBeforeAnythingElse() {
        launch(account = nameless.copy(usernameRejected = "me"))
        rule.onNodeWithTag("choose-username").assertIsDisplayed()
        rule.onNodeWithText("@me isn't available").assertIsDisplayed()
        rule.onNodeWithTag("tab:chats").assertDoesNotExist()
        rule.onNodeWithText("sarah_k").assertDoesNotExist()
        rule.onNodeWithText("claim username").assertIsNotEnabled()
    }

    @Test
    fun theUsernamePickedIsClaimed() {
        launch(account = nameless)
        rule.onNodeWithText("choose a username").assertIsDisplayed()
        rule.onNodeWithTag("username").performTextInput("new_name")
        rule.onNodeWithText("claim username").performClick()
        rule.waitUntil { actions.chosen == listOf("new_name") }
    }

    @Test
    fun aPickTheServerRefusesSaysWhyAndIsAskedAgain() {
        actions.refusal = AppError.of(Action.SET_USERNAME, 409u, "USERNAME_TAKEN")
        launch(account = nameless)
        // With the keyboard up, as a person types it: the reason shows above it.
        rule.raiseKeyboard(rule.onNodeWithTag("username"), mover = rule.onNodeWithText("claim username"))
        rule.onNodeWithTag("username").performTextInput("sarah_k")
        rule.onNodeWithText("claim username").performClick()
        rule.onNodeWithText("That username is already taken. Try another.").assertIsDisplayed()
        rule.onNodeWithText("choose a username").assertIsDisplayed()
        rule.onNodeWithTag("choose-username").assertIsDisplayed()
        assertTrue(actions.chosen.isEmpty())
    }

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
    fun theKeyboardTakesItsRoomFromTheListAndTheLastMessageStaysAboveTheComposer() {
        val chat = launch()
        // More than a screen of messages, so the end is not also the beginning.
        runBlocking { repeat(30) { chat.send("line $it", DemoChat.SARAH) } }
        rule.onNodeWithText("sarah_k").performClick()
        rule.onNodeWithText("line 29").assertIsDisplayed()
        rule.raiseKeyboard(rule.onNodeWithTag("composer"))
        rule.onNodeWithText("line 29").assertIsDisplayed()
        // The window is not moved up for the keyboard as well: the bar is where it was.
        rule.onNodeWithContentDescription("back").assertIsDisplayed()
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
    fun aRequestWhoseAnswerTakesTimeSaysSoAndIsNotSentTwice() {
        val chat = launch()
        tab("contacts")
        val answer = CompletableDeferred<Unit>()
        chat.held = answer
        rule.onNodeWithTag("accept:jordan").performClick()
        rule.onNodeWithTag("working").assertIsDisplayed()
        rule.onNodeWithTag("accept:jordan").assertDoesNotExist()
        // The other rows still answer.
        rule.onNodeWithTag("cancel:riley").performClick()
        assertEquals(2, chat.asked.size)
        answer.complete(Unit)
        rule.waitUntil { chat.state.value.contacts.none { it.username == "riley" } }
        rule.waitUntil { chat.state.value.contacts.first { it.username == "jordan" }.kind == Contact.Kind.FRIEND }
        rule.onNodeWithTag("working").assertDoesNotExist()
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
        rule.onNodeWithContentDescription("contact settings").performClick()
        rule.onNodeWithText("verify safety number").performClick()
        rule.onNodeWithText("37462 01948 55120 93841 20476 66013").assertIsDisplayed()
        rule.onNodeWithText("mark as verified").performClick()
        rule.waitUntil { chat.state.value.contacts.first { it.id == DemoChat.SARAH }.verified }
    }

    @Test
    fun reportingCanAlsoBlock() {
        val chat = launch()
        rule.onNodeWithText("sarah_k").performClick()
        rule.onNodeWithContentDescription("contact settings").performClick()
        rule.onNodeWithText("report").performScrollTo().performClick()
        // Every category the server takes is offered, in words, and nothing else is.
        for (c in reportCategories()) rule.onNodeWithText(c.label).performScrollTo().assertIsDisplayed()
        rule.onNodeWithText("spam or a scam").performScrollTo().performClick()
        rule.onNodeWithTag("also-block").performScrollTo().performClick()
        rule.onNodeWithText("send report").performClick()
        rule.waitUntil { rule.onAllNodesWithTag("report-sent").fetchSemanticsNodes().isNotEmpty() }
        assertEquals(DemoChat.Report(DemoChat.SARAH, "spam", null, true), chat.reports.single())
        rule.onNodeWithTag("report-done").performClick()
        assertTrue(chat.state.value.contacts.first { it.id == DemoChat.SARAH }.blocked)
        // The contact's screen now offers the way back, and the conversation says why nothing can be sent.
        rule.onNodeWithText("unblock").performScrollTo().assertIsDisplayed()
        rule.onNodeWithContentDescription("back").performClick()
        rule.onNodeWithTag("blocked-bar").assertIsDisplayed()
    }

    @Test
    fun aReportThatDidNotGoSaysWhyAndKeepsWhatWasFilledIn() {
        val chat = launch()
        rule.onNodeWithText("sarah_k").performClick()
        rule.onNodeWithContentDescription("contact settings").performClick()
        rule.onNodeWithText("report").performScrollTo().performClick()
        rule.onNodeWithText("something else").performScrollTo().performClick()
        val answer = CompletableDeferred<Unit>()
        chat.held = answer
        rule.onNodeWithText("send report").performClick()
        rule.onNodeWithText("sending…").assertIsDisplayed()
        answer.completeExceptionally(AppError.unreachable)
        rule.waitUntil { rule.onAllNodesWithText(AppError.unreachable.message).fetchSemanticsNodes().isNotEmpty() }
        assertTrue(chat.reports.isEmpty())
        // The same press sends it again.
        chat.held = null
        rule.onNodeWithText("send report").performClick()
        rule.waitUntil { rule.onAllNodesWithTag("report-sent").fetchSemanticsNodes().isNotEmpty() }
        assertEquals("other", chat.reports.single().category)
    }

    @Test
    fun aMessageCanBeCopied() {
        launch()
        rule.onNodeWithText("sarah_k").performClick()
        // A screen reader meets the same two as actions of the message.
        val offered = rule.onNodeWithText("Standing by 👍").fetchSemanticsNode().config[SemanticsActions.CustomActions].map { it.label }
        assertEquals(listOf("copy", "report"), offered)
        rule.onNodeWithText("Standing by 👍").performTouchInput { longClick() }
        rule.onNodeWithTag("message-copy").performClick()
        rule.runOnIdle {
            val clipboard = ApplicationProvider.getApplicationContext<Context>().getSystemService(ClipboardManager::class.java)
            assertEquals("Standing by 👍", clipboard.primaryClip?.getItemAt(0)?.text?.toString())
        }
    }

    @Test
    fun aMessageTheyFiledIsReportedByLongPressSayingItsTextIsUploaded() {
        val chat = launch()
        rule.onNodeWithText("sarah_k").performClick()
        rule.onNodeWithText("Standing by 👍").performTouchInput { longClick() }
        rule.onNodeWithTag("message-report").performClick()
        rule.onNodeWithTag("report-uploads-text").assertIsDisplayed()
        rule.onNodeWithText("harassment or bullying").performScrollTo().performClick()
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
        rule.onNodeWithTag("message-copy").assertIsDisplayed()
        rule.onNodeWithTag("message-report").assertDoesNotExist()
    }

    // Media

    @Test
    fun aPhotoFromSomeoneNotAllowedIsAnOptInAndNothingIsOpened() {
        val media = FakeMedia()
        val chat = launch(media = media)
        rule.onNodeWithText("milo").performClick()
        rule.onNodeWithTag("opt-in:image").assertIsDisplayed()
        rule.onNodeWithTag("opt-in:video").assertIsDisplayed()
        assertTrue(media.opened.isEmpty(), "nothing of theirs is opened before an opt-in")
        rule.onNodeWithText("allow photos from @milo").performClick()
        rule.waitUntil { chat.allowed.isNotEmpty() }
        assertEquals(Triple(DemoChat.MILO, MediaKind.IMAGE, true), chat.allowed.single())
        rule.onNodeWithTag("picture").assertIsDisplayed()
        rule.onNodeWithTag("opt-in:video").assertIsDisplayed()
    }

    @Test
    fun aFlaggedPictureIsBlurredUntilShowAnyway() {
        val media = FakeMedia(tier = SafetyTier.SENSITIVE)
        launch(chat = DemoChat(miloAllows = setOf(MediaKind.IMAGE)), media = media)
        rule.onNodeWithText("milo").performClick()
        rule.onNodeWithTag("picture-blurred").assertIsDisplayed()
        rule.onNodeWithTag("show-anyway").performClick()
        rule.onNodeWithTag("picture").assertIsDisplayed()
        assertTrue(media.shownAnyway(DemoChat.PHOTO_ID))
    }

    @Test
    fun aTapOpensAPictureAtFullSizeAndCloseLeavesIt() {
        launch(chat = DemoChat(miloAllows = setOf(MediaKind.IMAGE)), media = FakeMedia())
        rule.onNodeWithText("milo").performClick()
        rule.onNodeWithTag("picture-full").assertDoesNotExist()
        rule.onNodeWithTag("picture").performClick()
        rule.onNodeWithTag("picture-full").assertIsDisplayed()
        rule.onNodeWithTag("picture-close").performClick()
        rule.onNodeWithTag("picture-full").assertDoesNotExist()
    }

    @Test
    fun aBlurredPictureDoesNotOpenAtFullSize() {
        launch(chat = DemoChat(miloAllows = setOf(MediaKind.IMAGE)), media = FakeMedia(tier = SafetyTier.SENSITIVE))
        rule.onNodeWithText("milo").performClick()
        rule.onNodeWithTag("picture-blurred").performClick()
        rule.onNodeWithTag("picture-full").assertDoesNotExist()
    }

    @Test
    fun anOutgoingFileShowsHowFarItsUploadIs() {
        val chat = DemoChat(uploading = 0.25f)
        launch(chat = chat, media = FakeMedia())
        rule.onNodeWithText("milo").performClick()
        rule.onNodeWithText("sending · 25%").assertIsDisplayed()
        chat.uploaded()
        rule.onNodeWithTag("sending-progress").assertDoesNotExist()
    }

    @Test
    fun anExplicitPictureAsksBeforeItIsShown() {
        launch(chat = DemoChat(miloAllows = setOf(MediaKind.IMAGE)), media = FakeMedia(tier = SafetyTier.EXPLICIT))
        rule.onNodeWithText("milo").performClick()
        rule.onNodeWithTag("show-anyway").performClick()
        rule.onNodeWithTag("picture-blurred").assertIsDisplayed()
        rule.onNodeWithTag("confirm").performClick()
        rule.onNodeWithTag("picture").assertIsDisplayed()
    }

    @Test
    fun neverShowLeavesNoShowAnyway() {
        launch(chat = DemoChat(miloAllows = setOf(MediaKind.IMAGE)), media = FakeMedia(tier = SafetyTier.SENSITIVE, neverShowSensitive = true))
        rule.onNodeWithText("milo").performClick()
        rule.onNodeWithTag("picture-blurred").assertIsDisplayed()
        rule.onNodeWithTag("show-anyway").assertDoesNotExist()
    }

    @Test
    fun aVideoIsFetchedOnlyWhenTapped() {
        val media = FakeMedia()
        val chat = launch(chat = DemoChat(miloAllows = setOf(MediaKind.VIDEO)), media = media)
        rule.onNodeWithText("milo").performClick()
        rule.onNodeWithTag("tap-to-load").assertIsDisplayed()
        assertTrue(chat.fetched.isEmpty(), "nothing of it before the tap")
        rule.onNodeWithTag("tap-to-load").performClick()
        // The whole file is asked for, and nothing of it is opened while it comes.
        rule.waitUntil { chat.fetched == listOf(DemoChat.VIDEO_ID) }
        rule.waitUntil { rule.onAllNodesWithText("loading video", substring = true).fetchSemanticsNodes().isNotEmpty() }
        assertTrue(media.opened.none { it.first == DemoChat.VIDEO_ID }, "not opened before it is all here")
    }

    @Test
    fun aPickedVideoSaysItIsBeingPrepared() {
        launch(media = FakeMedia(picks = Preparing(MediaKind.VIDEO)))
        rule.onNodeWithText("milo").performClick()
        rule.onNodeWithContentDescription("send a photo or video").performClick()
        rule.onNodeWithText("preparing the video… this can take a minute").assertIsDisplayed()
        // The export has not said how far it is yet: no bar.
        rule.onNodeWithTag("preparing-progress").assertDoesNotExist()
    }

    @Test
    fun aVideoBeingPreparedShowsHowFarItIsAndCanBeStopped() {
        val media = FakeMedia(picks = Preparing(MediaKind.VIDEO, 0.4f))
        launch(media = media)
        rule.onNodeWithText("milo").performClick()
        rule.onNodeWithContentDescription("send a photo or video").performClick()
        rule.onNodeWithTag("preparing-progress").assertRangeInfoEquals(ProgressBarRangeInfo(0.4f, 0f..1f))
        rule.onNodeWithTag("preparing-cancel").performClick()
        rule.onNodeWithTag("preparing").assertDoesNotExist()
        assertEquals(1, media.cancelled)
    }

    @Test
    fun aPhotoBeingPreparedHasNothingToStop() {
        launch(media = FakeMedia(picks = Preparing(MediaKind.IMAGE)))
        rule.onNodeWithText("milo").performClick()
        rule.onNodeWithContentDescription("send a photo or video").performClick()
        rule.onNodeWithText("preparing the photo…").assertIsDisplayed()
        rule.onNodeWithTag("preparing-cancel").assertDoesNotExist()
    }

    @Test
    fun aLoadedVideoOpensThePhonesPlayerWhenTapped() {
        launch(chat = DemoChat(miloAllows = setOf(MediaKind.VIDEO), ready = setOf(DemoChat.VIDEO_ID)), media = FakeMedia())
        rule.onNodeWithText("milo").performClick()
        rule.onNodeWithTag("video").assertIsDisplayed()
        rule.onNodeWithText("▶  0:01").assertIsDisplayed()
        rule.onNodeWithTag("video-player").assertDoesNotExist()
        rule.onNodeWithTag("video").performClick()
        rule.onNodeWithTag("video-player").assertIsDisplayed()
        rule.onNodeWithTag("video").assertDoesNotExist()
    }

    @Test
    fun aFlaggedVideoDoesNotPlayUntilShownAnyway() {
        val media = FakeMedia(tier = SafetyTier.SENSITIVE)
        launch(chat = DemoChat(miloAllows = setOf(MediaKind.VIDEO), ready = setOf(DemoChat.VIDEO_ID)), media = media)
        rule.onNodeWithText("milo").performClick()
        rule.onNodeWithTag("video-blurred").assertIsDisplayed()
        rule.onNodeWithText("may be sensitive").assertIsDisplayed()
        // Blurred, it has no play mark and a tap on it opens no player.
        rule.onNodeWithTag("play").assertDoesNotExist()
        rule.onNodeWithTag("video-blurred").performClick()
        rule.onNodeWithTag("video-player").assertDoesNotExist()
        rule.onNodeWithTag("show-anyway").performClick()
        rule.waitUntil { rule.onAllNodesWithTag("video").fetchSemanticsNodes().isNotEmpty() }
        assertTrue(media.opened.contains(DemoChat.VIDEO_ID to true), "opened again, clear")
        rule.onNodeWithTag("video").performClick()
        rule.onNodeWithTag("video-player").assertIsDisplayed()
    }

    @Test
    fun aRealVideoGoesThroughTheCheckAndIntoMedia3sPlayer() {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        // 96×64 H.264 with sound, a second long (the core's fixture).
        val video = instrumentation.context.assets.open("h264.mp4").use { it.readBytes() }
        val chat = DemoChat(miloAllows = setOf(MediaKind.VIDEO), ready = setOf(DemoChat.VIDEO_ID), content = video)
        launch(chat = chat, media = AndroidMedia(instrumentation.targetContext, chat) { false })
        rule.onNodeWithText("milo").performClick()
        // The sandbox checks it and the classifier rates it before its poster shows.
        rule.waitUntil(30_000) { rule.onAllNodesWithTag("video").fetchSemanticsNodes().isNotEmpty() }
        rule.onNodeWithText("▶  0:01").assertIsDisplayed()
        rule.onNodeWithTag("video").performClick()
        rule.onNodeWithTag("video-player").assertIsDisplayed()
        // The player takes the bytes from memory; two seconds on, a second of video has made no complaint.
        rule.waitUntil(10_000) { rule.onAllNodesWithTag("player-view").fetchSemanticsNodes().isNotEmpty() }
        Thread.sleep(2_000)
        rule.onNodeWithText("couldn't play it").assertDoesNotExist()
    }

    @Test
    fun aPhotoIsReportedAsThePersonWhenThisBuildCantHandFilesIn() {
        val chat = launch(chat = DemoChat(miloAllows = setOf(MediaKind.IMAGE)), media = FakeMedia())
        rule.onNodeWithText("milo").performClick()
        rule.onNodeWithTag("picture").performTouchInput { longClick() }
        rule.onNodeWithTag("message-report").performClick()
        rule.onNodeWithTag("report-file-withheld").assertIsDisplayed()
        rule.onNodeWithText("sexual content").performScrollTo().performClick()
        rule.onNodeWithText("send report").performClick()
        rule.waitUntil { chat.reports.isNotEmpty() }
        assertEquals(null, chat.reports.single().msgId, "no file leaves without the moderation key")
    }

    @Test
    fun aPhotoGoesSealedWithTheReportWhenThisBuildCan() {
        val chat = launch(chat = DemoChat(miloAllows = setOf(MediaKind.IMAGE), canReportFiles = true), media = FakeMedia())
        rule.onNodeWithText("milo").performClick()
        rule.onNodeWithTag("picture").performTouchInput { longClick() }
        rule.onNodeWithTag("message-report").performClick()
        rule.onNodeWithTag("report-uploads-file").assertIsDisplayed()
        rule.onNodeWithText("sexual content").performScrollTo().performClick()
        rule.onNodeWithText("send report").performClick()
        rule.waitUntil { chat.reports.isNotEmpty() }
        assertEquals(DemoChat.PHOTO_ID, chat.reports.single().msgId)
    }

    @Test
    fun blockingAsksFirst() {
        val chat = launch()
        rule.onNodeWithText("sarah_k").performClick()
        rule.onNodeWithContentDescription("contact settings").performClick()
        rule.onNodeWithText("block").performScrollTo().performClick()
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

    // The mode: speed, or hide

    @Test
    fun aBuildThatDoesNotOfferHideShowsNoSwitchForIt() {
        launch()
        rule.onNodeWithContentDescription("Connected · end-to-end encrypted").assertIsDisplayed()
        tab("settings")
        rule.onNodeWithTag("hide-mode").assertDoesNotExist()
    }

    @Test
    fun theModeIsTheUsersSwitchAndSpeedSaysWhatANetworkCanTell() {
        launch(account = account.copy(offersHide = true))
        tab("settings")
        rule.onNodeWithTag("hide-mode").performScrollTo().assertIsDisplayed()
        rule.onNodeWithText("A network can tell which app this is", substring = true).assertIsDisplayed()
        rule.onNodeWithTag("hide-mode").performClick()
        assertEquals(true, actions.hide)
    }

    @Test
    fun inHideModeTheSwitchSaysWhatItCostsAndTheStatusNamesTheModeOnEveryTab() {
        launch(account = account.copy(offersHide = true, hide = true))
        for (name in listOf("chats", "contacts", "settings")) {
            tab(name)
            rule.onNodeWithContentDescription("Connected in hide mode · end-to-end encrypted").assertIsDisplayed()
        }
        rule.onNodeWithText("megabytes of data a minute", substring = true).performScrollTo().assertIsDisplayed()
        rule.onNodeWithTag("hide-mode").performClick()
        assertEquals(false, actions.hide)
    }

    @Test
    fun hideModeLeftWithoutALinkSaysThereIsNoPrivateConnectionAndLeadsToTheSwitch() {
        val chat = launch(account = account.copy(offersHide = true, hide = true))
        chat.connection(ConnState.OFFLINE)
        rule.onNodeWithContentDescription("Hide mode, disconnected").assertIsDisplayed()
        // A pause between two attempts is not a verdict on the network.
        rule.mainClock.advanceTimeBy(Presentation.NO_PRIVATE_LINK_AFTER_MS - 1_000)
        rule.onNodeWithTag("no-private-link").assertDoesNotExist()
        chat.connection(ConnState.CONNECTING)
        rule.mainClock.advanceTimeBy(2_000)
        rule.onNodeWithTag("no-private-link").assertIsDisplayed()
        rule.onNodeWithText("No private connection on this network", substring = true).assertIsDisplayed()

        rule.onNodeWithTag("no-private-link:mode").performClick()
        rule.onNodeWithTag("hide-mode").assertIsDisplayed()
        assertEquals(null, actions.hide, "the person changes the mode, never the app")

        chat.connection(ConnState.CONNECTED)
        rule.onNodeWithTag("no-private-link").assertDoesNotExist()
    }

    @Test
    fun speedModeWithoutALinkSaysNothingAboutAPrivateConnection() {
        val chat = launch(account = account.copy(offersHide = true))
        chat.connection(ConnState.OFFLINE)
        rule.mainClock.advanceTimeBy(Presentation.NO_PRIVATE_LINK_AFTER_MS * 2)
        rule.onNodeWithContentDescription("Disconnected").assertIsDisplayed()
        rule.onNodeWithTag("no-private-link").assertDoesNotExist()
    }

    @Test
    fun theStatusSaysTheLinkInWordsAndReconnectsWhenItIsDown() {
        val chat = launch()
        rule.onNodeWithTag("status-chip").performClick()
        rule.onNodeWithTag("status-words").assertTextEquals("Connected · end-to-end encrypted")
        rule.onNodeWithTag("reconnect").assertDoesNotExist()
        rule.onNodeWithText("close").performClick()
        chat.connection(ConnState.OFFLINE)
        rule.onNodeWithTag("status-chip").performClick()
        rule.onNodeWithTag("status-words").assertTextEquals("Disconnected")
        rule.onNodeWithTag("reconnect").performClick()
        assertEquals(1, actions.reconnected)
        rule.onNodeWithTag("status-words").assertDoesNotExist()
    }

    @Test
    fun theUsernameScreenHasAWayOutWhenTheServerIsNotReached() {
        val chat = launch(account = nameless.copy(offersHide = true, hide = true))
        rule.onNodeWithTag("username-waits").assertDoesNotExist()
        chat.connection(ConnState.OFFLINE)
        // The profile's own mode, in its own words.
        rule.onNodeWithContentDescription("Hide mode, disconnected").performClick()
        rule.onNodeWithTag("reconnect").performClick()
        assertEquals(1, actions.reconnected)
        rule.onNodeWithTag("username-waits").assertIsDisplayed()
        rule.onNodeWithTag("username-reset").performClick()
        rule.onNodeWithTag("confirm").performClick()
        assertEquals(1, actions.erased)
    }

    @Test
    fun aProfileThatDoesNotOpenIsTriedAgainBeforeItIsGivenUp() {
        var tries = 0
        var resets = 0
        rule.setContent { HQChatTheme { OpenFailed("Something is in the way.", { tries++ }, { resets++ }) } }
        rule.onNodeWithText("Something is in the way.").assertIsDisplayed()
        rule.onNodeWithText("try again").performClick()
        assertEquals(1, tries)
        rule.onNodeWithText("reset all data on this device").performClick()
        rule.onNodeWithText("cancel").performClick()
        assertEquals(0, resets, "nothing goes without a yes")
        rule.onNodeWithText("reset all data on this device").performClick()
        rule.onNodeWithTag("confirm").performClick()
        assertEquals(1, resets)
    }

    @Test
    fun deletingTheAccountAsksForConfirmation() {
        launch()
        tab("settings")
        rule.onNodeWithText("delete my account").performScrollTo().performClick()
        rule.onNodeWithText("Delete your account?").assertIsDisplayed()
        rule.onNodeWithText("cancel").performClick()
        assertEquals(0, actions.deleted)
        rule.onNodeWithText("delete my account").performScrollTo().performClick()
        rule.onNodeWithTag("confirm").performClick()
        rule.waitUntil { actions.deleted == 1 }
    }

    @Test
    fun aDeletionUnderWaySaysSoAndOneThatFailedSaysWhy() {
        launch()
        tab("settings")
        val answer = CompletableDeferred<Unit>()
        actions.held = answer
        rule.onNodeWithTag("delete-account").performScrollTo().performClick()
        rule.onNodeWithTag("confirm").performClick()
        rule.onNodeWithText("deleting…", useUnmergedTree = true).assertIsDisplayed()
        // A second press asks nothing while the first is with the server.
        rule.onNodeWithTag("delete-account").performClick()
        rule.onNodeWithText("Delete your account?").assertDoesNotExist()
        assertEquals(1, actions.deleted)
        answer.completeExceptionally(AppError.unreachable)
        rule.waitUntil { rule.onAllNodesWithText(AppError.unreachable.message).fetchSemanticsNodes().isNotEmpty() }
        rule.onNodeWithText("deleting…", useUnmergedTree = true).assertDoesNotExist()
    }

    @Test
    fun erasingAllDataAsksForConfirmation() {
        launch()
        tab("settings")
        rule.onNodeWithText("reset all data on this device").performScrollTo().performClick()
        rule.onNodeWithText("Reset all data on this device?").assertIsDisplayed()
        rule.onNodeWithTag("confirm").performClick()
        assertEquals(1, actions.erased)
    }

    // Onboarding

    @Test
    fun onboardingChecksTheUsernameThenCreates() {
        var created: Pair<String, Boolean>? = null
        rule.setContent { HQChatTheme { Onboarding(onCreate = { name, hide -> created = name to hide }) } }
        // A build that does not offer hide asks nothing about the network.
        rule.onNodeWithTag("network-question").assertDoesNotExist()
        rule.onNodeWithTag("network-answer").assertDoesNotExist()
        rule.onNodeWithText("new profile").assertIsNotEnabled()
        // Where the reason sits is said with the keyboard up and at rest, not while it rises.
        rule.raiseKeyboard(rule.onNodeWithTag("username"), mover = rule.onNodeWithText("new profile"))
        rule.onNodeWithTag("username").performTextInput("admin")
        rule.onNodeWithText("that username is reserved").assertIsDisplayed()
        rule.onNodeWithTag("username").performTextInput("_7")
        rule.onNodeWithText("new profile").performClick()
        rule.waitUntil { created == ("admin_7" to false) }
    }

    @Test
    fun aBuildThatOffersHideAsksWhetherTheNetworkCanBeTrustedBeforeTheUsername() {
        var created: Pair<String, Boolean>? = null
        rule.setContent { HQChatTheme { Onboarding(offersHide = true, onCreate = { name, hide -> created = name to hide }) } }
        rule.onNodeWithText("Can your network be trusted?").assertIsDisplayed()
        rule.onNodeWithText("megabytes of data a minute", substring = true).assertIsDisplayed()
        rule.onNodeWithTag("username").assertDoesNotExist()
        rule.onNodeWithText("new profile").assertDoesNotExist()

        rule.onNodeWithTag("network-untrusted").performClick()
        rule.onNodeWithTag("network-question").assertDoesNotExist()
        rule.onNodeWithText("network not trusted · hide mode").performScrollTo().assertIsDisplayed()
        rule.onNodeWithTag("username").performTextInput("quiet_one")
        rule.onNodeWithText("new profile").performClick()
        rule.waitUntil { created == ("quiet_one" to true) }
    }

    @Test
    fun theAnswerCanBeChangedBeforeTheProfileIsMadeAndTrustIsSpeedMode() {
        var created: Pair<String, Boolean>? = null
        rule.setContent { HQChatTheme { Onboarding(offersHide = true, onCreate = { name, hide -> created = name to hide }) } }
        rule.onNodeWithTag("network-untrusted").performClick()
        rule.onNodeWithTag("network-change").performScrollTo().performClick()
        rule.onNodeWithText("Can your network be trusted?").assertIsDisplayed()
        rule.onNodeWithTag("network-trusted").performClick()
        rule.onNodeWithText("network trusted · speed mode").performScrollTo().assertIsDisplayed()
        rule.onNodeWithTag("username").performTextInput("plain_one")
        rule.onNodeWithText("new profile").performClick()
        rule.waitUntil { created == ("plain_one" to false) }
    }
}

// What the screens print about a connection, a contact and a message: the
// same words iOS prints (ConnectionStatus.swift, ContactRows.swift,
// Identity.swift), so the two apps read as one product.

package hqchat.app

import hqchat.core.Attachment
import hqchat.core.ConnState
import hqchat.core.Delivery
import hqchat.core.GroupMemberView
import hqchat.core.MediaKind
import hqchat.core.MediaSummary
import hqchat.core.Message
import java.time.LocalDateTime
import java.time.ZoneId
import java.util.Locale
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class PresentationTest {
    private val zone = ZoneId.of("Europe/Paris")
    private val now = LocalDateTime.of(2026, 12, 16, 15, 0).atZone(zone).toInstant().toEpochMilli()

    private fun at(
        day: Int,
        hour: Int,
        minute: Int = 0,
    ) = LocalDateTime.of(2026, 12, day, hour, minute).atZone(zone).toInstant().toEpochMilli()

    private fun message(
        text: String,
        outgoing: Boolean,
    ) = Message("m", "p", outgoing, text, now, if (outgoing) Delivery.SENT else null)

    @Test
    fun theStatusChipSaysWhatIosSays() {
        assertEquals("SECURE", Presentation.statusCode(ConnState.CONNECTED))
        assertEquals("AUTH..", Presentation.statusCode(ConnState.AUTHENTICATING))
        assertEquals("LINK..", Presentation.statusCode(ConnState.CONNECTING))
        assertEquals("DOWN", Presentation.statusCode(ConnState.OFFLINE))
    }

    @Test
    fun theStatusChipSpellsItOutForScreenReaders() {
        assertEquals("Connected · end-to-end encrypted", Presentation.statusLabel(ConnState.CONNECTED))
        assertEquals("Authenticating…", Presentation.statusLabel(ConnState.AUTHENTICATING))
        assertEquals("Connecting…", Presentation.statusLabel(ConnState.CONNECTING))
        assertEquals("Disconnected", Presentation.statusLabel(ConnState.OFFLINE))
    }

    @Test
    fun inHideModeTheChipNamesTheModeInEveryState() {
        assertEquals("HIDDEN", Presentation.statusCode(ConnState.CONNECTED, hide = true))
        assertEquals("HIDE..", Presentation.statusCode(ConnState.AUTHENTICATING, hide = true))
        assertEquals("HIDE..", Presentation.statusCode(ConnState.CONNECTING, hide = true))
        assertEquals("HIDE DOWN", Presentation.statusCode(ConnState.OFFLINE, hide = true))
        assertEquals("Connected in hide mode · end-to-end encrypted", Presentation.statusLabel(ConnState.CONNECTED, hide = true))
        assertEquals("Connecting in hide mode…", Presentation.statusLabel(ConnState.AUTHENTICATING, hide = true))
        assertEquals("Connecting in hide mode…", Presentation.statusLabel(ConnState.CONNECTING, hide = true))
        assertEquals("Hide mode, disconnected", Presentation.statusLabel(ConnState.OFFLINE, hide = true))
    }

    @Test
    fun anAvatarShowsUpToTwoInitials() {
        assertEquals("SK", Presentation.initials("sarah_k"))
        assertEquals("JD", Presentation.initials("john.doe.smith"))
        assertEquals("A", Presentation.initials("alice"))
        assertEquals("?", Presentation.initials(""))
        assertEquals("?", Presentation.initials("__"))
    }

    @Test
    fun aFingerprintIsTheIdsFirstSixtyFourBitsInFours() {
        assertEquals("7f3a 9c21 ee04 b8d3", Presentation.fingerprint("7F3A9C21EE04B8D3aaaabbbbcccc"))
        assertEquals("7f3a 9c", Presentation.fingerprint("7f3a9c"))
    }

    @Test
    fun aRowStampIsTheTimeTodayTheDayThisWeekAndTheDateBefore() {
        assertEquals("9:05 am", Presentation.stamp(at(16, 9, 5), now, zone, Locale.US))
        assertEquals("mon", Presentation.stamp(at(14, 20), now, zone, Locale.US))
        assertEquals("dec 03", Presentation.stamp(at(3, 20), now, zone, Locale.US))
    }

    @Test
    fun aPreviewIsOneLineAndSaysWhenItWasYours() {
        assertEquals("you: on my way", Presentation.preview(message("on my way", outgoing = true)))
        assertEquals("are you on site? soon", Presentation.preview(message("are you on site?\nsoon", outgoing = false)))
    }

    @Test
    fun aFileIsPreviewedByItsKindNeverItsContent() {
        val summary = MediaSummary(MediaKind.IMAGE, 640u, 480u, 0u, 1_000u, byteArrayOf(1), "beach.jpg")
        val photo = message("", outgoing = false).copy(attachment = Attachment.Media(summary))
        assertEquals("photo", Presentation.preview(photo))
        assertEquals("you: photo · look", Presentation.preview(message("look", outgoing = true).copy(attachment = Attachment.Media(summary))))
        assertEquals("something this version can't show", Presentation.preview(message("", outgoing = false).copy(attachment = Attachment.Unsupported)))
        assertEquals("videos", Presentation.kindPlural(MediaKind.VIDEO))
    }

    @Test
    fun aContactsLineSaysWhereThingsStand() {
        val friend = Contact("id", "riley", Contact.Kind.FRIEND)
        assertEquals("invite sent", Presentation.contactLine(friend.copy(kind = Contact.Kind.INVITE_SENT)))
        assertEquals("wants to connect", Presentation.contactLine(friend.copy(kind = Contact.Kind.INVITE_RECEIVED)))
        assertEquals("identity gone", Presentation.contactLine(friend.copy(vanished = true)))
        assertEquals("blocked", Presentation.contactLine(friend.copy(blocked = true)))
        assertEquals("live · e2e", Presentation.contactLine(friend.copy(online = true, hasKey = true)))
        assertEquals("offline · awaiting key", Presentation.contactLine(friend))
    }

    // Groups: the words iOS prints (GroupWords.swift)

    private fun member(
        id: String,
        name: String?,
        me: Boolean = false,
        friend: Boolean = true,
        verified: Boolean = false,
        blocked: Boolean = false,
    ) = GroupMemberView(id = id, username = name, me = me, friend = friend, verified = verified, blocked = blocked)

    private val hike =
        GroupChat(
            id = "g",
            name = "Weekend hike",
            admin = "mike",
            members = listOf(member("mike", "mike99"), member("pavel", "pavel_k", friend = false), member("me", "me", me = true, friend = false)),
        )

    @Test
    fun aGroupIsCalledByItsNameAndStillCalledSomethingWithout() {
        assertEquals("Weekend hike", Presentation.groupTitle("Weekend hike"))
        assertEquals("group", Presentation.groupTitle("  "))
        assertEquals("group", Presentation.groupTitle(null))
        assertEquals("Weekend hike", hike.title)
    }

    @Test
    fun aGroupsPreviewSaysWhoWroteLast() {
        assertEquals("mike99: bring the stove", Presentation.groupPreview("mike99", outgoing = false, body = "bring the stove"))
        assertEquals("you: ok", Presentation.groupPreview("mike99", outgoing = true, body = "ok"))
        assertEquals("hi there", Presentation.groupPreview(null, outgoing = false, body = "hi\nthere"))
        val last = Message("m", "pavel", false, "", now, null, Attachment.Media(MediaSummary(MediaKind.IMAGE, 640u, 480u, 0u, 1_000u, byteArrayOf(1), "a.jpg")))
        assertEquals("pavel_k: photo", Presentation.groupPreview(hike.copy(lastMessage = last)))
        assertNull(Presentation.groupPreview(hike))
    }

    @Test
    fun aGroupsStatusLineCountsItsMembers() {
        assertEquals("1 member", Presentation.members(1))
        assertEquals("9 members", Presentation.members(9))
        assertEquals("9 members · e2e", Presentation.groupStatus(9, left = false, frozen = false))
        assertEquals("you left this group", Presentation.groupStatus(9, left = true, frozen = false))
        assertEquals("9 members · e2e · no admin", Presentation.groupStatus(9, left = false, frozen = true))
    }

    @Test
    fun aNewGroupSaysWhichOfItsFirstInvitationsDidNotGo() {
        assertEquals(
            "2 of 3 invitations didn't go: this group is full. invite them again from the group's page.",
            Presentation.notInvited(2, 3, "This group is full."),
        )
        assertEquals(
            "the invitation didn't go: can't reach the server. check your connection and try again. invite them again from the group's page.",
            Presentation.notInvited(1, 1, "Can't reach the server. Check your connection and try again."),
        )
    }

    @Test
    fun aGroupsMessageSaysHowManyItReached() {
        assertEquals("delivered to 6 of 8", Presentation.groupDelivery(6u, 8u))
        assertEquals("delivered to 0 of 8", Presentation.groupDelivery(0u, 8u))
        assertEquals("delivered to 8 of 8", Presentation.groupDelivery(9u, 8u))
        assertNull(Presentation.groupDelivery(0u, 0u))
        assertEquals("1 message from @mike99 never arrived", Presentation.missed(1u, "mike99"))
        assertEquals("2 messages from @mike99 never arrived", Presentation.missed(2u, "mike99"))
    }

    @Test
    fun aGroupsNameBecomesAPathForThePrompt() {
        assertEquals("weekend-hike", Presentation.groupPath("Weekend hike"))
        assertEquals("flat-4b", Presentation.groupPath("Flat 4b!"))
        assertEquals("group", Presentation.groupPath("  "))
        assertEquals("group", Presentation.groupPath("家族"))
        assertEquals(24, Presentation.groupPath("a".repeat(60)).length)
    }

    @Test
    fun aMembersLineSaysWhatTheyAreToThisUser() {
        assertEquals("admin · contact · not verified", Presentation.memberLine(member("mike", "mike99"), admin = "mike"))
        assertEquals("contact · verified", Presentation.memberLine(member("ana", "ana", verified = true), admin = "mike"))
        assertEquals("not a contact", Presentation.memberLine(member("pavel", "pavel_k", friend = false), admin = "mike"))
        assertEquals("not a contact · verified", Presentation.memberLine(member("pavel", "pavel_k", friend = false, verified = true), admin = "mike"))
        assertEquals("blocked", Presentation.memberLine(member("pavel", "pavel_k", friend = false, blocked = true), admin = "mike"))
    }

    @Test
    fun aGroupKnowsWhatThisUserCanDoInIt() {
        assertFalse(hike.iAmAdmin)
        val mine = hike.copy(admin = "me")
        assertTrue(mine.iAmAdmin && mine.canChange)
        assertFalse(mine.copy(frozen = true).canChange, "a group with no admin can't change")
        assertFalse(mine.copy(left = true).iAmAdmin, "nobody administers a group they left")
        assertFalse(hike.adminIsBlocked)
        assertTrue(hike.copy(members = hike.members.map { if (it.id == "mike") it.copy(blocked = true) else it }).adminIsBlocked)
        assertEquals("pavel_k", hike.nameOf("pavel"))
        assertEquals("01234567", hike.nameOf("0123456789abcdef"))
    }

    @Test
    fun aGroupsNameIsSomethingToShowInAtMostSixtyFourBytes() {
        assertTrue(GroupChat.isValidName(" Weekend hike "))
        assertFalse(GroupChat.isValidName("   "))
        assertTrue(GroupChat.isValidName("a".repeat(64)))
        assertFalse(GroupChat.isValidName("a".repeat(65)))
        assertFalse(GroupChat.isValidName("é".repeat(33)), "bytes are counted, not letters")
        assertFalse(GroupChat.isValidName("two\nlines"))
    }

    @Test
    fun aMemberWhoIsNotAContactStillFitsTheScreensMadeForOne() {
        val pavel = member("pavel", "pavel_k", friend = false, verified = true).copy(mediaAllowed = listOf(MediaKind.IMAGE))
        val c = Contact.of(pavel)
        assertEquals("pavel_k", c.username)
        assertTrue(c.hasKey && c.verified && !c.blocked)
        assertEquals(setOf(MediaKind.IMAGE), c.mediaAllowed)
        assertEquals("0123abcd", Contact.of(member("0123abcd4567", null)).username)
    }
}

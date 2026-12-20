// What the screens print about a connection, a contact and a message: the
// same words iOS prints (ConnectionStatus.swift, ContactRows.swift,
// Identity.swift), so the two apps read as one product.

package hqchat.app

import hqchat.core.Attachment
import hqchat.core.ConnState
import hqchat.core.Delivery
import hqchat.core.MediaKind
import hqchat.core.MediaSummary
import hqchat.core.Message
import java.time.LocalDateTime
import java.time.ZoneId
import java.util.Locale
import kotlin.test.Test
import kotlin.test.assertEquals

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
}

package hqchat.app

import hqchat.core.Attachment
import hqchat.core.ConnState
import hqchat.core.MediaKind
import hqchat.core.Message
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.temporal.ChronoUnit
import java.util.Locale

/**
 * What the screens print about a connection, a contact and a message, in the
 * words iOS prints them (ConnectionStatus.swift, ContactRows.swift,
 * Identity.swift): one product on both phones.
 */
object Presentation {
    /** The status chip's terminal code. */
    fun statusCode(state: ConnState): String =
        when (state) {
            ConnState.CONNECTED -> "SECURE"
            ConnState.AUTHENTICATING -> "AUTH.."
            ConnState.CONNECTING -> "LINK.."
            ConnState.OFFLINE -> "DOWN"
        }

    /** The status chip, spelled out for screen readers. */
    fun statusLabel(state: ConnState): String =
        when (state) {
            ConnState.CONNECTED -> "Connected · end-to-end encrypted"
            ConnState.AUTHENTICATING -> "Authenticating…"
            ConnState.CONNECTING -> "Connecting…"
            ConnState.OFFLINE -> "Disconnected"
        }

    /** Up to two initials for an avatar: `sarah_k` is SK. */
    fun initials(name: String): String {
        val letters =
            name.replace('_', ' ').replace('.', ' ')
                .split(' ')
                .filter { it.isNotEmpty() }
                .take(2)
                .map { it.first() }
                .joinToString("")
                .uppercase()
        return letters.ifEmpty { "?" }
    }

    /** The first 64 bits of a client id (itself a hash of the key), in fours. */
    fun fingerprint(clientId: String): String = clientId.lowercase().take(16).chunked(4).joinToString(" ")

    /** A row's stamp: the time today, the weekday this past week, the date before. */
    fun stamp(
        at: Long,
        now: Long,
        zone: ZoneId = ZoneId.systemDefault(),
        locale: Locale = Locale.getDefault(),
    ): String {
        val then = Instant.ofEpochMilli(at).atZone(zone)
        val today = Instant.ofEpochMilli(now).atZone(zone).toLocalDate()
        val days = ChronoUnit.DAYS.between(then.toLocalDate(), today)
        val pattern =
            when {
                days == 0L -> "h:mm a"
                days in 1..6 -> "EEE"
                else -> "MMM dd"
            }
        return DateTimeFormatter.ofPattern(pattern, locale).format(then).lowercase(locale)
    }

    /** A message as a row's one-line preview. */
    fun preview(message: Message): String {
        val text = message.text.replace('\n', ' ')
        val body = attachmentLabel(message)?.let { label -> if (text.isBlank()) label else "$label · $text" } ?: text
        return if (message.outgoing) "you: $body" else body
    }

    /** What a message carries besides text, in a word: "photo", "video", … */
    fun attachmentLabel(message: Message): String? =
        when (val a = message.attachment) {
            null -> null
            is Attachment.Unsupported -> "something this version can't show"
            is Attachment.Media -> kindLabel(a.summary.kind)
        }

    fun kindLabel(kind: MediaKind): String =
        when (kind) {
            MediaKind.IMAGE -> "photo"
            MediaKind.VIDEO -> "video"
            MediaKind.AUDIO -> "voice note"
            MediaKind.DOCUMENT -> "document"
            MediaKind.TEXT -> "text file"
        }

    /** The kind in the plural, for an opt-in: "photos", "videos", … */
    fun kindPlural(kind: MediaKind): String =
        when (kind) {
            MediaKind.IMAGE -> "photos"
            MediaKind.VIDEO -> "videos"
            MediaKind.AUDIO -> "voice notes"
            MediaKind.DOCUMENT -> "documents"
            MediaKind.TEXT -> "text files"
        }

    /** Where a contact stands, under their name. */
    fun contactLine(contact: Contact): String =
        when {
            contact.kind == Contact.Kind.INVITE_SENT -> "invite sent"
            contact.kind == Contact.Kind.INVITE_RECEIVED -> "wants to connect"
            contact.vanished -> "identity gone"
            contact.blocked -> "blocked"
            else -> (if (contact.online) "live" else "offline") + (if (contact.hasKey) " · e2e" else " · awaiting key")
        }
}

package hqchat.app

import hqchat.core.Attachment
import hqchat.core.ConnState
import hqchat.core.GroupMemberView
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
    fun statusCode(
        state: ConnState,
        hide: Boolean = false,
    ): String =
        when (state) {
            ConnState.CONNECTED -> if (hide) "HIDDEN" else "SECURE"
            ConnState.AUTHENTICATING -> if (hide) "HIDE.." else "AUTH.."
            ConnState.CONNECTING -> if (hide) "HIDE.." else "LINK.."
            ConnState.OFFLINE -> if (hide) "HIDE DOWN" else "DOWN"
        }

    /** The status chip, spelled out for screen readers. */
    fun statusLabel(
        state: ConnState,
        hide: Boolean = false,
    ): String =
        when (state) {
            ConnState.CONNECTED -> if (hide) "Connected in hide mode · end-to-end encrypted" else "Connected · end-to-end encrypted"
            ConnState.AUTHENTICATING -> if (hide) "Connecting in hide mode…" else "Authenticating…"
            ConnState.CONNECTING -> if (hide) "Connecting in hide mode…" else "Connecting…"
            ConnState.OFFLINE -> if (hide) "Hide mode, disconnected" else "Disconnected"
        }

    /** How long hide mode stays without a link before the app says there is no private connection here. */
    const val NO_PRIVATE_LINK_AFTER_MS = 20_000L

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
        val body = body(message)
        return if (message.outgoing) "you: $body" else body
    }

    /** What a message says in one line: its file's kind, then its text. */
    private fun body(message: Message): String {
        val text = message.text.replace('\n', ' ')
        return attachmentLabel(message)?.let { label -> if (text.isBlank()) label else "$label · $text" } ?: text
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

    // Groups (GroupWords.swift)

    /** What a group is called; one with no name held here is still called something. */
    fun groupTitle(name: String?): String = name?.trim().orEmpty().ifEmpty { "group" }

    /** The chat list's line under a group: who wrote the last message, and it. */
    fun groupPreview(
        sender: String?,
        outgoing: Boolean,
        body: String,
    ): String {
        val line = body.replace('\n', ' ')
        return when {
            outgoing -> "you: $line"
            sender.isNullOrEmpty() -> line
            else -> "$sender: $line"
        }
    }

    /** The same for a group's newest message; null while it has none here. */
    fun groupPreview(group: GroupChat): String? =
        group.lastMessage?.let { m -> groupPreview(group.member(m.peer)?.username, m.outgoing, body(m)) }

    fun members(count: Int): String = if (count == 1) "1 member" else "$count members"

    /** The line under a group's name, where a contact's says `live · e2e`. */
    fun groupStatus(
        members: Int,
        left: Boolean,
        frozen: Boolean,
    ): String = if (left) "you left this group" else members(members) + " · e2e" + (if (frozen) " · no admin" else "")

    /**
     * What a new group's screen says when some of its first invitations did not go: how many, why
     * (the first refusal, in the words the person would have read), and where to ask again.
     */
    fun notInvited(
        failed: Int,
        of: Int,
        why: String,
    ): String {
        val count = if (of == 1) "the invitation didn't go" else "$failed of $of invitations didn't go"
        return "$count: ${why.trimEnd('.').lowercase()}. invite them again from the group's page."
    }

    /** One line for a message sealed for several people; null when it was sealed for nobody. */
    fun groupDelivery(
        delivered: UInt,
        recipients: UInt,
    ): String? = if (recipients == 0u) null else "delivered to ${minOf(delivered, recipients)} of $recipients"

    /** Messages the broker dropped before they reached this device. */
    fun missed(
        count: UInt,
        from: String,
    ): String = "$count ${if (count == 1u) "message" else "messages"} from @$from never arrived"

    /** A group's name as a path for the prompt header: `weekend-hike`. */
    fun groupPath(name: String?): String {
        val out = StringBuilder()
        for (c in groupTitle(name).lowercase()) {
            if (out.length == 24) break
            when {
                c in 'a'..'z' || c in '0'..'9' || c == '_' || c == '.' -> out.append(c)
                (c == ' ' || c == '-') && out.isNotEmpty() && !out.endsWith('-') -> out.append('-')
            }
        }
        return out.trimEnd('-').ifEmpty { "group" }.toString()
    }

    /** What a member is to this user: `admin · contact · verified`, `not a contact`, `blocked`. */
    fun memberLine(
        member: GroupMemberView,
        admin: String?,
    ): String {
        val parts = mutableListOf<String>()
        if (member.id == admin) parts += "admin"
        when {
            member.blocked -> parts += "blocked"
            member.friend -> {
                parts += "contact"
                parts += if (member.verified) "verified" else "not verified"
            }
            else -> {
                parts += "not a contact"
                if (member.verified) parts += "verified"
            }
        }
        return parts.joinToString(" · ")
    }
}

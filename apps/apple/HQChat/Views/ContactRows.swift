// Row components shared by the macOS friend list and the iOS Chats/Contacts
// tabs, so the two platforms cannot drift apart visually.

import SwiftUI

/// One contact: avatar, name, and either its invite state or its live
/// presence/encryption state. Actions are injected so the same row serves the
/// conversation list, the contact list, and the pending-invite section.
struct ContactRow: View {
    let friend: Contact
    /// Conversation rows (Chats tab) show the last message, its time and the
    /// unread badge. Contact rows (Contacts tab) show identity and presence.
    var style: Style = .contact
    var onAccept: (() -> Void)?
    /// Withdraws an invite sent, or declines one received.
    var onCancel: (() -> Void)?
    var onUnblock: (() -> Void)?

    enum Style { case conversation, contact }

    /// Unread incoming messages in this conversation, for the row badge.
    private var unreadCount: Int { friend.unread }

    /// The most recent message either way, for the preview line.
    private var lastMessage: ChatMessage? { friend.lastMessage }

    /// One line of the last message, prefixed `you:` when it is ours.
    private var preview: String? {
        guard let m = lastMessage else { return nil }
        var body = m.content.replacingOccurrences(of: "\n", with: " ")
        // A file's message may carry no text: say what it is.
        if body.isEmpty, let file = m.attachment { body = MediaWords.label(file.kind) }
        return m.isOutgoing ? "you: \(body)" : body
    }

    /// Compact arrival stamp: a time today, a weekday this week, else a date.
    private var stamp: String? {
        guard let date = lastMessage?.timestamp else { return nil }
        let cal = Calendar.current
        let f = DateFormatter()
        f.locale = Locale.current
        if cal.isDateInToday(date) {
            f.setLocalizedDateFormatFromTemplate("jm")
        } else if let week = cal.date(byAdding: .day, value: -6, to: Date()), date > week {
            f.setLocalizedDateFormatFromTemplate("EEE")
        } else {
            f.setLocalizedDateFormatFromTemplate("ddMMM")
        }
        return f.string(from: date).lowercased()
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 12) {
                summary
                trailing
            }
            // A received invite is a question; its two answers get a line of
            // their own, side by side and equally easy to press.
            if friend.inviteStatus == .inviteReceived, let onAccept {
                HStack(spacing: 10) {
                    if let onCancel {
                        Button("decline", action: onCancel)
                            .buttonStyle(HQCompactButtonStyle(fills: true))
                            .accessibilityHint("refuses the invite from \(friend.username)")
                    }
                    Button("accept", action: onAccept)
                        .buttonStyle(HQCompactButtonStyle(look: .primary, fills: true))
                        .accessibilityHint("accepts the invite from \(friend.username)")
                }
            }
        }
        .frame(minHeight: HQMetric.row - 12)
    }

    /// Avatar, name and the line under it.
    private var summary: some View {
        HStack(spacing: 12) {
            HQAvatar(name: friend.username, size: 48,
                     glow: HQColor.purple, isOnline: friend.isOnline, flat: true)

            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 6) {
                    Text(friend.username)
                        .font(HQFont.ui(17, weight: .semibold))
                        .foregroundColor(HQColor.textPrimary)
                        .lineLimit(1)
                    if Deployment.isHelper(friend.peerID) {
                        HelperAIMark()
                    }
                    if style == .contact {
                        // ID stamp: the same at-a-glance identity check the
                        // search rows show, so a contact is never just a name.
                        // A conversation row spends that space on the message.
                        //
                        // The ID, not the key: it is what the graph and the
                        // topics name this person by, it is what a second
                        // contact with the same handle differs in, and it is
                        // short enough to read out loud.
                        Text(friend.peerID.prefix(6))
                            .font(HQFont.mono(12))
                            .foregroundColor(HQColor.textDim)
                    }
                    Spacer(minLength: 4)
                    if style == .conversation, let stamp {
                        Text(stamp)
                            .font(HQFont.mono(12, weight: unreadCount > 0 ? .bold : .regular))
                            .foregroundColor(unreadCount > 0 ? HQColor.green : HQColor.textSecond)
                    }
                }

                // The second line ends in the unread badge, under the time: the
                // row's right edge is one column, and it stops at the gutter.
                HStack(spacing: 8) {
                    if style == .conversation, let preview {
                        Text(preview)
                            .font(HQFont.ui(15, weight: unreadCount > 0 ? .medium : .regular))
                            .foregroundColor(unreadCount > 0 ? HQColor.textPrimary : HQColor.textMuted)
                            .lineLimit(1)
                            .truncationMode(.tail)
                    } else {
                        statusLine
                    }
                    Spacer(minLength: 0)
                    unreadBadge
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    /// The badge only where tapping opens the thread.
    @ViewBuilder
    private var unreadBadge: some View {
        if style == .conversation, unreadCount > 0 {
            Text("\(unreadCount)")
                .font(HQFont.mono(12, weight: .bold))
                .foregroundColor(HQColor.onGreen)
                .padding(.horizontal, 6)
                .frame(minWidth: 22, minHeight: 22)
                .background(HQColor.greenBright)
                .accessibilityLabel("\(unreadCount) unread")
        }
    }

    @ViewBuilder
    private var trailing: some View {
        if friend.inviteStatus == .inviteSent, let onCancel {
            // An invite you sent can be withdrawn.
            Button("withdraw", action: onCancel)
                .buttonStyle(HQCompactButtonStyle())
                .accessibilityLabel("withdraw the invite to \(friend.username)")
        } else if friend.isBlocked, let onUnblock {
            Button("unblock", action: onUnblock)
                .buttonStyle(HQCompactButtonStyle(look: .accent(HQColor.green)))
                .accessibilityLabel("unblock \(friend.username)")
        }
    }

    @ViewBuilder
    private var statusLine: some View {
        switch friend.inviteStatus {
        case .inviteSent:
            Text("invite sent")
                .font(HQFont.mono(13, weight: .medium))
                .foregroundColor(HQColor.warning)
        case .inviteReceived:
            Text("wants to connect")
                .font(HQFont.mono(13, weight: .medium))
                .foregroundColor(HQColor.purpleLight)
        case .accepted:
            // A vanished identity has no presence and no session to describe —
            // it is gone. Showing "offline · setting up" for it was the bug this
            // row had all along: key-change state was visible ONLY after opening
            // the thread, so a contact list could show a perfectly ordinary row
            // for someone who cannot be written to at all.
            if friend.isVanished {
                HStack(spacing: 5) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .font(.system(size: 11))
                    Text("identity gone")
                }
                .font(HQFont.mono(13, weight: .medium))
                .foregroundColor(HQColor.warning)
                .accessibilityLabel("\(friend.username)'s identity no longer exists")
            } else if friend.isBlocked {
                Text("blocked · can't reach you")
                    .font(HQFont.mono(13, weight: .medium))
                    .foregroundColor(HQColor.warning)
            } else {
                HStack(spacing: 5) {
                    Text(friend.isOnline ? "live" : "offline")
                        .foregroundColor(friend.isOnline ? HQColor.green : HQColor.textMuted)
                    if friend.hasSession {
                        Text("· e2e").foregroundColor(HQColor.green)
                    } else if !friend.hasPinnedKey {
                        // The directory ships ids; the key is fetched and checked
                        // against the id separately. Worth distinguishing from
                        // "setting up", which is about the session.
                        Text("· awaiting key").foregroundColor(HQColor.textSecond)
                    } else if friend.isReadyButUnopened {
                        // Not "setting up": the key is pinned, the topics are subscribed, and the
                        // session opens when the first message is sent.
                        Text("· ready").foregroundColor(HQColor.textSecond)
                    } else {
                        // Messages on record but no session: one existed and is
                        // gone. Same remedy — the next message re-opens it — but
                        // worth not calling that "ready".
                        Text("· reconnecting").foregroundColor(HQColor.textSecond)
                    }
                }
                .font(HQFont.mono(13, weight: .medium))
            }
        }
    }
}

/// Where a search result already stands relative to you, so an existing
/// contact never shows an add button.
enum ContactRelation {
    /// Not connected in any way — the only state with an add button.
    case none
    /// You already have them; the row says so and offers nothing to tap.
    case added
    /// You invited them and they haven't answered.
    case invited
    /// They invited you — accepting lives in Contacts, not here.
    case awaitingYou
    /// Your own account.
    case you
}

/// A search result for someone who isn't a contact yet. Adding is one tap.
struct UserSearchRow: View {
    let user: UserListItem
    /// How this person already relates to you, which decides whether the row
    /// offers an action or just states the fact.
    var relation: ContactRelation = .none
    var onAdd: () -> Void

    var body: some View {
        HStack(spacing: 12) {
            HQAvatar(name: user.username, size: 48, glow: HQColor.purple)

            VStack(alignment: .leading, spacing: 3) {
                Text("@\(user.username)")
                    .font(HQFont.ui(17, weight: .semibold))
                    .foregroundColor(HQColor.textPrimary)
                    .lineLimit(1)
                Text("id \(user.id.prefix(5))…")
                    .font(HQFont.mono(13))
                    .foregroundColor(HQColor.textSecond)
                    .lineLimit(1)
            }
            .accessibilityElement(children: .combine)

            Spacer(minLength: 8)

            switch relation {
            case .added:
                // The whole point of the tick: you can stop wondering whether
                // you already added them.
                state("added", systemImage: "checkmark", tint: HQColor.green)
                    .accessibilityLabel("already a contact")
            case .invited:
                state("invited", systemImage: "paperplane.fill", tint: HQColor.warning)
            case .awaitingYou:
                state("wants to connect", systemImage: "person.fill.questionmark", tint: HQColor.purpleLight)
            case .you:
                state("you", systemImage: "person.fill", tint: HQColor.textSecond)
            case .none:
                Button(action: onAdd) {
                    HStack(spacing: 7) {
                        Image(systemName: "person.badge.plus").accessibilityHidden(true)
                        Text("add")
                    }
                }
                .buttonStyle(HQCompactButtonStyle(look: .primary))
                .accessibilityLabel("add @\(user.username)")
            }
        }
        .frame(minHeight: HQMetric.row)
    }

    /// Where this person already stands: a fact, drawn flat so it is not
    /// mistaken for the button it replaces.
    private func state(_ text: String, systemImage: String, tint: Color) -> some View {
        HStack(spacing: 6) {
            Image(systemName: systemImage)
                .font(.system(size: 12, weight: .bold))
                .accessibilityHidden(true)
            Text(text)
                .font(HQFont.mono(13, weight: .semibold))
        }
        .foregroundColor(tint)
        .accessibilityElement(children: .combine)
    }
}

/// "AI" beside the helper's name: its replies come from Claude once the user
/// sends it `/ai on`. A mark, not a control; what that shares is explained
/// from the helper's own screen.
struct HelperAIMark: View {
    var body: some View {
        Text("AI")
            .font(HQFont.mono(11, weight: .bold))
            .foregroundColor(HQColor.purpleLight)
            .padding(.horizontal, 5)
            .padding(.vertical, 2)
            .overlay(Rectangle().stroke(HQColor.purpleLight.opacity(0.7), lineWidth: 1))
            .accessibilityLabel("AI assistant")
    }
}

/// What the helper's AI replies share, in the words the helper's `/ai` and
/// the privacy policy use.
struct HelperAISheet: View {
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        VStack(spacing: 0) {
            HQSubScreenHeader(path: "contacts/helper/ai", closes: true) { dismiss() }
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    Text("the helper can answer with AI: Claude Haiku, by Anthropic. it's off until you send /ai on.")
                    Text("when on, only the text you send in this chat goes to Anthropic to write a reply — never your other chats, contacts or keys. the helper keeps the last few messages in memory to follow along; nothing is saved to disk, and /forget clears it. /ai off stops it.")
                    Text("AI replies can be wrong.")
                    Link(destination: Deployment.privacyURL) {
                        HQNavRow(icon: "hand.raised", tint: HQColor.green, title: "privacy policy",
                                 subtitle: "opens in your browser", trailing: .external)
                            .hqCard(padding: 0)
                    }
                }
                .font(HQFont.ui(16))
                .foregroundColor(HQColor.textPrimary)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(HQMetric.gutter)
            }
        }
        .background(HQScreenBackground())
        .sheetSizing()
    }
}

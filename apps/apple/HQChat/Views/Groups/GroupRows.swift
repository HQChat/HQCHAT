// A group's rows in the lists people already use: the chat list, and the
// contacts tab's questions. Drawn with the same pieces as a contact's row, so
// a group reads as one more conversation; its tile glows green where a
// person's glows violet.

import HQChatCore
import SwiftUI

/// Where a group's screens lead. One set for every stack that shows groups.
enum GroupRoute: Hashable {
    /// The form for a new group.
    case new
    case chat(String)
    case detail(String)
    case member(group: String, member: String)
    /// Picking a contact to invite.
    case invite(String)
    /// A member who is a contact: their own screen, and their conversation.
    case contact(String)
    case conversation(String)
}

extension View {
    /// The screens behind `GroupRoute`, pushed on `path`.
    func groupDestinations(path: Binding<NavigationPath>, profileManager: ProfileManager?) -> some View {
        navigationDestination(for: GroupRoute.self) { route in
            let open: (GroupRoute) -> Void = { path.wrappedValue.append($0) }
            switch route {
            case .new:
                NewGroupView { id in
                    // The form gives way to the group it made.
                    if !path.wrappedValue.isEmpty { path.wrappedValue.removeLast() }
                    path.wrappedValue.append(GroupRoute.chat(id))
                }
            case let .chat(id):
                GroupChatView(group: id, open: open)
            case let .detail(id):
                GroupDetailView(group: id, open: open, onGone: { path.wrappedValue = NavigationPath() })
            case let .member(group, member):
                GroupMemberScreen(group: group, member: member, open: open)
            case let .invite(id):
                InviteToGroupView(group: id)
            case let .contact(peer):
                ContactDetailView(peer: peer, onMessage: { open(.conversation(peer)) },
                                  onRemoved: { if !path.wrappedValue.isEmpty { path.wrappedValue.removeLast() } })
            case let .conversation(peer):
                ChatView(peer: peer, profileManager: profileManager)
            }
        }
    }
}

/// A group in the chat list: its name, who wrote last and what, when, and
/// how much is unread.
struct GroupRow: View {
    let group: GroupChat

    private var preview: String? {
        guard let m = group.lastMessage else { return nil }
        var body = m.content
        // A file's message may carry no text: say what it is.
        if body.isEmpty, let file = m.attachment { body = MediaWords.label(file.kind) }
        return GroupWords.preview(sender: group.member(m.peer)?.username, outgoing: m.isOutgoing, body: body)
    }

    /// What a screen reader says after the group's name.
    private var spoken: String {
        if group.left { return "you left this group" }
        var parts: [String] = []
        if group.unread > 0 { parts.append("\(group.unread) unread") }
        if let preview { parts.append(preview) }
        if parts.isEmpty { parts.append(GroupWords.members(group.members.count)) }
        return parts.joined(separator: ", ")
    }

    var body: some View {
        HStack(spacing: 12) {
            HQAvatar(name: group.title, size: 48, glow: HQColor.green, flat: true)
                .opacity(group.left ? 0.5 : 1)

            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 6) {
                    Text(group.title)
                        .font(HQFont.ui(17, weight: .semibold))
                        .foregroundColor(group.left ? HQColor.textMuted : HQColor.textPrimary)
                        .lineLimit(1)
                    Spacer(minLength: 4)
                    if let stamp = HQStamp.compact(group.lastMessage?.timestamp) {
                        Text(stamp)
                            .font(HQFont.mono(12, weight: group.unread > 0 ? .bold : .regular))
                            .foregroundColor(group.unread > 0 ? HQColor.green : HQColor.textSecond)
                    }
                }
                HStack(spacing: 8) {
                    if let preview, !group.left {
                        Text(preview)
                            .font(HQFont.ui(15, weight: group.unread > 0 ? .medium : .regular))
                            .foregroundColor(group.unread > 0 ? HQColor.textPrimary : HQColor.textMuted)
                            .lineLimit(1)
                            .truncationMode(.tail)
                    } else {
                        Text(GroupWords.status(members: group.members.count, left: group.left, frozen: group.frozen))
                            .font(HQFont.mono(13, weight: .medium))
                            .foregroundColor(group.left ? HQColor.textSecond : HQColor.green)
                            .lineLimit(1)
                    }
                    Spacer(minLength: 0)
                    if group.unread > 0 {
                        Text("\(group.unread)")
                            .font(HQFont.mono(12, weight: .bold))
                            .foregroundColor(HQColor.onGreen)
                            .padding(.horizontal, 6)
                            .frame(minWidth: 22, minHeight: 22)
                            .background(HQColor.greenBright)
                            .accessibilityLabel("\(group.unread) unread")
                    }
                }
            }
        }
        .frame(maxWidth: .infinity, minHeight: HQMetric.row - 12, alignment: .leading)
        .accessibilityElement(children: .combine)
        .accessibilityLabel("group \(group.title)")
        .accessibilityValue(spoken)
    }
}

/// An invitation to a group, in the contacts tab: who asks, how many are in
/// it, and the two answers. Its name is sealed for members, so there is none
/// to show before joining.
struct GroupInviteRow: View {
    let invite: GroupInviteView
    let onJoin: () -> Void
    let onDecline: () -> Void
    /// An answer is on its way to the server: the row says so in place of its two answers.
    var working = false

    private var from: String { invite.fromUsername ?? String(invite.from.prefix(8)) }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 12) {
                HQAvatar(name: from, size: 48, glow: HQColor.green, flat: true)
                VStack(alignment: .leading, spacing: 3) {
                    Text("\(from)'s group")
                        .font(HQFont.ui(17, weight: .semibold))
                        .foregroundColor(HQColor.textPrimary)
                        .lineLimit(1)
                    Text("invites you · \(GroupWords.members(Int(invite.members)))")
                        .font(HQFont.mono(13, weight: .medium))
                        .foregroundColor(HQColor.green)
                        .lineLimit(1)
                }
                Spacer(minLength: 0)
            }
            if working {
                HQWorking()
            } else {
                HStack(spacing: 10) {
                    Button("decline", action: onDecline)
                        .buttonStyle(HQCompactButtonStyle(fills: true))
                        .accessibilityHint("refuses \(from)'s invitation to a group")
                    Button("join", action: onJoin)
                        .buttonStyle(HQCompactButtonStyle(look: .primary, fills: true))
                        .accessibilityHint("joins \(from)'s group")
                }
            }
        }
        .frame(minHeight: HQMetric.row - 12)
    }
}

/// A person in a list of a group's screens: their tile, their name, one line
/// about them, and whatever the list puts at the end.
struct GroupPersonRow<Trailing: View>: View {
    let name: String
    let detail: String
    var detailTint: Color = HQColor.textSecond
    @ViewBuilder var trailing: () -> Trailing

    var body: some View {
        HStack(spacing: 12) {
            HQAvatar(name: name, size: 38, glow: HQColor.purple, flat: true)
            VStack(alignment: .leading, spacing: 2) {
                Text(name)
                    .font(HQFont.ui(16, weight: .semibold))
                    .foregroundColor(HQColor.textPrimary)
                    .lineLimit(1)
                Text(detail)
                    .font(HQFont.mono(12.5, weight: .medium))
                    .foregroundColor(detailTint)
                    .lineLimit(1)
                    .minimumScaleFactor(0.85)
            }
            Spacer(minLength: 0)
            trailing()
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 9)
        .frame(minHeight: HQMetric.row)
        .contentShape(Rectangle())
    }
}

enum HQStamp {
    /// Compact arrival stamp: a time today, a weekday this week, else a date.
    static func compact(_ date: Date?) -> String? {
        guard let date else { return nil }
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
}

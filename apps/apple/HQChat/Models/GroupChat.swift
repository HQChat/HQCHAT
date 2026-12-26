import Foundation
import HQChatCore

/// A group as the screens show it: what the core holds of it, plus its newest
/// message for the chat list. The core decides who is in it; this is only
/// what to draw.
struct GroupChat: Identifiable, Equatable {
    var id: String
    /// Its name; nil until the first roster arrives.
    var name: String?
    /// Its admin's id; nil until the first roster arrives.
    var admin: String?
    var members: [GroupMemberView]
    /// Invited and not answered yet; only the admin's core holds these.
    var invited: [GroupInviteeView] = []
    /// Received messages not read yet.
    var unread = 0
    /// This user left it or was taken out: the history is kept, read-only.
    var left = false
    /// Its admin's account is gone: nobody can be added or removed.
    var frozen = false
    /// The newest message, whoever wrote it, for the chat list.
    var lastMessage: ChatMessage?

    var title: String { GroupWords.title(name) }

    var iAmAdmin: Bool { !left && members.contains { $0.me && $0.id == admin } }

    /// This user blocked the admin: the admin's changes stop reaching them.
    var adminIsBlocked: Bool { members.contains { $0.id == admin && $0.blocked && !$0.me } }

    /// Invitations, removals and the hand-over are possible at all.
    var canChange: Bool { iAmAdmin && !frozen }

    func member(_ id: String) -> GroupMemberView? { members.first { $0.id == id } }

    /// What to call a member: their username, or the start of their id.
    func name(of id: String) -> String { GroupChat.name(member(id), id: id) }

    static func name(_ member: GroupMemberView?, id: String) -> String {
        if let name = member?.username, !name.isEmpty { return name }
        return String(id.prefix(8))
    }
}

extension GroupChat {
    init(_ g: GroupView, lastMessage: ChatMessage?) {
        self.init(id: g.id, name: g.name, admin: g.admin, members: g.members, invited: g.invited,
                  unread: Int(g.unread), left: g.left, frozen: g.frozen, lastMessage: lastMessage)
    }
}

extension Contact {
    /// A group's member who is not a contact, in the shape the screens made
    /// for a contact take (the safety number, a report, a file's opt-in).
    /// They have no conversation, no presence and no session of their own.
    init(member m: GroupMemberView) {
        self.init(peerID: m.id, username: GroupChat.name(m, id: m.id), inviteStatus: .accepted,
                  hasPinnedKey: true, isKeyVerified: m.verified,
                  blockedAt: m.blocked ? .distantPast : nil,
                  mediaAllowed: Set(m.mediaAllowed))
    }
}

import Foundation

/// What is said before something is done to a contact, the same wherever it is asked.
enum ContactWords {
    static func block(_ name: String) -> String {
        "Block \(name)? They can't message you, see you online or add you again. "
            + "Your conversation stays on this device, read-only, and you can unblock them later."
    }
}

/// What a group's screens say, as words only: no state, no types of the
/// core's.
enum GroupWords {
    /// What a group is called; one with no name held here is still called something.
    static func title(_ name: String?) -> String {
        let trimmed = name?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return trimmed.isEmpty ? "group" : trimmed
    }

    /// The chat list's line under a group: who wrote the last message, and it.
    static func preview(sender: String?, outgoing: Bool, body: String) -> String {
        let line = body.replacingOccurrences(of: "\n", with: " ")
        if outgoing { return "you: \(line)" }
        guard let sender, !sender.isEmpty else { return line }
        return "\(sender): \(line)"
    }

    static func members(_ count: Int) -> String {
        count == 1 ? "1 member" : "\(count) members"
    }

    /// The line under a group's name, where a contact's says `live · e2e`.
    static func status(members count: Int, left: Bool, frozen: Bool) -> String {
        if left { return "you left this group" }
        return "\(members(count)) · e2e" + (frozen ? " · no admin" : "")
    }

    /// One line for a message sealed for several people; nil when it was
    /// sealed for nobody.
    static func delivery(delivered: Int, recipients: Int) -> String? {
        guard recipients > 0 else { return nil }
        return "delivered to \(min(max(delivered, 0), recipients)) of \(recipients)"
    }

    /// Messages the broker dropped before they reached this device.
    static func missed(_ count: Int, from name: String) -> String {
        "\(count) \(count == 1 ? "message" : "messages") from @\(name) never arrived"
    }

    /// A group's name as a path for the prompt header: `weekend-hike`.
    static func path(_ name: String?) -> String {
        var out = ""
        for scalar in title(name).lowercased().unicodeScalars {
            if out.count == 24 { break }
            switch scalar {
            case "a"..."z", "0"..."9", "_", ".": out.unicodeScalars.append(scalar)
            case " ", "-": if !out.isEmpty, !out.hasSuffix("-") { out.append("-") }
            default: break
            }
        }
        while out.hasSuffix("-") { out.removeLast() }
        return out.isEmpty ? "group" : out
    }

    /// The server's codes that are about a group. Its screens say these
    /// under the list that was acted on, not in an alert; the words are the
    /// core's, read where the refusal is made.
    static let refusals: Set<String> = [
        "GROUP_FULL", "GROUP_LIMIT", "NOT_ADMIN", "STALE_VERSION", "GROUP_FROZEN", "ALREADY_MEMBER",
        "NOT_FRIENDS", "NO_INVITATION", "NO_SUCH_MEMBER", "NOT_FOUND",
    ]

    /// What a new group's screen says when some of its first invitations did
    /// not go: how many, why (the first refusal, in the words the person
    /// would have read), and where to ask again.
    static func notInvited(_ failed: Int, of count: Int, why: String) -> String {
        let which = count == 1 ? "the invitation didn't go" : "\(failed) of \(count) invitations didn't go"
        var reason = why.lowercased()
        while reason.hasSuffix(".") { reason.removeLast() }
        return "\(which): \(reason). invite them again from the group's page."
    }
}

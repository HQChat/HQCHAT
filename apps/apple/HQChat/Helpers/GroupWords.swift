import Foundation

/// What a group's screens say, as words only: no state, no types of the
/// core's. The refusals are the Kotlin apps' too (`AppError.kt`).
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

    /// The server's refusal of a group action, in the app's words; nil for a
    /// code that is not about groups.
    static func refusal(_ code: String) -> String? {
        switch code {
        case "GROUP_FULL": return "This group is full."
        case "GROUP_LIMIT": return "You're in as many groups as an account can be."
        case "NOT_ADMIN": return "Only the group's admin can do that."
        case "STALE_VERSION": return "The group just changed. Try again."
        case "GROUP_FROZEN": return "This group has no admin any more, so it can't change."
        case "ALREADY_MEMBER": return "They're already in the group."
        case "NOT_FRIENDS": return "Only a contact of yours can be invited."
        case "NO_INVITATION": return "That invitation is no longer there."
        case "NO_SUCH_MEMBER": return "They're not in the group any more."
        case "NOT_FOUND": return "That group is no longer there."
        default: return nil
        }
    }
}

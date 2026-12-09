// The team's announcement to everyone, from the site's feed
// (`https://hqchat.app/announcement.json`, written in the site's editor; see
// docs/runbooks/announcements.md). Foundation only, so the pure tests compile it.

import Foundation

/// One announcement, as the feed's version 1 publishes it. `text` is plain
/// text: it is drawn as text, never as markup or links.
struct Announcement: Equatable, Decodable, Sendable {
    let id: String
    let text: String
    let publishedAt: String

    /// The feed's longest text; a longer one is not what the site publishes.
    static let maxLength = 2000

    /// The announcement in a feed, or nil when there is none, the feed is not
    /// version 1, or anything in it is not what the site writes.
    static func parse(_ data: Data) -> Announcement? {
        struct Feed: Decodable {
            let version: Int
            let announcement: Announcement?
        }
        guard let feed = try? JSONDecoder().decode(Feed.self, from: data), feed.version == 1,
              let a = feed.announcement else { return nil }
        let text = a.text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty, text.count <= maxLength,
              !a.id.isEmpty, a.id.count <= 64,
              a.id.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-" || $0 == "_") })
        else { return nil }
        return Announcement(id: a.id, text: text, publishedAt: a.publishedAt)
    }
}

/// The announcement ids this device dismissed: each one shows until then.
/// Only the newest few are kept, since the feed holds one at a time.
struct AnnouncementDismissals {
    static let key = "dismissedAnnouncements"
    static let kept = 20

    let defaults: UserDefaults

    func isDismissed(_ id: String) -> Bool {
        (defaults.stringArray(forKey: Self.key) ?? []).contains(id)
    }

    func dismiss(_ id: String) {
        var ids = (defaults.stringArray(forKey: Self.key) ?? []).filter { $0 != id }
        ids.append(id)
        defaults.set(Array(ids.suffix(Self.kept)), forKey: Self.key)
    }
}

// The announcement feed (Helpers/Announcement.swift): the app takes only what
// the site's version-1 feed publishes, and a dismissed id stays dismissed.
// The format is the site's (apps/site/test/announcement.test.mjs).

import Foundation

func feed(_ json: String) -> Announcement? { Announcement.parse(Data(json.utf8)) }

// ── What the site publishes ──────────────────────────────────────────────────

let published = feed("""
{"version":1,"announcement":{"id":"Ab3_x-9QrstUvWxY","text":"HQChat upgrades on Monday.\\n\\nUpdate the app.","publishedAt":"2026-12-07T08:00:00.000Z"}}
""")
check(published?.id == "Ab3_x-9QrstUvWxY", "the id is read as published")
check(published?.text == "HQChat upgrades on Monday.\n\nUpdate the app.", "the text keeps its line breaks")
check(published?.publishedAt == "2026-12-07T08:00:00.000Z", "the time is kept")

check(feed(#"{"version":1,"announcement":null}"#) == nil, "no announcement is nothing to show")
check(feed(#"{"version":1,"announcement":{"id":"a","text":"  hi \n","publishedAt":"x"}}"#)?.text == "hi",
      "surrounding whitespace is trimmed")

// ── What it does not ─────────────────────────────────────────────────────────

check(feed(#"{"version":2,"announcement":{"id":"a","text":"hi","publishedAt":"x"}}"#) == nil,
      "a version this build does not know is ignored, not guessed at")
check(feed(#"{"announcement":{"id":"a","text":"hi","publishedAt":"x"}}"#) == nil, "no version, no announcement")
check(feed("<html>404</html>") == nil, "a page that is not the feed is ignored")
check(feed("") == nil, "an empty answer is ignored")
check(feed(#"{"version":1,"announcement":{"id":"a","text":"   ","publishedAt":"x"}}"#) == nil, "blank text is ignored")
check(feed(#"{"version":1,"announcement":{"id":"","text":"hi","publishedAt":"x"}}"#) == nil, "an empty id is ignored")
check(feed(#"{"version":1,"announcement":{"id":"../x","text":"hi","publishedAt":"x"}}"#) == nil,
      "an id with characters the site never writes is ignored")
check(feed(#"{"version":1,"announcement":{"id":"a","publishedAt":"x"}}"#) == nil, "a missing text is ignored")
let long = String(repeating: "x", count: Announcement.maxLength + 1)
check(feed(#"{"version":1,"announcement":{"id":"a","text":"\#(long)","publishedAt":"x"}}"#) == nil,
      "a text longer than the site allows is ignored")
let longest = String(repeating: "x", count: Announcement.maxLength)
check(feed(#"{"version":1,"announcement":{"id":"a","text":"\#(longest)","publishedAt":"x"}}"#) != nil,
      "the longest text the site allows is shown")

// ── Dismissals ───────────────────────────────────────────────────────────────

let suite = "announcement-tests-\(UUID().uuidString)"
let defaults = UserDefaults(suiteName: suite)!
let dismissals = AnnouncementDismissals(defaults: defaults)
check(!dismissals.isDismissed("one"), "nothing is dismissed at first")
dismissals.dismiss("one")
check(dismissals.isDismissed("one"), "a dismissed id stays dismissed")
check(!dismissals.isDismissed("two"), "a new id shows again")
for i in 0..<(AnnouncementDismissals.kept + 5) { dismissals.dismiss("id\(i)") }
let kept = defaults.stringArray(forKey: AnnouncementDismissals.key) ?? []
check(kept.count == AnnouncementDismissals.kept, "only the newest few are kept")
check(dismissals.isDismissed("id\(AnnouncementDismissals.kept + 4)"), "the newest is among them")
dismissals.dismiss("id\(AnnouncementDismissals.kept + 4)")
check((defaults.stringArray(forKey: AnnouncementDismissals.key) ?? []).count == AnnouncementDismissals.kept,
      "dismissing twice keeps one entry")
UserDefaults.standard.removePersistentDomain(forName: suite)

finish()

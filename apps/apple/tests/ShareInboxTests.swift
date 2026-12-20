import Foundation

// The share inbox (HQChat Share/ShareInbox.swift): what the share extension
// leaves for the app. The app must never see half a share, must not keep a
// share forever, and must drop anything that is not a photo or a video.

let fm = FileManager.default
let root = fm.temporaryDirectory.appendingPathComponent("share-inbox-\(UUID().uuidString)", isDirectory: true)
defer { try? fm.removeItem(at: root) }

func write(_ name: String, in dir: URL) {
    fm.createFile(atPath: dir.appendingPathComponent(name).path, contents: Data([0xFF, 0xD8]))
}

check(ShareInbox.pending(in: root).isEmpty, "no inbox yet means nothing waiting")

// A share still being copied is hidden.
let first = try! ShareInbox.begin(in: root)
write("1.jpeg", in: first)
write("0.heic", in: first)
write("10.png", in: first)
check(ShareInbox.pending(in: root).isEmpty, "a share is invisible until it is committed")
try! ShareInbox.commit(first)
let batches = ShareInbox.pending(in: root)
check(batches.count == 1, "a committed share is waiting")
check(batches.first?.items.map(\.url.lastPathComponent) == ["0.heic", "1.jpeg", "10.png"],
      "its files keep the order they were shared in")
check(batches.first?.items.allSatisfy { $0.kind == .photo } == true, "jpeg, heic and png are photos")

// Kinds by extension.
check(ShareInbox.kind(of: URL(fileURLWithPath: "/x/0.mov")) == .video, "mov is a video")
check(ShareInbox.kind(of: URL(fileURLWithPath: "/x/0.mp4")) == .video, "mp4 is a video")
check(ShareInbox.kind(of: URL(fileURLWithPath: "/x/0.pdf")) == nil, "a pdf is neither")

// A share with nothing usable is deleted, not shown.
let junk = try! ShareInbox.begin(in: root)
write("0.pdf", in: junk)
try! ShareInbox.commit(junk)
check(ShareInbox.pending(in: root).count == 1, "a share with no photo or video is not offered")
check((try? fm.contentsOfDirectory(atPath: root.path).count) == 1, "…and is deleted")

// Oldest first, and a day is the limit.
let later = Date().addingTimeInterval(60)
let second = try! ShareInbox.begin(in: root)
write("0.mov", in: second)
try! ShareInbox.commit(second)
check(ShareInbox.pending(in: root, now: later).map { $0.items.first?.kind } == [.photo, .video],
      "shares are offered oldest first")
let stale = try! ShareInbox.begin(in: root)
write("0.jpeg", in: stale)
check(ShareInbox.pending(in: root, now: Date().addingTimeInterval(ShareInbox.lifetime + 60)).isEmpty,
      "a day later nothing is offered")
check((try? fm.contentsOfDirectory(atPath: root.path).isEmpty) == true,
      "…and every share is deleted, half-written ones too")

// Removing a share.
let third = try! ShareInbox.begin(in: root)
write("0.jpeg", in: third)
try! ShareInbox.commit(third)
if let batch = ShareInbox.pending(in: root).first {
    ShareInbox.remove(batch)
    check(ShareInbox.pending(in: root).isEmpty, "a sent or discarded share is gone")
} else {
    check(false, "the third share was not offered")
}

finish()

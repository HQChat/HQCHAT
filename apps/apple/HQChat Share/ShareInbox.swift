import Foundation
import UniformTypeIdentifiers

/// Photos and videos handed in from the system share sheet, waiting in the
/// app group's container for the app to send them. The share extension only
/// copies files here: it gets too little memory to prepare them, and the
/// friend list never leaves the app. The app asks who gets them, prepares
/// them as it does a pick from its own picker, and deletes them.
///
/// Shared by the extension and the iOS app: one directory per share, written
/// under a hidden name and renamed when every file is in, so the app never
/// sees half a share.
enum ShareInbox {
    static let appGroup = "group.martin.rougeron.DissQus"
    /// As the extension's activation rule allows.
    static let maxPhotos = 10
    static let maxVideos = 1
    /// Larger files are refused before they are copied.
    static let maxFileBytes: Int64 = 1 << 30
    /// A share nobody sent is deleted after a day.
    static let lifetime: TimeInterval = 24 * 60 * 60

    enum Kind: Equatable {
        case photo, video
    }

    struct Item: Equatable {
        let url: URL
        let kind: Kind
    }

    /// One share: its files, in the order they were shared.
    struct Batch: Identifiable, Equatable {
        let directory: URL
        let items: [Item]
        let created: Date
        var id: String { directory.lastPathComponent }
    }

    static var root: URL? {
        FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: appGroup)?
            .appendingPathComponent("ShareInbox", isDirectory: true)
    }

    /// A photo or a video, by its file name's extension; nil for anything else.
    static func kind(of url: URL) -> Kind? {
        guard let type = UTType(filenameExtension: url.pathExtension) else { return nil }
        if type.conforms(to: .movie) { return .video }
        if type.conforms(to: .image) { return .photo }
        return nil
    }

    /// Starts a share: a hidden directory the files are copied into.
    static func begin(in root: URL? = root) throws -> URL {
        guard let root else { throw CocoaError(.fileNoSuchFile) }
        let dir = root.appendingPathComponent(".incoming-\(UUID().uuidString)", isDirectory: true)
        // Each file is written complete-protected (as the extension's
        // default-data-protection entitlement makes it anyway).
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }

    /// Makes a started share visible to the app.
    static func commit(_ incoming: URL) throws {
        let name = incoming.lastPathComponent.replacingOccurrences(of: ".incoming-", with: "")
        try FileManager.default.moveItem(at: incoming, to: incoming.deletingLastPathComponent()
            .appendingPathComponent(name, isDirectory: true))
    }

    /// The shares waiting, oldest first. Deletes what has outlived `lifetime`,
    /// half-written shares among them, and shares with nothing usable in them.
    static func pending(in root: URL? = root, now: Date = Date()) -> [Batch] {
        guard let root, let dirs = try? FileManager.default.contentsOfDirectory(
            at: root, includingPropertiesForKeys: [.creationDateKey], options: [])
        else { return [] }
        var batches: [Batch] = []
        for dir in dirs {
            let created = (try? dir.resourceValues(forKeys: [.creationDateKey]).creationDate) ?? .distantPast
            if now.timeIntervalSince(created) > lifetime {
                try? FileManager.default.removeItem(at: dir)
                continue
            }
            if dir.lastPathComponent.hasPrefix(".") { continue }
            let files = ((try? FileManager.default.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil)) ?? [])
                .sorted { $0.lastPathComponent.localizedStandardCompare($1.lastPathComponent) == .orderedAscending }
            let items = files.compactMap { url in kind(of: url).map { Item(url: url, kind: $0) } }
            if items.isEmpty {
                try? FileManager.default.removeItem(at: dir)
                continue
            }
            batches.append(Batch(directory: dir, items: items, created: created))
        }
        return batches.sorted { $0.created < $1.created }
    }

    static func remove(_ batch: Batch) {
        try? FileManager.default.removeItem(at: batch.directory)
    }
}

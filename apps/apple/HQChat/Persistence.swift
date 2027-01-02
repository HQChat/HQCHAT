import CoreGraphics
import CryptoKit
import Foundation
import HQChatCore
import SQLite3
import SwiftData

struct PersistenceController {
    static let shared = PersistenceController()

    /// DEBUG-only demo mode: launch with env `DEMO_MODE=1` to run against an
    /// in-memory store seeded with sample profiles, friends and messages, for
    /// screenshots without a server.
    static var isDemo: Bool {
        #if DEBUG
        return ProcessInfo.processInfo.environment["DEMO_MODE"] == "1"
        #else
        return false
        #endif
    }

    let container: ModelContainer
    
    init() {
        // The 3.1.1 models stay in the schema until Migration/ goes: the move
        // reads and deletes their rows.
        let schema = Schema([Profile.self, Friend.self, Message.self, PendingFrame.self])
        let config = ModelConfiguration(schema: schema, isStoredInMemoryOnly: Self.isDemo)
        if !Self.isDemo {
            Self.compactIfAsked(config.url)
        }

        do {
            container = try ModelContainer(for: schema, configurations: [config])
            if !Self.isDemo {
                Self.openedStoreURL = config.url
                Self.protectStoreFiles(config.url)
            }
            // Encrypt the store at rest. iOS supports per-file Data Protection
            // (applied below). macOS has no FileProtectionType equivalent, so on
            // the Mac the store relies on FileVault for at-rest encryption — but
            // the identity seed/secret key are never written to this store
            // regardless (they live in the Keychain; see H1), so a readable store
            // does not expose key material.
            if Self.isDemo {
                Self.seedDemoData(into: container)
            }
        } catch {
            fatalError("""
            Failed to create ModelContainer: \(error)
            
            This error usually occurs when the database schema has changed.
            The app will attempt to migrate automatically, but if this persists:
            
            1. Delete the app and reinstall (this will clear all data)
            2. Or manually delete the database file at:
               ~/Library/Containers/app.hqchat.HQChat/Data/Library/Application Support/default.store
            
            Note: All profiles, friends, and messages will be lost if you delete the database.
            """)
        }
    }

    // MARK: - The store's files

    /// The on-disk store this process opened; nil in demo mode and in tests,
    /// whose containers are their own.
    private static var openedStoreURL: URL?

    /// The store's file and its WAL/SHM sidecars.
    private static func storeFiles(_ url: URL) -> [URL] {
        [url, URL(fileURLWithPath: url.path + "-wal"), URL(fileURLWithPath: url.path + "-shm")]
    }

    /// Out of iCloud and Finder backups, and (on iOS) encrypted at rest. It
    /// holds the profile list, and for a profile not yet moved to the core,
    /// 3.1.1 rows with the conversation topics that grant access to them.
    /// None of it is any use elsewhere: the keys it goes with never leave
    /// this device. Applied to the files that exist, so it runs at launch and
    /// again after the store is written for the move.
    static func protectStoreFiles(_ url: URL) {
        for var file in storeFiles(url) where FileManager.default.fileExists(atPath: file.path) {
            var values = URLResourceValues()
            values.isExcludedFromBackup = true
            do {
                try file.setResourceValues(values)
            } catch {
                Log.storage.warning("[Persistence] ⚠️ Could not exclude \(file.lastPathComponent) from backups: \(String(describing: error))")
            }
        }
        #if os(iOS)
        applyFileProtection(to: url)
        #endif
    }

    /// Asks for the store to be compacted at the next launch: SQLite leaves a
    /// deleted row's bytes in free pages and in the WAL, and the 3.1.1 rows
    /// held topic ids. Called once those rows are deleted.
    static func storeNeedsCompacting() {
        guard let url = openedStoreURL else { return }
        protectStoreFiles(url)
        let marker = compactMarker(url)
        if !FileManager.default.createFile(atPath: marker.path, contents: Data()) {
            Log.storage.warning("[Persistence] ⚠️ Could not ask for the store to be compacted")
        }
    }

    private static func compactMarker(_ url: URL) -> URL {
        URL(fileURLWithPath: url.path + ".compact")
    }

    /// Runs the compaction `storeNeedsCompacting` asked for, before anything
    /// opens the store. The marker stays when it fails, so the next launch
    /// tries again.
    private static func compactIfAsked(_ url: URL) {
        let marker = compactMarker(url)
        guard FileManager.default.fileExists(atPath: marker.path) else { return }
        guard compactStore(at: url) else { return }
        do {
            try FileManager.default.removeItem(at: marker)
        } catch {
            Log.storage.warning("[Persistence] ⚠️ Could not clear the compaction request: \(String(describing: error))")
        }
    }

    /// Rewrites the store with nothing in it but live rows: the WAL is folded
    /// in and truncated, then VACUUM rebuilds the file, then the WAL is
    /// truncated again. Nothing else may have the store open.
    static func compactStore(at url: URL) -> Bool {
        var db: OpaquePointer?
        defer { sqlite3_close(db) }
        guard sqlite3_open_v2(url.path, &db, SQLITE_OPEN_READWRITE, nil) == SQLITE_OK, let db else {
            Log.storage.error("[Persistence] ❌ Could not open the store to compact it")
            return false
        }
        // A container that was just released can hold the file a moment longer.
        sqlite3_busy_timeout(db, 2_000)
        for sql in ["PRAGMA wal_checkpoint(TRUNCATE)", "VACUUM", "PRAGMA wal_checkpoint(TRUNCATE)"] {
            guard sqlite3_exec(db, sql, nil, nil, nil) == SQLITE_OK else {
                Log.storage.error("[Persistence] ❌ Compacting the store failed at \(sql): \(String(cString: sqlite3_errmsg(db)))")
                return false
            }
        }
        Log.storage.info("[Persistence] 🧹 store compacted")
        return true
    }

    #if os(iOS)
    /// Encrypt the SwiftData store at rest. `.completeUnlessOpen` keeps the
    /// file encrypted whenever the device is locked, but lets an already-open
    /// store keep working in the background (so we don't lose writes while
    /// handling messages). Applies to the SQLite file and its WAL/SHM sidecars.
    static func applyFileProtection(to url: URL) {
        let fm = FileManager.default
        let paths = [url.path, url.path + "-wal", url.path + "-shm"]
        for path in paths where fm.fileExists(atPath: path) {
            do {
                try fm.setAttributes([.protectionKey: FileProtectionType.completeUnlessOpen],
                                     ofItemAtPath: path)
            } catch {
                Log.storage.warning("[Persistence] ⚠️ Could not set file protection on \(String(describing: path)): \(String(describing: error))")
            }
        }
    }
    #endif

    /// The demo profile, so the profile chrome has something to show.
    static func seedDemoData(into container: ModelContainer) {
        let context = ModelContext(container)
        let profile = Profile(username: "alexrivera", publicKeyHex: "")
        profile.clientID = String(repeating: "a1", count: 32)
        profile.isActive = true
        context.insert(profile)
        try? context.save()
    }

    /// A believable conversation set, served by a store with no engine.
    @MainActor
    static func demoStore() -> ChatStore {
        func id(_ name: String) -> String {
            SHA256.hash(data: Data(name.utf8)).map { String(format: "%02x", $0) }.joined()
        }
        let sarah = id("sarah_k")
        let now = Date()
        let convo: [(String, Bool, TimeInterval, ChatMessage.DeliveryStatus)] = [
            ("Hey! Did the post-quantum keys sync ok?", false, -3600, .sent),
            ("Yep — handshake went through, fully encrypted 🔒", true, -3500, .delivered),
            ("Nice. Calling you in a bit to test voice", false, -3400, .sent),
            ("Standing by 👍", true, -3300, .delivered),
            ("Sent you the build too", true, -120, .queued),
        ]
        let messages = convo.map { text, outgoing, offset, status in
            ChatMessage(id: UUID().uuidString, peer: sarah, isOutgoing: outgoing, content: text,
                        timestamp: now.addingTimeInterval(offset), deliveryStatus: status)
        }
        func friend(_ name: String, online: Bool, secure: Bool) -> Contact {
            Contact(peerID: id(name), username: name, inviteStatus: .accepted, isOnline: online,
                    hasSession: secure, hasPinnedKey: true,
                    lastMessage: name == "sarah_k" ? messages.last : nil)
        }
        let contacts = [
            friend("sarah_k", online: true, secure: true),
            friend("mike99", online: true, secure: true),
            friend("elena.m", online: false, secure: true),
            friend("tom_dev", online: false, secure: false),
            Contact(peerID: id("jordan"), username: "jordan", inviteStatus: .inviteReceived),
        ]
        let me = id("alexrivera")
        // Groups show in the demo only when asked for (`DEMO_GROUPS=1`): the
        // store screenshots are taken without them.
        var groups: [GroupChat] = []
        var groupTalk: [String: [ChatMessage]] = [:]
        var groupInvites: [GroupInviteView] = []
        if ProcessInfo.processInfo.environment["DEMO_GROUPS"] == "1" {
            func member(_ name: String, friend: Bool = false, verified: Bool = false) -> GroupMemberView {
                GroupMemberView(id: id(name), username: name, me: name == "alexrivera", friend: friend, verified: verified)
            }
            let hike = id("group:hike"), flat = id("group:flat"), books = id("group:books")
            func said(_ who: String, _ text: String, _ offset: TimeInterval, in group: String,
                      missed: Int = 0, reached: Int = 0) -> ChatMessage {
                ChatMessage(id: UUID().uuidString, peer: id(who), isOutgoing: who == "alexrivera", content: text,
                            timestamp: now.addingTimeInterval(offset), deliveryStatus: .sent,
                            group: group, missed: missed, delivered: reached, recipients: who == "alexrivera" ? 4 : 0)
            }
            let hikeTalk = [
                said("sarah_k", "is saturday still on?", -4000, in: hike),
                said("pavel_k", "yes. 8:30 at the car park", -3800, in: hike),
                said("mike99", "bring the small stove", -900, in: hike, missed: 2),
                said("alexrivera", "i can drive two people", -600, in: hike, reached: 3),
            ]
            let flatTalk = [said("alexrivera", "paid, thanks", -90000, in: flat, reached: 2)]
            groupTalk = [hike: hikeTalk, flat: flatTalk, books: []]
            groups = [
                GroupChat(id: hike, name: "Weekend hike", admin: me,
                          members: [member("alexrivera"), member("sarah_k", friend: true, verified: true),
                                    member("mike99", friend: true), member("pavel_k"), member("ana_p")],
                          invited: [GroupInviteeView(id: id("elena.m"), username: "elena.m",
                                                     sentAt: now.addingTimeInterval(-86400).milliseconds)],
                          unread: 3, lastMessage: hikeTalk[2]),
                GroupChat(id: flat, name: "Flat 4b", admin: id("sarah_k"),
                          members: [member("alexrivera"), member("sarah_k", friend: true, verified: true),
                                    member("tom_dev", friend: true)],
                          lastMessage: flatTalk.last),
                GroupChat(id: books, name: "Book club", admin: id("mike99"),
                          members: [member("mike99", friend: true)], left: true),
            ]
            groupInvites = [GroupInviteView(group: id("group:climb"), from: id("mike99"), fromUsername: "mike99",
                                            members: 8, sentAt: now.addingTimeInterval(-300).milliseconds)]
        }
        // DEMO_NOTICE=1: a group whose first invitations did not all go;
        // DEMO_LOCKED=1: keys whose unlock was refused.
        let env = ProcessInfo.processInfo.environment
        let notices = env["DEMO_NOTICE"] == "1"
            ? [id("group:hike"): GroupWords.notInvited(1, of: 2, why: ChatStore.groupFull)] : [:]
        let store = ChatStore(demo: contacts, conversations: [sarah: messages], myID: me,
                              groups: groups, groupConversations: groupTalk, groupInvites: groupInvites,
                              groupNotices: notices, locked: env["DEMO_LOCKED"] == "1")
        // A photo from sarah, made here and re-encoded in the media sandbox as
        // a sent one is: it shows behind the opt-in, then opens through the
        // sandbox and the safety engine like any received file.
        Task {
            guard let photo = demoPhoto(), let file = try? await store.mediaService.preparePhoto(photo) else { return }
            store.demoReceive(file, from: sarah, at: now.addingTimeInterval(-60))
        }
        return store
    }

    /// A 960 × 640 lake under a blue sky, in gradients, for demo mode's photo.
    private static func demoPhoto() -> CGImage? {
        let w = 960, h = 640
        guard let ctx = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 0,
                                  space: CGColorSpace(name: CGColorSpace.sRGB)!,
                                  bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue),
              let sky = CGGradient(colorsSpace: CGColorSpace(name: CGColorSpace.sRGB),
                                   colors: [CGColor(red: 0.55, green: 0.78, blue: 0.95, alpha: 1),
                                            CGColor(red: 0.12, green: 0.32, blue: 0.62, alpha: 1)] as CFArray,
                                   locations: [0, 1])
        else { return nil }
        ctx.drawLinearGradient(sky, start: CGPoint(x: 0, y: 0), end: CGPoint(x: 0, y: h), options: [])
        ctx.setFillColor(CGColor(red: 0.95, green: 0.97, blue: 1, alpha: 1))
        ctx.fillEllipse(in: CGRect(x: 640, y: 470, width: 150, height: 60))
        ctx.setFillColor(CGColor(red: 0.16, green: 0.42, blue: 0.24, alpha: 1))
        ctx.fill(CGRect(x: 0, y: 170, width: w, height: 90))
        ctx.setFillColor(CGColor(red: 0.08, green: 0.22, blue: 0.4, alpha: 1))
        ctx.fill(CGRect(x: 0, y: 0, width: w, height: 170))
        return ctx.makeImage()
    }
}

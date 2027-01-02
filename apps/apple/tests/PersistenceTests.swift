// The store and the reset that empties it, against an in-memory SwiftData
// container: a profile's id, the 3.1.1 rows the move leaves to delete, and a
// reset that leaves no row and no core store behind (the account-deletion
// claim). Anything needing the Secure Enclave or a biometric prompt needs a
// signed build on real hardware.

import Foundation
import HQChatCore
import SQLite3
import SwiftData

// ── The fixture ──────────────────────────────────────────────────────────────

@MainActor
func freshContainer() -> ModelContainer {
    let config = ModelConfiguration(isStoredInMemoryOnly: true)
    return try! ModelContainer(for: Profile.self, Friend.self, Message.self, PendingFrame.self, configurations: config)
}

@MainActor
func run() {
    // Never the real Application Support: the reset below deletes the root.
    ChatStore.rootOverride = FileManager.default.temporaryDirectory
        .appendingPathComponent("hqchat-tests-\(UUID().uuidString)", isDirectory: true)
    let container = freshContainer()
    let ctx = container.mainContext

    // ── A profile's id ───────────────────────────────────────────────────────

    let pk = Data((0..<7237).map { UInt8($0 % 251) })
    let legacy = Profile(username: "alice", publicKeyHex: pk.hexString)
    ctx.insert(legacy)
    check(legacy.peerID.count == 64, "a 3.1.1 profile's id is derived from its key until the move")
    legacy.clientID = String(repeating: "ab", count: 32)
    check(legacy.peerID == legacy.clientID, "the core's id wins once known")
    let fresh = Profile(username: "carol", publicKeyHex: "")
    check(fresh.peerID.isEmpty && fresh.publicKey == nil, "a profile made by the core has no 3.1.1 key")
    ctx.insert(fresh)

    // ── The 3.1.1 rows a renewal deletes ─────────────────────────────────────

    let friend = Friend(username: "bob", peerID: String(repeating: "b", count: 64), profile: legacy)
    ctx.insert(friend)
    let msg = Message(timestamp: Date(), isOutgoing: false, friend: friend, profileID: legacy.id)
    ctx.insert(msg)
    ctx.insert(PendingFrame(profileID: legacy.id, topic: "cv/x", raw: Data([1]), seq: 1))
    try? ctx.save()
    check((try? ctx.fetch(FetchDescriptor<Friend>()))?.count == 1, "the 3.1.1 contact is there")

    // The core holding the profile while its 3.1.1 rows are still there is a
    // renewal that died before the purge: the launch's sweep finishes it.
    check(!CoreMigration.hasLeftovers(profileID: legacy.id, context: ctx),
          "rows of a profile with no core identity are not leftovers: it is not renewed yet")
    check(CoreMigration.isNeeded(for: legacy) == LegacyIdentity.exists(profileID: legacy.id),
          "a 3.1.1 profile without a core identity waits for renewal when its key is there")
    let legacyRoot = try! ChatStore.storeDirectory(for: legacy.id)
    try! FileManager.default.createDirectory(at: legacyRoot, withIntermediateDirectories: true)
    try! Data([1]).write(to: legacyRoot.appendingPathComponent("state"))
    check(CoreMigration.hasLeftovers(profileID: legacy.id, context: ctx),
          "a profile the core holds, with 3.1.1 rows still there, has leftovers")
    CoreMigration.sweepLeftovers(profiles: [legacy, fresh], context: ctx)
    check(!CoreMigration.hasLeftovers(profileID: legacy.id, context: ctx), "the sweep deletes them")
    try? FileManager.default.removeItem(at: legacyRoot)
    check((try? ctx.fetch(FetchDescriptor<Friend>()))?.count == 0, "the sweep's purge deletes the 3.1.1 contacts")
    check((try? ctx.fetch(FetchDescriptor<Message>()))?.count == 0, "…their messages")
    check((try? ctx.fetch(FetchDescriptor<PendingFrame>()))?.count == 0, "…and the frames never opened")
    check((try? ctx.fetch(FetchDescriptor<Profile>()))?.count == 2, "but keeps the profile")

    // A core store on disk, for the reset to remove.
    let root = try! ChatStore.storeDirectory(for: fresh.id)
    try! FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    try! Data([1]).write(to: root.appendingPathComponent("state"))
    check(ChatStore.hasIdentity(profileID: fresh.id), "a core store with a state is an identity")

    // ── The reset ────────────────────────────────────────────────────────────
    //
    // This is the App Store account-deletion claim: a row left behind makes it
    // false. The keychain half cannot succeed in an unsigned binary
    // (-25244 / -34018), so `resetAllData` reports false here, but every other
    // step must still run: one failure must not cancel the rest.
    let ok = DataResetService.resetAllData(modelContext: ctx)
    check(!ok, "an unsigned binary cannot clear the keychain, so the reset reports failure")
    check(!ChatStore.hasIdentity(profileID: fresh.id), "after a reset, no core store is left")
    for (name, n) in [
        ("profiles", (try? ctx.fetch(FetchDescriptor<Profile>()))?.count ?? -1),
        ("contacts", (try? ctx.fetch(FetchDescriptor<Friend>()))?.count ?? -1),
        ("messages", (try? ctx.fetch(FetchDescriptor<Message>()))?.count ?? -1),
    ] {
        check(n == 0,
              "after a reset, \(name) is empty (got \(n)) — a step that failed "
              + "earlier must not cancel the database wipe")
    }

    // And again on the emptied store: still reports the keychain failure, still
    // leaves nothing behind.
    _ = DataResetService.resetAllData(modelContext: ctx)
    check((try? ctx.fetch(FetchDescriptor<Profile>()))?.count == 0,
          "a second reset is harmless")

    // ── Deleted rows do not linger in the file ───────────────────────────────
    //
    // SQLite keeps a deleted row's bytes in free pages and in the WAL, and a
    // 3.1.1 row held a conversation topic, which is the permission to read
    // it. The compaction the move asks for must leave none of it in the files.
    let dir = FileManager.default.temporaryDirectory
        .appendingPathComponent("hqchat-store-\(UUID().uuidString)", isDirectory: true)
    try! FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    let storeURL = dir.appendingPathComponent("default.store")
    let secretTopic = "cv/" + String(repeating: "5ec7e7", count: 10)
    do {
        let onDisk = try! ModelContainer(
            for: Profile.self, Friend.self, Message.self, PendingFrame.self,
            configurations: ModelConfiguration(url: storeURL))
        let diskCtx = ModelContext(onDisk)
        let owner = Profile(username: "dave", publicKeyHex: "")
        diskCtx.insert(owner)
        for seq in 0..<50 {
            diskCtx.insert(PendingFrame(profileID: owner.id, topic: secretTopic, raw: Data([1]), seq: seq))
        }
        try! diskCtx.save()
        for row in try! diskCtx.fetch(FetchDescriptor<PendingFrame>()) { diskCtx.delete(row) }
        try! diskCtx.save()
    }
    func residue() -> Bool {
        let needle = Data(secretTopic.utf8)
        return ["", "-wal", "-shm"].contains { suffix in
            (FileManager.default.contents(atPath: storeURL.path + suffix))?.range(of: needle) != nil
        }
    }
    // Without it they are there, which is what this guards against.
    check(residue(), "before compacting, the deleted topic is still in the store's files")
    // SwiftData lets go of the file a moment after its container is gone, so
    // another connection may hold it when the compaction starts: held here
    // for a while on purpose.
    let holding = DispatchSemaphore(value: 0)
    let path = storeURL.path
    DispatchQueue.global().async {
        var other: OpaquePointer?
        let held = sqlite3_open(path, &other) == SQLITE_OK
            && sqlite3_busy_timeout(other, 2_000) == SQLITE_OK
            && sqlite3_exec(other, "BEGIN IMMEDIATE", nil, nil, nil) == SQLITE_OK
        check(held, "another connection holds the store")
        holding.signal()
        usleep(300_000)
        sqlite3_exec(other, "ROLLBACK", nil, nil, nil)
        sqlite3_close(other)
    }
    holding.wait()
    check(PersistenceController.compactStore(at: storeURL), "the store compacts, once whoever holds it lets go")
    check(!residue(), "after compacting, no deleted topic is left in the store's files")
    PersistenceController.protectStoreFiles(storeURL)
    check((try? storeURL.resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup) == true,
          "the store is left out of backups")
    try? FileManager.default.removeItem(at: dir)

    // ── The profile manager ──────────────────────────────────────────────────
    //
    // `createProfile` writes a tier marker and cannot run in an unsigned binary,
    // but everything that reads the store can — and the reads carry the two
    // properties that matter.

    let container2 = freshContainer()
    let ctx2 = container2.mainContext
    let pm = ProfileManager(modelContext: ctx2)

    pm.loadProfiles()
    check(pm.profiles.isEmpty, "a fresh store has no profiles")
    pm.loadActiveProfile()
    check(pm.currentProfile == nil, "…and none is active")

    // Newest first. The profile picker shows them in this order, and a stable
    // sort is what stops it reshuffling under the user between launches.
    let older = Profile(username: "older", publicKeyHex: "")
    older.createdAt = Date(timeIntervalSince1970: 1_000)
    let newer = Profile(username: "newer", publicKeyHex: "")
    newer.createdAt = Date(timeIntervalSince1970: 2_000)
    ctx2.insert(older); ctx2.insert(newer)
    try? ctx2.save()

    pm.loadProfiles()
    check(pm.profiles.count == 2, "both profiles load")
    check(pm.profiles.first?.username == "newer", "newest first, so the picker does not reshuffle")

    // The active profile is the one flagged, and settling it tells the message
    // key store whose unlock policy applies — one place where "the active
    // profile" is decided, and one place that can go stale.
    newer.isActive = true
    try? ctx2.save()
    pm.loadActiveProfile()
    check(pm.currentProfile?.username == "newer", "the flagged profile is the active one")

    newer.isActive = false
    try? ctx2.save()
    pm.loadActiveProfile()
    check(pm.currentProfile == nil, "unflagging it leaves none active, rather than the first row")
}

// What a refusal reads as. The words are the core's, the same on every app:
// never a code, never a status.
@MainActor
func words() {
    func said(_ action: Action, _ status: UInt16, _ code: String) -> String {
        ChatStore.appError(action: action, status: status, code: code).userMessage
    }
    check(said(.invite, 404, "USER_NOT_FOUND") == "No account with that username.", "a code becomes words")
    check(said(.groupAccept, 404, "NOT_FOUND") == "That group is no longer there.", "on a group, a code reads as the group's")
    check(said(.groupInvite, 403, "NOT_FRIENDS") == "Only a contact of yours can be invited.",
          "in a group, NOT_FRIENDS is about who can be invited")
    check(ChatStore.groupFull == "This group is full.", "a full group is said plainly")
    for code in GroupWords.refusals.sorted() {
        let words = said(.groupInvite, 409, code)
        check(!words.isEmpty && words != code && words != AppError.notDone, "\(code) has words of its own")
    }
    for (status, code) in [(400, "INVALID_FIELD"), (400, ""), (429, ""), (500, ""), (503, "INTERNAL")] as [(UInt16, String)] {
        let words = said(.report, status, code)
        check(!words.contains(where: { $0.isNumber || $0 == "_" }),
              "a refusal nobody wrote words for (\(status) \(code)) is never shown as it came: \(words)")
    }
    check(said(.report, 400, "INVALID_FIELD") == AppError.notDone, "the fallback sentence is one sentence, kept in one place")
    check(ChatStore.appError(action: .setUsername, status: 409, code: "USERNAME_TAKEN")
            == .server(code: "USERNAME_TAKEN", message: "That username is already taken. Try another."),
          "the code stays with the words, for the screens that act on it")

    // The sentences the app keeps for itself are the core's.
    check(AppError.network(.cannotConnectToHost).userMessage == failureWords(action: .invite, status: 0, code: ""),
          "an unreachable server is said in the core's words")
    check(ChatStore.appError(action: .invite, status: 0, code: "") == .network(.cannotConnectToHost),
          "…and stays a connection problem, which can be tried again")
    check(AppError.network(.timedOut).userMessage == noAnswerWords(), "no answer is said in the core's words")
    check(ChatStore.locked == .keychain("Unlock Frncaa to do that."), "a refused unlock says what to do")

    // The core's own refusals: its reason is for the log.
    let refusals: [CoreError] = [.Protocol(reason: "bad frame 0x1f"), .Vault(reason: "-25293"), .Store(reason: "EIO")]
    for error in refusals {
        let said = ChatStore.appError(error).userMessage
        check(!said.contains(where: { $0.isNumber }) && !said.contains("EIO"), "the core's reason is not shown: \(said)")
    }
    check(ChatStore.appError(CoreError.Locked) == ChatStore.locked, "the core's locked refusal reads as every other")

    // A lookup: only the server saying so means nobody has that name.
    func answer(_ status: UInt16, _ body: String) -> ChatStore.Lookup {
        ChatStore.lookupAnswer(status: status, body: Data(body.utf8))
    }
    check(answer(200, #"{"username":"mike99","id":"ab"}"#) == .found(UserListItem(username: "mike99", id: "ab")),
          "an account is found")
    check(answer(200, #"{"username":"mike99","id":null}"#) == .notFound, "an answer that names nobody is nobody")
    check(answer(404, #"{"error":"USER_NOT_FOUND"}"#) == .notFound, "the server saying there is none is none")
    check(answer(0, "") == .failed(.network(.cannotConnectToHost)), "an unreachable server is not \"no match\"")
    check(answer(429, #"{"error":"RATE_LIMITED"}"#)
            == .failed(.server(code: "RATE_LIMITED", message: "Too many requests. Wait a moment and try again.")),
          "a refusal is not \"no match\", and says why")
    check(answer(500, "<html>") == .failed(.server(code: nil, message: "The server had a problem. Try again in a moment.")),
          "a server in trouble is not \"no match\"")
    if case .failed = answer(200, "not json") {
        check(true, "an answer that cannot be read is a failure")
    } else {
        check(false, "an answer that cannot be read was taken for an account or for none")
    }
}

// Everything above is @MainActor because SwiftData's mainContext is, and a
// slice's main.swift has no async entry point to await from.
//
// `assumeIsolated`, NOT a Task plus a semaphore: top-level code already runs ON
// the main thread, so blocking it to wait for a @MainActor task is a deadlock —
// the task needs the very thread the semaphore is holding. Verified the hard
// way; that version hung until it was killed.
MainActor.assumeIsolated {
    run()
    words()
}

finish()

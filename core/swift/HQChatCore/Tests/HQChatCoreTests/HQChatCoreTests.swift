// The core through its Swift bindings, driven as the app's shell drives it:
// a KeyVault on CryptoKit's P-256 (the Secure Enclave vault has the same
// shape) and a Store over a dictionary. `swift test` in core/swift/HQChatCore,
// after core/hqchat-ffi/build-apple.sh.

import CryptoKit
import Foundation
import HQChatCore
import XCTest

final class SoftwareVault: KeyVault, @unchecked Sendable {
    private let lock = NSLock()
    private var key: P256.KeyAgreement.PrivateKey?
    private var isLocked = false
    private var secret: Data?

    var locked: Bool {
        get { lock.withLock { isLocked } }
        set { lock.withLock { isLocked = newValue } }
    }

    func create() throws -> Tier {
        lock.withLock {
            if key == nil {
                key = P256.KeyAgreement.PrivateKey()
                secret = SymmetricKey(size: .bits256).withUnsafeBytes { Data($0) }
            }
        }
        return .software
    }

    func devicePublicKey() throws -> Data {
        guard let key = lock.withLock({ key }) else { throw VaultError.Missing }
        return key.publicKey.x963Representation
    }

    func agree(ephemeralPublic: Data) throws -> Data {
        guard let key = lock.withLock({ key }) else { throw VaultError.Missing }
        if locked { throw VaultError.Locked }
        let peer = try P256.KeyAgreement.PublicKey(x963Representation: ephemeralPublic)
        let shared = try key.sharedSecretFromKeyAgreement(with: peer)
        return shared.withUnsafeBytes { Data($0) }
    }

    func stateSecret() throws -> Data {
        guard let secret = lock.withLock({ secret }) else { throw VaultError.Missing }
        if locked { throw VaultError.Locked }
        return secret
    }

    func tier() -> Tier { .software }
}

final class DictionaryStore: Store, @unchecked Sendable {
    private var blobs: [String: Data] = [:]
    private let lock = NSLock()

    func get(key: String) -> Data? { lock.withLock { blobs[key] } }
    func append(key: String, value: Data) throws { lock.withLock { blobs[key, default: Data()].append(value) } }
    func put(key: String, value: Data) throws { lock.withLock { blobs[key] = value } }
    func delete(key: String) { lock.withLock { _ = blobs.removeValue(forKey: key) } }
    func list(prefix: String) -> [String] { lock.withLock { blobs.keys.filter { $0.hasPrefix(prefix) }.sorted() } }
    var count: Int { lock.withLock { blobs.count } }
}

final class HQChatCoreTests: XCTestCase {
    private let config = Config(serverUrl: "https://hqchat.test", profileId: "p1", device: .ios, hqnPins: [])
    private let peerA = String(repeating: "a", count: 64)

    func testTheApiVersionMatchesTheBindings() {
        XCTAssertEqual(coreApiVersion(), 1)
    }

    func testAnIdentityIsCreatedSealedAndSignInStarts() throws {
        let store = DictionaryStore()
        let engine = try Engine(config: config, vault: SoftwareVault(), store: store)
        XCTAssertEqual(try engine.createIdentity(now: Int64(Date().timeIntervalSince1970 * 1000)), [.tierChanged(tier: .software)])
        XCTAssertEqual(store.count, 3, "the identity, its prekey schedule and what messages change are stored, sealed")

        let started = engine.start(now: 0, network: NetworkInfo(key: "wifi", expensive: false))
        let posts = started.compactMap { effect -> String? in
            guard case let .http(_, method, path, _, body) = effect, method == .post else { return nil }
            return path + " " + String(decoding: body, as: UTF8.self).prefix(7)
        }
        XCTAssertEqual(posts.first, "/auth/init {\"epoch")
    }

    func testTheUnlockGoesThroughTheVaultAndLockingClosesTheState() throws {
        let vault = SoftwareVault()
        let store = DictionaryStore()
        _ = try Engine(config: config, vault: vault, store: store).createIdentity(now: Int64(Date().timeIntervalSince1970 * 1000))

        let restarted = try Engine(config: config, vault: vault, store: store)
        vault.locked = true
        XCTAssertThrowsError(try restarted.unlock(now: 0)) { error in
            guard case CoreError.Locked = error else { return XCTFail("expected Locked, got \(error)") }
        }
        vault.locked = false
        XCTAssertEqual(try restarted.unlock(now: 0), [.friendsChanged])
        XCTAssertEqual(try restarted.history(peer: peerA, before: nil, limit: 5), [])
        XCTAssertThrowsError(try restarted.sendText(peer: String(repeating: "b", count: 64), text: "hi", now: 0)) { error in
            guard case CoreError.NotAFriend = error else { return XCTFail("expected NotAFriend, got \(error)") }
        }
        _ = restarted.lock()
        XCTAssertNil(try? restarted.history(peer: peerA, before: nil, limit: 5), "locked again")
    }

    func testAGroupIsCreatedWrittenToAndReadBack() throws {
        let now = Int64(Date().timeIntervalSince1970 * 1000)
        let gid = String(repeating: "c", count: 64)
        let engine = try Engine(config: config, vault: SoftwareVault(), store: DictionaryStore())
        _ = try engine.createIdentity(now: now)
        let me = try XCTUnwrap(engine.myId())
        XCTAssertEqual(engine.groups(), [])
        XCTAssertEqual(engine.groupInvites(), [])
        XCTAssertEqual(try engine.groupHistory(group: gid, before: nil, limit: 5), [])
        XCTAssertThrowsError(try engine.sendGroupText(group: gid, text: "hi", now: now))
        XCTAssertThrowsError(try engine.leaveGroup(group: gid, now: now))
        XCTAssertThrowsError(try engine.inviteToGroup(group: gid, peer: peerA))

        let asked = try engine.createGroup(name: "Friends").compactMap { effect -> UInt64? in
            guard case let .http(req, _, path, _, _) = effect, path == "/groups/create" else { return nil }
            return req
        }
        let req = try XCTUnwrap(asked.first)
        let mailbox = String(repeating: "d", count: 64)
        let answer = "{\"group\":{\"id\":\"\(gid)\",\"version\":1,\"admin\":\"\(me)\","
            + "\"members\":[{\"id\":\"\(me)\",\"mailbox_id\":\"\(mailbox)\"}],\"invited\":[]}}"
        let created = engine.onHttp(req: req, status: 200, body: Data(answer.utf8), now: now)
        XCTAssertTrue(created.contains(.groupsChanged))
        XCTAssertTrue(created.contains(.actionDone(action: .groupCreate)))

        let groups = engine.groups()
        XCTAssertEqual(groups.count, 1)
        let group = try XCTUnwrap(groups.first)
        XCTAssertEqual(group.id, gid)
        XCTAssertEqual(group.name, "Friends")
        XCTAssertEqual(group.admin, me)
        XCTAssertEqual(group.members.map(\.id), [me])
        XCTAssertEqual(group.members.map(\.me), [true])
        XCTAssertFalse(group.left)

        let sent = try engine.sendGroupText(group: gid, text: "hello", now: now).compactMap { effect -> Message? in
            guard case let .messageAdded(message) = effect else { return nil }
            return message
        }
        let message = try XCTUnwrap(sent.first)
        XCTAssertEqual(message.group, gid)
        XCTAssertEqual(message.peer, me)
        XCTAssertEqual(message.text, "hello")
        XCTAssertEqual(message.recipients, 0)
        let history = try engine.groupHistory(group: gid, before: nil, limit: 5)
        XCTAssertEqual(history.map(\.msgId), [message.msgId])
        XCTAssertEqual(history.map(\.group), [gid])
        _ = try engine.markGroupRead(group: gid)
    }

    func testWhatIsNotOfAGroupSaysSo() {
        let message = Message(msgId: "1", peer: peerA, outgoing: false, text: "hi", at: 1, delivery: nil)
        XCTAssertNil(message.group)
        XCTAssertEqual(message.missed, 0)
        guard case let .mediaReady(_, _, group) = Effect.mediaReady(peer: peerA, msgId: "1") else { return XCTFail("not a file") }
        XCTAssertNil(group)
    }
}

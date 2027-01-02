// The shell around the real engine, with a software vault, a dictionary
// store, and fake HTTP and connections: what the shell does with each effect.

import CoreShell
import CryptoKit
import Foundation
import HQChatCore
import XCTest

final class SoftwareVault: KeyVault, @unchecked Sendable {
    private let lock = NSLock()
    private var key: P256.KeyAgreement.PrivateKey?

    func create() throws -> Tier {
        lock.withLock { if key == nil { key = P256.KeyAgreement.PrivateKey() } }
        return .software
    }

    func devicePublicKey() throws -> Data {
        guard let key = lock.withLock({ key }) else { throw VaultError.Missing }
        return key.publicKey.x963Representation
    }

    func agree(ephemeralPublic: Data) throws -> Data {
        guard let key = lock.withLock({ key }) else { throw VaultError.Missing }
        let peer = try P256.KeyAgreement.PublicKey(x963Representation: ephemeralPublic)
        return try key.sharedSecretFromKeyAgreement(with: peer).withUnsafeBytes { Data($0) }
    }

    func stateSecret() throws -> Data {
        guard let key = lock.withLock({ key }) else { throw VaultError.Missing }
        return Data(SHA256.hash(data: key.rawRepresentation))
    }

    func tier() -> Tier { .software }
}

final class DictionaryStore: Store, @unchecked Sendable {
    private var blobs: [String: Data] = [:]
    private let lock = NSLock()
    func get(key: String) -> Data? { lock.withLock { blobs[key] } }
    func put(key: String, value: Data) throws { lock.withLock { blobs[key] = value } }
    func append(key: String, value: Data) throws { lock.withLock { blobs[key, default: Data()].append(value) } }
    func delete(key: String) { lock.withLock { _ = blobs.removeValue(forKey: key) } }
    func list(prefix: String) -> [String] { lock.withLock { blobs.keys.filter { $0.hasPrefix(prefix) }.sorted() } }
}

/// Records every request and answers each with `status` (0: unreachable).
final class FakeHTTP: HTTPPerformer, @unchecked Sendable {
    private let lock = NSLock()
    private var seen: [(method: String, url: URL, bearer: String?)] = []
    let status: UInt16

    init(status: UInt16 = 0) { self.status = status }

    var requests: [(method: String, url: URL, bearer: String?)] { lock.withLock { seen } }

    func perform(method: HQChatCore.Method, url: URL, bearer: String?, body: Data) async -> (status: UInt16, body: Data) {
        lock.withLock { seen.append((method == .get ? "GET" : "POST", url, bearer)) }
        return (status, Data())
    }
}

struct NoConnections: ConnectionFactory {
    struct Never: ByteConnection {
        func write(_ data: Data) {}
        func close() {}
    }

    func open(_ endpoint: Endpoint, events: ConnectionEvents) -> any ByteConnection {
        Never()
    }
}

final class Prompts: @unchecked Sendable {
    private let lock = NSLock()
    private var reasons: [UnlockReason] = []
    let answer: Bool
    init(answer: Bool) { self.answer = answer }
    func ask(_ reason: UnlockReason) -> Bool {
        lock.withLock { reasons.append(reason) }
        return answer
    }
    var asked: [UnlockReason] { lock.withLock { reasons } }
}

/// Takes every upload, says it is halfway, and answers 200.
final class HalfwayTransfer: MediaTransfer, @unchecked Sendable {
    private let lock = NSLock()
    private var asked: [String] = []
    var keys: [String] { lock.withLock { asked } }

    func upload(url: String, headers: [Header], key: String,
                sent: @escaping @Sendable (Int64, Int64) -> Void) async -> UInt16 {
        sent(5, 10)
        lock.withLock { asked.append(key) }
        return 200
    }

    func download(url: String, maxBytes: UInt64) async -> MediaAnswer { MediaAnswer(status: 0, body: Data()) }
}

/// What the shell said of uploads, from whichever thread said it.
final class HeardUploads: @unchecked Sendable {
    private let lock = NSLock()
    private var said: [(String, Int64, Int64)] = []
    func add(_ msgId: String, _ sent: Int64, _ total: Int64) { lock.withLock { said.append((msgId, sent, total)) } }
    var all: [(String, Int64, Int64)] { lock.withLock { said } }
}

final class CoreShellTests: XCTestCase {
    private let config = Config(serverUrl: "https://hqchat.test", profileId: "p", device: .ios, hqnPins: [])
    private let network = NetworkInfo(key: "wifi", expensive: false)
    private let base = URL(string: "https://hqchat.test")!

    private func eventually(_ what: String, _ done: () -> Bool) async throws {
        for _ in 0..<200 where !done() {
            try await Task.sleep(nanoseconds: 10_000_000)
        }
        XCTAssertTrue(done(), "timed out waiting for \(what)")
    }

    private func shell(_ engine: Engine, http: FakeHTTP, prompts: Prompts) -> CoreShell {
        CoreShell(
            engine: engine, baseURL: base, http: http, connections: NoConnections(),
            askToUnlock: { prompts.ask($0) }, onEffect: { _ in }
        )
    }

    func testSignInGoesToTheHomeServerWithoutABearer() async throws {
        let engine = try Engine(config: config, vault: SoftwareVault(), store: DictionaryStore())
        _ = try engine.createIdentity(now: Int64(Date().timeIntervalSince1970 * 1000))
        let http = FakeHTTP()
        await shell(engine, http: http, prompts: Prompts(answer: true)).start(network: network)
        try await eventually("the sign-in request") { !http.requests.isEmpty }
        XCTAssertEqual(http.requests.first?.method, "POST")
        XCTAssertEqual(http.requests.first?.url.absoluteString, "https://hqchat.test/auth/init")
        XCTAssertNil(http.requests.first?.bearer)
    }

    func testALockedProfileAsksForTheUnlockThenSignsIn() async throws {
        let vault = SoftwareVault()
        let store = DictionaryStore()
        _ = try Engine(config: config, vault: vault, store: store).createIdentity(now: Int64(Date().timeIntervalSince1970 * 1000))
        let restarted = try Engine(config: config, vault: vault, store: store)

        let prompts = Prompts(answer: true)
        let http = FakeHTTP()
        await shell(restarted, http: http, prompts: prompts).start(network: network)
        try await eventually("the sign-in after the unlock") { !http.requests.isEmpty }
        XCTAssertEqual(prompts.asked, [.signIn])
        XCTAssertEqual(http.requests.first?.url.path, "/auth/init")
    }

    func testAnUploadsProgressReachesTheAppOnlyForAMessagesFile() async throws {
        let engine = try Engine(config: config, vault: SoftwareVault(), store: DictionaryStore())
        let media = HalfwayTransfer()
        let heard = HeardUploads()
        let shell = CoreShell(
            engine: engine, baseURL: base, http: FakeHTTP(), connections: NoConnections(), media: media,
            askToUnlock: { _ in false }, onEffect: { _ in },
            onUploadProgress: { msgId, sent, total in heard.add(msgId, sent, total) }
        )
        await shell.perform { _, _ -> [Effect] in
            [
                .upload(job: 1, url: "https://media.test/a", headers: [], key: "media/aa/m1", msgId: "m1"),
                // A file that is no message's: a report's.
                .upload(job: 2, url: "https://media.test/b", headers: [], key: "report/bb", msgId: nil),
            ]
        }
        try await eventually("both uploads") { media.keys.count == 2 }
        try await eventually("the word on the message's file") { !heard.all.isEmpty }
        XCTAssertEqual(heard.all.map(\.0), ["m1"])
        XCTAssertEqual(heard.all.first?.1, 5)
        XCTAssertEqual(heard.all.first?.2, 10)
    }

    func testARefusedPromptSendsNothing() async throws {
        let vault = SoftwareVault()
        let store = DictionaryStore()
        _ = try Engine(config: config, vault: vault, store: store).createIdentity(now: Int64(Date().timeIntervalSince1970 * 1000))
        let restarted = try Engine(config: config, vault: vault, store: store)

        let prompts = Prompts(answer: false)
        let http = FakeHTTP()
        await shell(restarted, http: http, prompts: prompts).start(network: network)
        try await eventually("the prompt") { !prompts.asked.isEmpty }
        try await Task.sleep(nanoseconds: 100_000_000)
        XCTAssertTrue(http.requests.isEmpty, "nothing leaves before the user unlocks")
    }
}

// Hide bodies (hqh/1): what the shell does with the engine's request for
// one, and what the URLSession carrier puts on the wire, against a stub
// server (a URLProtocol).

@testable import CoreShell
import Foundation
import HQChatCore
import XCTest

/// Records every body it is asked to carry and answers each with `answer`.
final class FakeCarrier: BodyCarrier, @unchecked Sendable {
    private let lock = NSLock()
    private var seen: [(url: URL, body: Data, waitMs: UInt32)] = []
    let answer: (status: UInt16, body: Data)

    init(answer: (status: UInt16, body: Data) = (200, Data([1, 2, 3]))) { self.answer = answer }

    var carried: [(url: URL, body: Data, waitMs: UInt32)] { lock.withLock { seen } }

    func carry(url: URL, body: Data, waitMs: UInt32) async -> (status: UInt16, body: Data) {
        lock.withLock { seen.append((url, body, waitMs)) }
        return answer
    }
}

final class CarrierTests: XCTestCase {
    private let config = Config(serverUrl: "https://hqchat.test", profileId: "p", device: .ios, hqnPins: [], hide: true)
    private let base = URL(string: "https://hqchat.test")!
    private var carrier: URLSessionCarrier!

    override func setUp() {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [StubServer.self]
        carrier = URLSessionCarrier(session: URLSession(configuration: config))
        StubServer.lock.withLock {
            StubServer.seen = []
            StubServer.bodies = []
            StubServer.silent = false
        }
    }

    override func tearDown() {
        StubServer.lock.withLock { StubServer.silent = false }
    }

    private func serve(_ answer: @escaping (URLRequest) -> StubServer.Reply) {
        StubServer.lock.withLock { StubServer.answer = answer }
    }

    private func eventually(_ what: String, _ done: () -> Bool) async throws {
        for _ in 0..<200 where !done() {
            try await Task.sleep(nanoseconds: 10_000_000)
        }
        XCTAssertTrue(done(), "timed out waiting for \(what)")
    }

    private func makeShell(_ engine: Engine, http: FakeHTTP, carrier: FakeCarrier?) -> CoreShell {
        CoreShell(
            engine: engine, baseURL: base, http: http, connections: NoConnections(), carrier: carrier,
            askToUnlock: { _ in true }, onEffect: { _ in }
        )
    }

    // MARK: - The shell

    func testABodyTheEngineAsksForGoesToTheCarrierOnTheServersPath() async throws {
        let engine = try Engine(config: config, vault: SoftwareVault(), store: DictionaryStore())
        let carrier = FakeCarrier()
        let http = FakeHTTP()
        let shell = makeShell(engine, http: http, carrier: carrier)
        let body = Data(repeating: 9, count: 16_384)
        await shell.perform { _, _ in [.carry(req: 7, path: "/sync", body: body, waitMs: 75_000)] }
        try await eventually("the body at the carrier") { carrier.carried.count == 1 }
        let one = carrier.carried[0]
        XCTAssertEqual(one.url.absoluteString, "https://hqchat.test/sync")
        XCTAssertEqual(one.body, body)
        XCTAssertEqual(one.waitMs, 75_000)
        // Never through the API's client, which adds what the API needs.
        XCTAssertTrue(http.requests.isEmpty)
    }

    func testAShellWithNoCarrierPostsNothing() async throws {
        let engine = try Engine(config: config, vault: SoftwareVault(), store: DictionaryStore())
        let http = FakeHTTP()
        let shell = makeShell(engine, http: http, carrier: nil)
        await shell.perform { _, _ in [.carry(req: 7, path: "/sync", body: Data([1]), waitMs: 1_000)] }
        try await Task.sleep(nanoseconds: 50_000_000)
        XCTAssertTrue(http.requests.isEmpty)
    }

    func testChoosingAModeGoesThroughTheShellAndChoosingItAgainDoesNothing() async throws {
        let engine = try Engine(config: config, vault: SoftwareVault(), store: DictionaryStore())
        let shell = makeShell(engine, http: FakeHTTP(), carrier: FakeCarrier())
        let same = await shell.perform { $0.setMode(hide: true, now: $1) }
        XCTAssertTrue(same.isEmpty)
        await shell.perform { $0.setMode(hide: false, now: $1) }
        let again = await shell.perform { $0.setMode(hide: false, now: $1) }
        XCTAssertTrue(again.isEmpty)
    }

    // MARK: - On the wire

    func testABodyIsPostedAsBytesWithNothingThatNamesTheClient() async {
        let answer = Data(repeating: 4, count: 3_000)
        serve { _ in .init(body: answer) }
        let body = Data((0..<16_384).map { UInt8(truncatingIfNeeded: $0) })
        let got = await carrier.carry(url: URL(string: "https://hqchat.test/sync")!, body: body, waitMs: 5_000)
        XCTAssertEqual(got.status, 200)
        XCTAssertEqual(got.body, answer)
        let (sent, bodies) = StubServer.lock.withLock { (StubServer.seen, StubServer.bodies) }
        XCTAssertEqual(sent.count, 1)
        XCTAssertEqual(sent[0].httpMethod, "POST")
        XCTAssertEqual(sent[0].url?.absoluteString, "https://hqchat.test/sync")
        XCTAssertEqual(sent[0].value(forHTTPHeaderField: "Content-Type"), "application/octet-stream")
        XCTAssertNil(sent[0].value(forHTTPHeaderField: "Authorization"))
        XCTAssertNil(sent[0].value(forHTTPHeaderField: "Cookie"))
        XCTAssertEqual(bodies, [body])
    }

    func testARefusalComesBackWithItsStatusAndBody() async {
        serve { _ in .init(status: 404, body: Data("{\"error\":\"Not found\"}".utf8)) }
        let got = await carrier.carry(url: URL(string: "https://hqchat.test/sync")!, body: Data([1]), waitMs: 5_000)
        XCTAssertEqual(got.status, 404)
        XCTAssertEqual(got.body, Data("{\"error\":\"Not found\"}".utf8))
    }

    func testAnAnswerPastTheLargestBodyIsNoAnswer() async {
        serve { _ in .init(body: Data(repeating: 0, count: (1 << 20) + 1)) }
        let got = await carrier.carry(url: URL(string: "https://hqchat.test/sync")!, body: Data([1]), waitMs: 5_000)
        XCTAssertEqual(got.status, 0)
        XCTAssertTrue(got.body.isEmpty)
        serve { _ in .init(body: Data(repeating: 0, count: 1 << 20)) }
        let fits = await carrier.carry(url: URL(string: "https://hqchat.test/sync")!, body: Data([1]), waitMs: 5_000)
        XCTAssertEqual(fits.status, 200)
        XCTAssertEqual(fits.body.count, 1 << 20)
    }

    func testARedirectIsNotFollowed() async {
        serve { r in
            r.url?.host == "hqchat.test"
                ? .init(status: 302, headers: ["Location": "https://elsewhere.example/x"])
                : .init(body: Data("followed".utf8))
        }
        let got = await carrier.carry(url: URL(string: "https://hqchat.test/sync")!, body: Data([1]), waitMs: 5_000)
        XCTAssertNotEqual(got.body, Data("followed".utf8))
        XCTAssertFalse(StubServer.lock.withLock { StubServer.seen.contains { $0.url?.host == "elsewhere.example" } })
    }

    func testNoAnswerWithinTheTimeTheEngineGaveIsStatusZero() async {
        StubServer.lock.withLock { StubServer.silent = true }
        let started = Date()
        let got = await carrier.carry(url: URL(string: "https://hqchat.test/sync")!, body: Data([1]), waitMs: 200)
        XCTAssertEqual(got.status, 0)
        XCTAssertTrue(got.body.isEmpty)
        XCTAssertLessThan(Date().timeIntervalSince(started), 3)
    }

    func testAStackWithNoWebServerNamesWhereBodiesGoAndThePathStaysTheEngines() async {
        serve { _ in .init(body: Data([7])) }
        let direct = URLSessionCarrier(session: sessionOfStub(), origin: URL(string: "http://127.0.0.1:58447")!)
        let got = await direct.carry(url: URL(string: "https://hqchat.test/sync")!, body: Data([1]), waitMs: 5_000)
        XCTAssertEqual(got.status, 200)
        XCTAssertEqual(StubServer.lock.withLock { StubServer.seen.first?.url?.absoluteString }, "http://127.0.0.1:58447/sync")
    }

    private func sessionOfStub() -> URLSession {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [StubServer.self]
        return URLSession(configuration: config)
    }
}

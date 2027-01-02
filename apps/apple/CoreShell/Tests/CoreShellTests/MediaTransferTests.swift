// The media client against a stub server (a URLProtocol): it fetches only
// https, takes exactly the range it asked for, caps every body, and never
// follows a redirect.

@testable import CoreShell
import Foundation
import HQChatCore
import Network
import XCTest

/// One plain HTTP connection on the loopback: reads a request with a body of
/// `bodyLength` bytes, answers 200 with no body, and closes.
final class Loopback: @unchecked Sendable {
    private let listener: NWListener
    private let bodyLength: Int
    private let queue = DispatchQueue(label: "loopback")

    init(bodyLength: Int) throws {
        listener = try NWListener(using: .tcp, on: .any)
        self.bodyLength = bodyLength
    }

    /// Listens, and gives the port it got.
    func start() async throws -> UInt16 {
        listener.newConnectionHandler = { [self] connection in
            connection.start(queue: queue)
            read(connection, got: Data())
        }
        return try await withCheckedThrowingContinuation { (ready: CheckedContinuation<UInt16, Error>) in
            listener.stateUpdateHandler = { [listener] state in
                switch state {
                case .ready: ready.resume(returning: listener.port?.rawValue ?? 0)
                case let .failed(error): ready.resume(throwing: error)
                default: break
                }
            }
            listener.start(queue: queue)
        }
    }

    private func read(_ connection: NWConnection, got: Data) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 65_536) { [self] chunk, _, _, error in
            var all = got
            if let chunk { all.append(chunk) }
            let head = all.range(of: Data("\r\n\r\n".utf8))
            if let head, all.count - head.upperBound >= bodyLength {
                let reply = Data("HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".utf8)
                connection.send(content: reply, completion: .contentProcessed { _ in
                    connection.cancel()
                    self.listener.cancel()
                })
            } else if error == nil {
                read(connection, got: all)
            }
        }
    }
}

/// What an upload said of its progress, from whichever thread said it.
final class Heard: @unchecked Sendable {
    private let lock = NSLock()
    private var said: [(Int64, Int64)] = []

    func add(_ sent: Int64, _ total: Int64) { lock.withLock { said.append((sent, total)) } }
    var all: [(Int64, Int64)] { lock.withLock { said } }
}

/// Answers every request from `StubServer.answer`, and records them.
final class StubServer: URLProtocol, @unchecked Sendable {
    struct Reply {
        var status = 200
        var headers: [String: String] = [:]
        var body = Data()
    }

    nonisolated(unsafe) static var answer: (URLRequest) -> Reply = { _ in Reply() }
    nonisolated(unsafe) static var seen: [URLRequest] = []
    /// The body each request brought, in the order of `seen`.
    nonisolated(unsafe) static var bodies: [Data] = []
    /// A server that takes a request and never answers it.
    nonisolated(unsafe) static var silent = false
    static let lock = NSLock()

    /// What a request uploads: URLSession hands it over as a stream.
    private static func uploaded(_ request: URLRequest) -> Data {
        if let body = request.httpBody { return body }
        guard let stream = request.httpBodyStream else { return Data() }
        stream.open()
        defer { stream.close() }
        var out = Data()
        var chunk = [UInt8](repeating: 0, count: 16_384)
        while stream.hasBytesAvailable {
            let n = stream.read(&chunk, maxLength: chunk.count)
            if n <= 0 { break }
            out.append(chunk, count: n)
        }
        return out
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let body = Self.uploaded(request)
        let (reply, silent) = Self.lock.withLock {
            Self.seen.append(request)
            Self.bodies.append(body)
            return (Self.answer(request), Self.silent)
        }
        if silent { return }
        var headers = reply.headers
        headers["Content-Length"] = headers["Content-Length"] ?? String(reply.body.count)
        let response = HTTPURLResponse(url: request.url!, statusCode: reply.status, httpVersion: "HTTP/1.1",
                                       headerFields: headers)!
        if (300 ..< 400).contains(reply.status), let location = headers["Location"], let to = URL(string: location) {
            client?.urlProtocol(self, wasRedirectedTo: URLRequest(url: to), redirectResponse: response)
        }
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: reply.body)
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}

final class MediaTransferTests: XCTestCase {
    private var transfer: URLSessionMediaTransfer!
    private var store: FileStore!
    private var dir: URL!
    private let url = "https://media.example/blob?sig=1"

    override func setUpWithError() throws {
        dir = FileManager.default.temporaryDirectory.appendingPathComponent("transfer-\(UUID().uuidString)")
        store = try FileStore(root: dir)
        let store = store!
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [StubServer.self]
        transfer = URLSessionMediaTransfer(configuration: config) { store.fileURL(for: $0) }
        StubServer.lock.withLock { StubServer.seen = []; StubServer.bodies = [] }
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: dir)
    }

    private func serve(_ answer: @escaping (URLRequest) -> StubServer.Reply) {
        StubServer.lock.withLock { StubServer.answer = answer }
    }

    func testOnlyHttpsIsFetched() async {
        serve { _ in .init(body: Data("x".utf8)) }
        let a = await transfer.download(url: "http://media.example/blob", maxBytes: 10)
        XCTAssertEqual(a, MediaAnswer(status: 0, body: Data()))
        XCTAssertEqual(StubServer.lock.withLock { StubServer.seen.count }, 0)
    }

    func testADownloadIsCappedAndNeverDecompressed() async {
        serve { _ in .init(body: Data(repeating: 7, count: 100)) }
        let fits = await transfer.download(url: url, maxBytes: 100)
        XCTAssertEqual(fits.status, 200)
        XCTAssertEqual(fits.body.count, 100)
        let past = await transfer.download(url: url, maxBytes: 99)
        XCTAssertEqual(past, MediaAnswer(status: 0, body: Data()))
        let sent = StubServer.lock.withLock { StubServer.seen.first }
        XCTAssertEqual(sent?.value(forHTTPHeaderField: "Accept-Encoding"), "identity")
        XCTAssertNil(sent?.value(forHTTPHeaderField: "Cookie"))
        XCTAssertNil(sent?.value(forHTTPHeaderField: "Authorization"))
    }

    func testARedirectIsNotFollowed() async {
        serve { r in
            r.url?.host == "media.example"
                ? .init(status: 302, headers: ["Location": "https://elsewhere.example/x"])
                : .init(body: Data("followed".utf8))
        }
        let a = await transfer.download(url: url, maxBytes: 100)
        XCTAssertNotEqual(a.body, Data("followed".utf8))
        XCTAssertFalse(StubServer.lock.withLock { StubServer.seen.contains { $0.url?.host == "elsewhere.example" } })
    }

    func testAnUploadSendsExactlyTheSignedHeaders() async throws {
        serve { r in
            XCTAssertEqual(r.httpMethod, "PUT")
            XCTAssertEqual(r.value(forHTTPHeaderField: "x-amz-content-sha256"), "abc")
            return .init(status: 200)
        }
        try store.put(key: "media/aa/bb", value: Data(repeating: 0, count: 10))
        let status = await transfer.upload(url: url, headers: [Header(name: "x-amz-content-sha256", value: "abc")],
                                           key: "media/aa/bb")
        XCTAssertEqual(status, 200)
    }

    func testAnUploadSendsTheBlobAsTheStoreKeepsIt() async throws {
        serve { _ in .init(status: 200) }
        // Written a run at a time, as the core writes a sealed video.
        let runs = (0 ..< 5).map { Data(repeating: UInt8($0 + 1), count: 300_000) }
        for run in runs { try store.append(key: "media/aa/cc", value: run) }
        let status = await transfer.upload(url: url, headers: [], key: "media/aa/cc")
        XCTAssertEqual(status, 200)
        let sent = StubServer.lock.withLock { StubServer.bodies.last }
        XCTAssertEqual(sent, runs.reduce(Data(), +))
    }

    func testAnUploadSaysHowMuchOfTheBlobHasLeft() async throws {
        // A real listener on the loopback: the stub above stands in for the
        // whole transfer, so the session has no progress to report through it.
        let server = try Loopback(bodyLength: 300_000)
        let port = try await server.start()
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("upload-\(UUID().uuidString)")
        try Data(repeating: 7, count: 300_000).write(to: file)
        defer { try? FileManager.default.removeItem(at: file) }
        var request = URLRequest(url: URL(string: "http://127.0.0.1:\(port)/blob")!)
        request.httpMethod = "PUT"
        let heard = Heard()
        let answer = await CappedTransfer.run(session: URLSession(configuration: .ephemeral), request: request,
                                              upload: .file(file), cap: 1024) { sent, total in heard.add(sent, total) }
        XCTAssertEqual(answer.status, 200)
        let all = heard.all
        XCTAssertFalse(all.isEmpty)
        XCTAssertTrue(all.allSatisfy { $0.1 == 300_000 })
        XCTAssertEqual(all.map(\.0), all.map(\.0).sorted(), "only ever forward")
        XCTAssertEqual(all.last?.0, 300_000)
    }

    func testAnUploadNobodyFollowsStillGoes() async throws {
        serve { _ in .init(status: 200) }
        try store.put(key: "media/aa/ee", value: Data(repeating: 1, count: 10))
        let heard = Heard()
        let followed = await transfer.upload(url: url, headers: [], key: "media/aa/ee") { sent, total in
            heard.add(sent, total)
        }
        let unfollowed = await transfer.upload(url: url, headers: [], key: "media/aa/ee")
        XCTAssertEqual([followed, unfollowed], [200, 200])
    }

    func testAnUploadOfABlobTheStoreDoesNotHoldFailsWithoutARequest() async {
        serve { _ in .init(status: 200) }
        let gone = await transfer.upload(url: url, headers: [], key: "media/aa/none")
        let bad = await transfer.upload(url: url, headers: [], key: "../state")
        XCTAssertEqual([gone, bad], [0, 0])
        XCTAssertEqual(StubServer.lock.withLock { StubServer.seen.count }, 0)
    }
}

// The media client against a stub server (a URLProtocol): it fetches only
// https, takes exactly the range it asked for, caps every body, and never
// follows a redirect.

@testable import CoreShell
import Foundation
import HQChatCore
import XCTest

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

    func testAnUploadOfABlobTheStoreDoesNotHoldFailsWithoutARequest() async {
        serve { _ in .init(status: 200) }
        let gone = await transfer.upload(url: url, headers: [], key: "media/aa/none")
        let bad = await transfer.upload(url: url, headers: [], key: "../state")
        XCTAssertEqual([gone, bad], [0, 0])
        XCTAssertEqual(StubServer.lock.withLock { StubServer.seen.count }, 0)
    }
}

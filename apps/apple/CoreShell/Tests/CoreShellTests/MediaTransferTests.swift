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
    static let lock = NSLock()

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let reply = Self.lock.withLock {
            Self.seen.append(request)
            return Self.answer(request)
        }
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
    private let url = "https://media.example/blob?sig=1"

    override func setUp() {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [StubServer.self]
        transfer = URLSessionMediaTransfer(configuration: config)
        StubServer.lock.withLock { StubServer.seen = [] }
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

    func testARangeMustBeExactlyTheOneAskedFor() async {
        let blob = Data((0 ..< 200).map { UInt8($0) })
        serve { r in
            XCTAssertEqual(r.value(forHTTPHeaderField: "Range"), "bytes=10-19")
            return .init(status: 206, headers: ["Content-Range": "bytes 10-19/200"], body: blob.subdata(in: 10 ..< 20))
        }
        let good = await transfer.downloadRange(url: url, start: 10, len: 10, maxBytes: 200)
        XCTAssertEqual(good, MediaAnswer(status: 206, body: blob.subdata(in: 10 ..< 20)))

        serve { _ in .init(status: 206, headers: ["Content-Range": "bytes 0-9/200"], body: blob.subdata(in: 0 ..< 10)) }
        let shifted = await transfer.downloadRange(url: url, start: 10, len: 10, maxBytes: 200)
        XCTAssertEqual(shifted.status, 0, "another range")

        serve { _ in .init(status: 206, headers: ["Content-Range": "bytes 10-19/200"], body: blob.subdata(in: 10 ..< 15)) }
        let short = await transfer.downloadRange(url: url, start: 10, len: 10, maxBytes: 200)
        XCTAssertEqual(short.status, 0, "fewer bytes")
    }

    func testAServerThatIgnoresTheRangeGivesTheWholeBlobCapped() async {
        serve { _ in .init(status: 200, body: Data(repeating: 1, count: 50)) }
        let whole = await transfer.downloadRange(url: url, start: 0, len: 10, maxBytes: 50)
        XCTAssertEqual(whole.status, 200)
        XCTAssertEqual(whole.body.count, 50)
        let past = await transfer.downloadRange(url: url, start: 0, len: 10, maxBytes: 49)
        XCTAssertEqual(past.status, 0)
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

    func testAnUploadSendsExactlyTheSignedHeaders() async {
        serve { r in
            XCTAssertEqual(r.httpMethod, "PUT")
            XCTAssertEqual(r.value(forHTTPHeaderField: "x-amz-content-sha256"), "abc")
            return .init(status: 200)
        }
        let status = await transfer.upload(url: url, headers: [Header(name: "x-amz-content-sha256", value: "abc")],
                                           body: Data(repeating: 0, count: 10))
        XCTAssertEqual(status, 200)
    }
}

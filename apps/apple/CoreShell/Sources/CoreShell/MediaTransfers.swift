import Foundation
import HQChatCore

/// An answer from the media domain: status 0 when the transfer failed, was
/// refused, timed out or ran past its cap, which the engine reads as failed.
public struct MediaAnswer: Sendable, Equatable {
    public let status: UInt16
    public let body: Data

    public init(status: UInt16, body: Data) {
        self.status = status
        self.body = body
    }

    static let failed = MediaAnswer(status: 0, body: Data())
}

/// Moves sealed blobs to and from the media domain, through presigned URLs.
public protocol MediaTransfer: Sendable {
    /// PUTs the blob the store keeps under `key` to `url` with exactly
    /// `headers` (the signature covers them), from the disk: a sealed video
    /// is not read into memory to be sent.
    func upload(url: String, headers: [Header], key: String) async -> UInt16
    /// GETs the blob, at most `maxBytes`.
    func download(url: String, maxBytes: UInt64) async -> MediaAnswer
}

/// [`MediaTransfer`] through its own URLSession: the home server's pinned
/// session never meets a presigned URL, and blobs never ride the API's
/// client. Ephemeral, no cookies, no cache, no redirects, and longer timeouts
/// for files of a few megabytes on mobile data. Only `https://` is fetched.
public final class URLSessionMediaTransfer: MediaTransfer, @unchecked Sendable {
    private let session: URLSession
    /// Where the store keeps the blob under a key (`FileStore.fileURL`).
    private let blob: @Sendable (String) -> URL?

    public convenience init(blob: @escaping @Sendable (String) -> URL?) {
        self.init(configuration: .ephemeral, blob: blob)
    }

    /// `configuration` is the base (tests add a URLProtocol to it); cookies,
    /// cache and timeouts are set here whatever it says.
    init(configuration config: URLSessionConfiguration, blob: @escaping @Sendable (String) -> URL?) {
        self.blob = blob
        config.httpCookieStorage = nil
        config.httpShouldSetCookies = false
        config.urlCache = nil
        config.requestCachePolicy = .reloadIgnoringLocalAndRemoteCacheData
        config.timeoutIntervalForRequest = 60
        config.timeoutIntervalForResource = 300
        config.waitsForConnectivity = false
        session = URLSession(configuration: config)
    }

    deinit { session.invalidateAndCancel() }

    public func upload(url: String, headers: [Header], key: String) async -> UInt16 {
        guard let target = Self.https(url), let file = blob(key),
              FileManager.default.isReadableFile(atPath: file.path) else { return 0 }
        var request = URLRequest(url: target)
        request.httpMethod = "PUT"
        // The presigned signature covers these: sent as given, and no others of ours.
        for h in headers { request.setValue(h.value, forHTTPHeaderField: h.name) }
        let answer = await CappedTransfer.run(session: session, request: request, upload: .file(file), cap: 64 * 1024)
        return answer.status
    }

    public func download(url: String, maxBytes: UInt64) async -> MediaAnswer {
        guard let target = Self.https(url) else { return .failed }
        var request = URLRequest(url: target)
        request.setValue("identity", forHTTPHeaderField: "Accept-Encoding")
        let answer = await CappedTransfer.run(session: session, request: request, upload: nil, cap: maxBytes)
        return Self.successful(answer)
    }

    private static func https(_ url: String) -> URL? {
        guard let u = URL(string: url), u.scheme?.lowercased() == "https", u.host != nil else { return nil }
        return u
    }

    private static func successful(_ answer: CappedTransfer.Answer) -> MediaAnswer {
        if answer.overflowed || answer.status == 0 { return .failed }
        guard (200 ..< 300).contains(answer.status) else { return MediaAnswer(status: answer.status, body: Data()) }
        return MediaAnswer(status: answer.status, body: answer.body)
    }
}

/// One request whose body is read up to a cap: the transfer is cancelled one
/// byte past it, before the rest arrives. Redirects are refused.
final class CappedTransfer: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    struct Answer {
        var status: UInt16 = 0
        var body = Data()
        var overflowed = false
    }

    private let cap: UInt64
    private let lock = NSLock()
    private var answer = Answer()
    private var continuation: CheckedContinuation<Answer, Never>?

    private init(cap: UInt64) { self.cap = cap }

    /// What a request sends as its body.
    enum Body {
        /// Bytes held in memory.
        case bytes(Data)
        /// A file, read from the disk as it goes.
        case file(URL)
    }

    static func run(session: URLSession, request: URLRequest, upload: Body?, cap: UInt64) async -> Answer {
        let transfer = CappedTransfer(cap: cap)
        return await withTaskCancellationHandler {
            await withCheckedContinuation { cont in
                transfer.lock.withLock { transfer.continuation = cont }
                let task: URLSessionTask = switch upload {
                case .bytes(let bytes): session.uploadTask(with: request, from: bytes)
                case .file(let file): session.uploadTask(with: request, fromFile: file)
                case nil: session.dataTask(with: request)
                }
                task.delegate = transfer
                transfer.lock.withLock { transfer.task = task }
                task.resume()
            }
        } onCancel: {
            transfer.lock.withLock { transfer.task }?.cancel()
        }
    }

    private var task: URLSessionTask?

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
                    completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
        guard let http = response as? HTTPURLResponse else { return completionHandler(.cancel) }
        let declared = http.expectedContentLength
        let tooLong = declared > 0 && UInt64(declared) > cap
        lock.withLock {
            answer.status = UInt16(clamping: http.statusCode)
            if tooLong { answer.overflowed = true }
        }
        completionHandler(tooLong ? .cancel : .allow)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        let over: Bool = lock.withLock {
            if UInt64(answer.body.count) + UInt64(data.count) > cap {
                answer.overflowed = true
                answer.body = Data()
                return true
            }
            answer.body.append(data)
            return false
        }
        if over { dataTask.cancel() }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        let (cont, result): (CheckedContinuation<Answer, Never>?, Answer) = lock.withLock {
            var result = answer
            if error != nil, !result.overflowed {
                // Unreachable, cut off or timed out: a failed transfer.
                result = Answer()
            }
            let c = continuation
            continuation = nil
            return (c, result)
        }
        cont?.resume(returning: result)
    }
}

import CoreGraphics
import Foundation
import HQChatCore
import ImageIO

/// How a message's file is shown.
enum Shown {
    case image(Picture)
    case video(Clip)
    /// A video this device has no decoder for.
    case unplayable
    case text(String)
    /// The sandbox or the core refused it: it is never opened another way.
    case refused
    /// A kind this version opens nowhere yet.
    case notYet
}

/// A decoded picture, as the safety engine let it be shown.
struct Picture {
    let image: CGImage
    let tier: SafetyTier
    /// Shown blurred: "show anyway" (unless the user turned it off) clears it.
    let blurred: Bool
}

/// A video, checked before it plays (see `MediaService.clip`).
struct Clip {
    let poster: Picture
    let durationUs: Int64
    /// The video's bytes again, for the system's player; nil if they are
    /// gone from this device.
    let open: @Sendable () -> VideoBytes?
}

enum MediaServiceError: Error {
    case sandboxUnavailable
    case unexpectedOutput
    case videoTooLong
    case cannotPrepare
}

/// Media on iOS and macOS. Someone else's picture or text is decoded only in
/// the core's WebAssembly sandbox (a fresh instance per job, in this
/// process: iOS starts no child processes), rated by the safety engine in
/// the core, and blurred by the core before any of its pixels reach an
/// image. Someone else's video is played by the system's player, after the
/// sandbox has checked the file's structure and the safety engine has rated
/// stills of it. The user's own photo or video comes from the system picker,
/// which runs outside the app, and is re-encoded (a photo in the sandbox, a
/// video by the system's exporter) before it is sent: no metadata survives.
final class MediaService: @unchecked Sendable {
    /// The user chose never to see a flagged picture: no "show anyway" at all.
    static let neverShowKey = "media.neverShowSensitive"

    private unowned let store: ChatStore
    private let neverShow: @Sendable () -> Bool
    private let jobs = JobGate(slots: 2)
    private let lock = NSLock()
    private var anyway: Set<String> = []
    private var pictures: [String: Picture] = [:]
    private var pictureOrder: [String] = []
    private var clips: [String: Shown] = [:]
    private var clipOrder: [String] = []
    private var proven: Bool?
    private var loadedClassifier: SafetyEngine?

    private static let pictureCacheCount = 24
    private static let previewSide = 32

    init(store: ChatStore, neverShow: @escaping @Sendable () -> Bool) {
        self.store = store
        self.neverShow = neverShow
    }

    // MARK: - Showing anyway

    var neverShowSensitive: Bool { neverShow() }

    func shownAnyway(_ msgID: String) -> Bool { lock.withLock { anyway.contains(msgID) } }

    func showAnyway(_ msgID: String) { _ = lock.withLock { anyway.insert(msgID) } }

    // MARK: - Showing a file

    /// Opens a message's file. Someone else's picture comes back blurred when
    /// the safety engine flags it, unless `clear` (the receiver chose "show
    /// anyway") and the user has not chosen never to see it. Nil while the
    /// file is not here yet.
    func show(_ m: ChatMessage, clear: Bool) async -> Shown? {
        guard let summary = m.attachment else { return nil }
        do {
            switch summary.kind {
            case .video:
                guard let content = store.mediaContent(m.peer, m.id) else { return nil }
                return try await clip(m, content, clear: clear)
            case .image:
                guard let content = store.mediaContent(m.peer, m.id) else { return nil }
                return .image(try await picture(m, content, clear: clear))
            case .text:
                guard let content = store.mediaContent(m.peer, m.id) else { return nil }
                guard case let .bytes(bytes) = try await run(.cleanText, content) else { return .refused }
                return .text(String(decoding: bytes, as: UTF8.self))
            default:
                return .notYet
            }
        } catch is CancellationError {
            return nil
        } catch {
            // A file the sandbox or the core refuses is never opened another way.
            return .refused
        }
    }

    /// The sender's small preview, decoded in the sandbox and always blurred
    /// by the core, whatever the sender says it is.
    func preview(_ summary: MediaSummary) async -> CGImage? {
        guard !summary.preview.isEmpty,
              case let .image(w, h, pixels) = try? await run(.decodeJpeg, summary.preview, limits: mediaReceivedLimits()),
              let blurred = try? safetyBlur(width: w, height: h, rgba: pixels)
        else { return nil }
        return Self.image(w, h, blurred)
    }

    private func picture(_ m: ChatMessage, _ content: Data, clear: Bool) async throws -> Picture {
        // The user's own photo is shown as sent; someone else's as the core rates it.
        let wantClear = m.isOutgoing || (clear && !neverShow())
        let key = "\(m.id):\(wantClear)"
        if let cached = lock.withLock({ pictures[key] }) { return cached }
        // Refused from its header above what HQChat sends: a small file
        // cannot make the app hold hundreds of megabytes each time it shows.
        guard case let .image(w, h, pixels) = try await run(.decodeJpeg, content, limits: mediaReceivedLimits()) else {
            throw MediaServiceError.unexpectedOutput
        }
        let tier = m.isOutgoing ? .clear : try classifier().review(width: w, height: h, rgba: pixels).tier
        let blurred = tier != .clear && !wantClear
        let shown = blurred ? try safetyBlur(width: w, height: h, rgba: pixels) : pixels
        guard let image = Self.image(w, h, shown) else { throw MediaServiceError.unexpectedOutput }
        let picture = Picture(image: image, tier: tier, blurred: blurred)
        lock.withLock {
            pictures[key] = picture
            pictureOrder.append(key)
            while pictureOrder.count > Self.pictureCacheCount { pictures[pictureOrder.removeFirst()] = nil }
        }
        return picture
    }

    /// A video, checked before it plays: the sandbox checks the whole file's
    /// structure and reads its size and length, then the system grabs a
    /// still every two seconds, which the safety engine rates. One flagged
    /// still blurs the poster, and the video does not play until the
    /// receiver chooses "show anyway".
    private func clip(_ m: ChatMessage, _ content: Data, clear: Bool) async throws -> Shown {
        let wantClear = m.isOutgoing || (clear && !neverShow())
        let key = "\(m.id):\(wantClear)"
        if let cached = lock.withLock({ clips[key] }) { return cached }
        guard let info = try await checkedVideo(content), let video = VideoBytes(content) else {
            throw MediaServiceError.unexpectedOutput
        }
        let shown: Shown
        if await video.playable() {
            let durationUs = Int64(clamping: info.durationUs)
            var tier = SafetyTier.clear
            if !m.isOutgoing {
                let engine = try classifier()
                for still in try await video.stills(durationUs: durationUs) {
                    guard let rgba = Self.rgba(still, width: still.width, height: still.height) else {
                        throw MediaServiceError.unexpectedOutput
                    }
                    let t = try engine.review(width: UInt32(still.width), height: UInt32(still.height), rgba: rgba).tier
                    if Self.rank(t) > Self.rank(tier) { tier = t }
                }
            }
            let blurred = tier != .clear && !wantClear
            var poster = try await video.poster()
            if blurred {
                let (w, h) = (UInt32(poster.width), UInt32(poster.height))
                guard let rgba = Self.rgba(poster, width: poster.width, height: poster.height),
                      let image = Self.image(w, h, try safetyBlur(width: w, height: h, rgba: rgba))
                else { throw MediaServiceError.unexpectedOutput }
                poster = image
            }
            let store = store, peer = m.peer, id = m.id
            shown = .video(Clip(poster: Picture(image: poster, tier: tier, blurred: blurred), durationUs: durationUs,
                                open: { store.mediaContent(peer, id).flatMap(VideoBytes.init) }))
        } else {
            shown = .unplayable
        }
        lock.withLock {
            clips[key] = shown
            clipOrder.append(key)
            while clipOrder.count > Self.pictureCacheCount { clips[clipOrder.removeFirst()] = nil }
        }
        return shown
    }

    /// What the sandbox reads from a whole video file once it has checked
    /// its structure: nil if it is not a video HQChat plays.
    func checkedVideo(_ content: Data) async throws -> MediaVideoInfo? {
        let file = try mediaVideoFile(len: UInt64(content.count), parts: [MediaPart(start: 0, bytes: content)])
        guard case let .bytes(answer) = try await run(.checkVideo, file, limits: mediaVideoLimits()) else { return nil }
        return mediaVideoInfo(bytes: answer)
    }

    // MARK: - The sandbox and the classifier

    /// One job in a fresh instance of the sandbox, once the sandbox has proven
    /// itself on this device; at most two at once.
    func run(_ job: MediaJob, _ input: Data, limits: MediaLimits = mediaDefaultLimits()) async throws -> MediaOutput {
        try await jobs.run {
            try self.proveSandbox()
            return try mediaRunWasm(job: job, input: input, limits: limits)
        }
    }

    private func proveSandbox() throws {
        if let proven = lock.withLock({ proven }) {
            if proven { return }
            throw MediaServiceError.sandboxUnavailable
        }
        let ok = mediaWasmAvailable() && (try? mediaRunWasm(job: .selfTest, input: Data("ping".utf8),
                                                            limits: mediaDefaultLimits())) == .bytes(bytes: Data("ping".utf8))
        lock.withLock { proven = ok }
        if !ok { throw MediaServiceError.sandboxUnavailable }
    }

    /// The pinned classifier, loaded once from the model the app ships.
    private func classifier() throws -> SafetyEngine {
        if let c = lock.withLock({ loadedClassifier }) { return c }
        let engine = try SafetyEngine(model: try SafetyModel.bytes())
        lock.withLock { loadedClassifier = engine }
        return engine
    }

    // MARK: - Pixels

    /// RGBA8 rows packed with no padding, as the core hands them out.
    static func image(_ width: UInt32, _ height: UInt32, _ rgba: Data) -> CGImage? {
        let w = Int(width), h = Int(height)
        guard w > 0, h > 0, rgba.count == w * h * 4, let provider = CGDataProvider(data: rgba as CFData) else {
            return nil
        }
        return CGImage(width: w, height: h, bitsPerComponent: 8, bitsPerPixel: 32, bytesPerRow: w * 4,
                       space: CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB(),
                       bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.premultipliedLast.rawValue),
                       provider: provider, decode: nil, shouldInterpolate: true, intent: .defaultIntent)
    }

    /// `image` drawn into RGBA8, `width` × `height`, sRGB, on white (a JPEG has no alpha).
    static func rgba(_ image: CGImage, width: Int, height: Int) -> Data? {
        guard width > 0, height > 0 else { return nil }
        var data = Data(count: width * height * 4)
        let drawn: Bool = data.withUnsafeMutableBytes { raw in
            guard let ctx = CGContext(data: raw.baseAddress, width: width, height: height, bitsPerComponent: 8,
                                      bytesPerRow: width * 4,
                                      space: CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB(),
                                      bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
            else { return false }
            ctx.setFillColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1))
            ctx.fill(CGRect(x: 0, y: 0, width: width, height: height))
            ctx.interpolationQuality = .high
            ctx.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
            return true
        }
        return drawn ? data : nil
    }

    /// `w` × `h` scaled so the longest side is at most `longest`, never up.
    static func fit(_ w: Int, _ h: Int, _ longest: Int) -> (Int, Int) {
        let side = max(w, h)
        if side <= longest || side <= 0 { return (max(w, 1), max(h, 1)) }
        return (max(w * longest / side, 1), max(h * longest / side, 1))
    }

    static func rank(_ t: SafetyTier) -> Int {
        switch t {
        case .clear: 0
        case .sensitive: 1
        case .explicit: 2
        }
    }

    // MARK: - Sending

    /// A JPEG of `image` re-encoded in the sandbox, at most the send limit's
    /// longest side, and its small blurred preview: the file to send.
    /// The user's own photo decoded upright and scaled down by ImageIO (no
    /// sandbox: it is theirs); none of its metadata goes further. Used for a
    /// pick from the picker and for a photo shared from another app.
    static func upright(_ source: CGImageSource, longest: Int) -> CGImage? {
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: longest,
            kCGImageSourceShouldCacheImmediately: true,
        ]
        return CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary)
    }

    func preparePhoto(_ image: CGImage) async throws -> OutgoingFile {
        let (w, h) = Self.fit(image.width, image.height, Int(mediaSendLimits().longestSide))
        guard let pixels = Self.rgba(image, width: w, height: h) else { throw MediaServiceError.cannotPrepare }
        let jpeg = try await encode(w, h, pixels)
        return OutgoingFile(kind: .image, content: jpeg, preview: try await previewJPEG(image),
                            width: UInt32(w), height: UInt32(h), durationMs: 0, name: "")
    }

    /// A small blurred JPEG of `image`, for the message before the file arrives.
    func previewJPEG(_ image: CGImage) async throws -> Data {
        let (pw, ph) = Self.fit(image.width, image.height, Self.previewSide)
        guard let small = Self.rgba(image, width: pw, height: ph) else { throw MediaServiceError.cannotPrepare }
        return try await encode(pw, ph, try safetyBlur(width: UInt32(pw), height: UInt32(ph), rgba: small))
    }

    private func encode(_ w: Int, _ h: Int, _ rgba: Data) async throws -> Data {
        let input = try mediaImageInput(width: UInt32(w), height: UInt32(h), rgba: rgba)
        guard case let .bytes(jpeg) = try await run(.encodeJpeg, input) else { throw MediaServiceError.unexpectedOutput }
        return jpeg
    }
}

/// At most `slots` jobs at once; the rest wait their turn. Each job runs off
/// the caller's thread (the sandbox call blocks until its job ends).
actor JobGate {
    private var free: Int
    private var waiting: [CheckedContinuation<Void, Never>] = []

    init(slots: Int) { free = slots }

    func run<T: Sendable>(_ job: @escaping @Sendable () throws -> T) async throws -> T {
        await acquire()
        defer { release() }
        return try await Task.detached(priority: .userInitiated) { try job() }.value
    }

    private func acquire() async {
        if free > 0 {
            free -= 1
            return
        }
        await withCheckedContinuation { waiting.append($0) }
    }

    private func release() {
        if waiting.isEmpty { free += 1 } else { waiting.removeFirst().resume() }
    }
}

import CoreGraphics
import Foundation
import HQChatCore
import ImageIO

/// How a message's file is shown.
enum Shown {
    case image(Picture)
    case video(Clip)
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

/// One decoded frame of a video and when it plays.
struct VideoFrame {
    let atUs: Int64
    let image: CGImage
}

/// A video, checked before it plays (see `MediaService.clip`).
struct Clip {
    let poster: Picture
    let frames: Int
    let durationUs: Int64
    /// Frames one decode run brings, about a second.
    let perRun: Int
    /// Decodes `count` frames from `first`, blurred as the poster is.
    let play: @Sendable (_ first: Int, _ count: Int) async throws -> [VideoFrame]
    /// A fresh player for its sound, or nil for a silent video.
    let sound: (@Sendable () -> ClipSound)?
}

/// A video's sound, whose position is the clip's clock.
protocol ClipSound: AnyObject {
    func start(fromUs: Int64) async throws
    /// Where the sound is, or nil before it plays.
    func positionUs() -> Int64?
    func stop()
}

enum MediaServiceError: Error {
    case sandboxUnavailable
    case unexpectedOutput
    case streamFailed
    case videoTooLong
    case cannotPrepare
}

/// Media on iOS and macOS. Someone else's file is decoded only in the core's
/// WebAssembly sandbox (a fresh instance per job, in this process: iOS starts
/// no child processes), rated by the safety engine in the core, and blurred
/// by the core before any of its pixels reach an image. The user's own photo
/// or video comes from the system picker, which runs outside the app, and is
/// re-encoded (a photo in the sandbox, a video by the core) before it is
/// sent: no metadata survives.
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
    private var proven: Bool?
    private var loadedClassifier: SafetyEngine?

    private static let pictureCacheCount = 24
    private static let previewSide = 32
    private static let maxRun = 30
    private static let spanUs: Int64 = 5_000_000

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
                return .video(try await clip(m, clear: clear))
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
        } catch MediaServiceError.streamFailed {
            // Not fetched: the message's state says why, and a tap tries again.
            return nil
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

    /// A video, checked before it plays: its size and length from the
    /// sandbox, then every keyframe, scaled down, rated by the safety engine.
    /// One flagged keyframe blurs the whole video, poster and every frame.
    /// Someone else's video streams: only its head and its keyframes are
    /// fetched before the poster shows, then each run and span of sound as it
    /// plays, every byte checked by the core before a job sees it.
    private func clip(_ m: ChatMessage, clear: Bool) async throws -> Clip {
        let wantClear = m.isOutgoing || (clear && !neverShow())
        let video = mediaVideoLimits()
        let source = VideoSource(store: store, message: m)
        let head = try await source.file([source.head])
        guard case let .bytes(probe) = try await run(.probeVideo, head, limits: video),
              let info = mediaVideoInfo(bytes: probe)
        else { throw MediaServiceError.unexpectedOutput }
        let keyFile = try await source.file(try await ranges(source, .keyframes, head))
        guard case let .video(kw, kh, times, keyPixels) = try await run(.videoKeyframes, keyFile, limits: video),
              !times.isEmpty
        else { throw MediaServiceError.unexpectedOutput }
        let keyBytes = Int(kw) * Int(kh) * 4
        let frames = (0 ..< times.count).map { keyPixels.subdata(in: $0 * keyBytes ..< ($0 + 1) * keyBytes) }
        var tier = SafetyTier.clear
        if !m.isOutgoing {
            let engine = try classifier()
            for f in frames {
                let t = try engine.review(width: kw, height: kh, rgba: f).tier
                if Self.rank(t) > Self.rank(tier) { tier = t }
            }
        }
        let blurred = tier != .clear && !wantClear
        let shown: @Sendable (UInt32, UInt32, Data) throws -> CGImage = { w, h, rgba in
            let pixels = blurred ? try safetyBlur(width: w, height: h, rgba: rgba) : rgba
            guard let image = Self.image(w, h, pixels) else { throw MediaServiceError.unexpectedOutput }
            return image
        }
        let poster = Picture(image: try shown(kw, kh, frames[0]), tier: tier, blurred: blurred)
        let frameBytes = Int64(info.width) * Int64(info.height) * 4
        let perRun = Int(max(1, min(Int64(Self.maxRun), Int64(video.maxOutputBytes) / max(frameBytes, 1))))
        let play: @Sendable (Int, Int) async throws -> [VideoFrame] = { [self] first, count in
            let want = VideoWant.run(first: UInt32(first), count: UInt32(count))
            let file = try await source.file(try await ranges(source, want, head))
            let input = try mediaVideoDecodeInput(first: UInt32(first), count: UInt32(count), file: file)
            guard case let .video(w, h, at, pixels) = try await run(.decodeVideo, input, limits: video) else {
                throw MediaServiceError.unexpectedOutput
            }
            let size = Int(w) * Int(h) * 4
            return try at.enumerated().map { i, us in
                VideoFrame(atUs: Int64(us), image: try shown(w, h, pixels.subdata(in: i * size ..< (i + 1) * size)))
            }
        }
        let duration = Int64(info.durationUs)
        let span: @Sendable (Int64, Int64) async throws -> MediaPcm = { [self] from, until in
            let want = VideoWant.audio(fromUs: UInt64(from), untilUs: UInt64(until))
            let file = try await source.file(try await ranges(source, want, head))
            let input = try mediaAudioInput(fromUs: UInt64(from), untilUs: UInt64(until), file: file)
            guard case let .bytes(bytes) = try await run(.decodeAudio, input, limits: video),
                  let pcm = mediaAudio(bytes: bytes)
            else { throw MediaServiceError.unexpectedOutput }
            return pcm
        }
        let rate = Int(info.audioRate), channels = Int(info.audioChannels), spanUs = Self.spanUs
        var sound: (@Sendable () -> ClipSound)?
        if rate > 0 {
            sound = { PCMSound(rate: rate, channels: channels, durationUs: duration, spanUs: spanUs, span: span) }
        }
        return Clip(poster: poster, frames: Int(info.frames), durationUs: duration, perRun: perRun,
                    play: play, sound: sound)
    }

    /// The head and the ranges a job wants, as the sandbox reads the index;
    /// the whole file needs none.
    private func ranges(_ source: VideoSource, _ want: VideoWant, _ head: Data) async throws -> [MediaRange] {
        if source.isWhole { return [source.head] }
        let input = try mediaVideoRangesInput(want: want, file: head)
        guard case let .bytes(bytes) = try await run(.videoRanges, input, limits: mediaVideoLimits()),
              let more = mediaVideoRanges(bytes: bytes)
        else { throw MediaServiceError.unexpectedOutput }
        return [source.head] + more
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

/// Where a video's bytes come from, as a sandbox job takes its file: the
/// sealed copy here when there is one (the user's own video, or one fetched
/// in full), or the parts the core streamed and checked.
private struct VideoSource: Sendable {
    let store: ChatStore
    let message: ChatMessage
    let head = MediaRange(start: 0, len: mediaVideoHeadBytes())
    let whole: Data?

    init(store: ChatStore, message: ChatMessage) {
        self.store = store
        self.message = message
        whole = store.mediaContent(message.peer, message.id).flatMap {
            try? mediaVideoFile(len: UInt64($0.count), parts: [MediaPart(start: 0, bytes: $0)])
        }
    }

    var isWhole: Bool { whole != nil }

    func file(_ ranges: [MediaRange]) async throws -> Data {
        if let whole { return whole }
        guard !message.isOutgoing, await store.streamMedia(message.peer, message.id, ranges),
              let parts = store.mediaParts(message.peer, message.id, ranges)
        else { throw MediaServiceError.streamFailed }
        return parts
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

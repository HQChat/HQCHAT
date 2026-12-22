import AVFoundation
import CoreGraphics
import Foundation
import UniformTypeIdentifiers

/// A checked video's bytes, held in memory and handed to AVFoundation as it
/// asks for them: the opened file is never written to disk. The system's
/// player and frame grabber read it through `asset`, which keeps this
/// object alive.
final class VideoBytes: NSObject, AVAssetResourceLoaderDelegate, @unchecked Sendable {
    /// Seconds between the stills the safety engine rates.
    static let stillEvery = 2.0
    /// The longest side of a still, as the safety engine takes it.
    static let stillSide = 448
    /// The longest side of the poster.
    static let posterSide = 960

    private let data: Data
    private static let queue = DispatchQueue(label: "app.hqchat.video-bytes")
    private static let url = URL(string: "hqchat-video://memory/video.mp4")

    let asset: AVURLAsset

    init?(_ data: Data) {
        guard let url = Self.url else { return nil }
        self.data = data
        asset = AVURLAsset(url: url)
        super.init()
        asset.resourceLoader.setDelegate(self, queue: Self.queue)
        objc_setAssociatedObject(asset, &Self.owner, self, .OBJC_ASSOCIATION_RETAIN)
    }

    private static var owner = 0

    func resourceLoader(_: AVAssetResourceLoader,
                        shouldWaitForLoadingOfRequestedResource request: AVAssetResourceLoadingRequest) -> Bool {
        if let info = request.contentInformationRequest {
            info.contentType = UTType.mpeg4Movie.identifier
            info.contentLength = Int64(data.count)
            info.isByteRangeAccessSupported = true
        }
        if let wanted = request.dataRequest {
            let start = Int(clamping: wanted.currentOffset)
            let end = wanted.requestsAllDataToEndOfResource
                ? data.count
                : min(start.addingReportingOverflow(wanted.requestedLength).partialValue, data.count)
            guard start >= 0, start <= end, end <= data.count else {
                request.finishLoading(with: MediaServiceError.unexpectedOutput)
                return true
            }
            wanted.respond(with: data.subdata(in: start ..< end))
        }
        request.finishLoading()
        return true
    }

    /// Whether this device can play it: an AV1 video from an older HQChat
    /// plays only where the system decodes AV1.
    func playable() async -> Bool {
        (try? await asset.load(.isPlayable)) ?? false
    }

    /// The frame at the start, upright, for the poster.
    func poster() async throws -> CGImage {
        try await still(at: 0, side: Self.posterSide)
    }

    /// A frame every `stillEvery` seconds from the start to `durationUs`,
    /// upright and scaled down, for the safety engine.
    func stills(durationUs: Int64) async throws -> [CGImage] {
        var images: [CGImage] = []
        var at = 0.0
        let end = Double(durationUs) / 1_000_000
        repeat {
            try Task.checkCancellation()
            images.append(try await still(at: at, side: Self.stillSide))
            at += Self.stillEvery
        } while at < end
        return images
    }

    private func still(at seconds: Double, side: Int) async throws -> CGImage {
        let generator = AVAssetImageGenerator(asset: asset)
        generator.appliesPreferredTrackTransform = true
        generator.maximumSize = CGSize(width: side, height: side)
        // The frame within a step of the time asked, not only the nearest
        // keyframe: a file with one keyframe is still looked at throughout.
        let slack = CMTime(seconds: Self.stillEvery / 2, preferredTimescale: 600)
        generator.requestedTimeToleranceBefore = slack
        generator.requestedTimeToleranceAfter = slack
        return try await generator.image(at: CMTime(seconds: seconds, preferredTimescale: 600)).image
    }
}

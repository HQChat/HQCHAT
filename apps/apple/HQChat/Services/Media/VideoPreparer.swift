import AVFoundation
import CoreMedia
import Foundation
import HQChatCore

/// The picked video, exported by the system (the user's pick, so no
/// sandbox) to H.264 and AAC in an MP4 that every phone plays. Only its
/// picture and its first sound track go into the export, up to the longest
/// length HQChat sends, so nothing else of the original (location, device,
/// other tracks) is carried over. The result is checked as the receiver
/// will check it before it is sent, and stays a file: the core reads it from
/// the disk a piece at a time (`OutgoingFile.path`), and whoever sends it
/// removes it.
struct VideoPreparer {
    let media: MediaService

    /// The system's export: at most 1280 × 720, upright. The preset with
    /// the short side the core names (`videoSendLimits().shortSide`).
    private static let preset = AVAssetExportPreset1280x720
    /// Bits a second the export is held to, picture and sound together:
    /// the core's number, the same on every phone.
    private static let bitsPerSecond = Double(videoSendLimits().bitrate)

    /// `progress` hears how far the export is, from 0 to 1. Cancelling the
    /// task stops the export and leaves no file.
    func prepare(_ url: URL, progress: @escaping @Sendable (Double) -> Void = { _ in }) async throws -> OutgoingFile {
        let asset = AVURLAsset(url: url)
        let duration = try await asset.load(.duration)
        let longest = Double(videoSendLimits().maxDurationMs) / 1000
        // A minute and a few frames is still a minute: the first 60 s go.
        if duration.seconds > longest + 1 { throw MediaServiceError.videoTooLong }
        let out = FileManager.default.temporaryDirectory
            .appendingPathComponent(UUID().uuidString).appendingPathExtension("mp4")
        do {
            try await export(asset, first: min(duration.seconds, longest), to: out, progress: progress)
            try Task.checkCancellation()
            return try await checked(out)
        } catch {
            try? FileManager.default.removeItem(at: out)
            throw error
        }
    }

    /// The export at `out`, checked and described, with its blurred preview.
    private func checked(_ out: URL) async throws -> OutgoingFile {
        // Mapped for the check and the first frame, not kept: what goes to
        // the core is where the export is.
        let content = try Data(contentsOf: out, options: .alwaysMapped)
        guard let info = try await media.checkedVideo(content), let video = VideoBytes(content) else {
            throw MediaServiceError.cannotPrepare
        }
        let poster = try await video.poster()
        // The export stands upright; if a file ever keeps a turn instead, the
        // poster says which way it shows.
        let turned = (poster.width > poster.height) != (info.width > info.height)
        return OutgoingFile(kind: .video, content: Data(), preview: try await media.previewJPEG(poster),
                            width: turned ? info.height : info.width, height: turned ? info.width : info.height,
                            durationMs: UInt32(clamping: info.durationUs / 1000), name: "", path: out.path)
    }

    private func export(_ asset: AVAsset, first seconds: Double, to out: URL,
                        progress: @escaping @Sendable (Double) -> Void) async throws {
        guard let picture = try await asset.loadTracks(withMediaType: .video).first else {
            throw MediaServiceError.cannotPrepare
        }
        let range = CMTimeRange(start: .zero, duration: CMTime(seconds: seconds, preferredTimescale: 600))
        let composition = AVMutableComposition()
        guard let video = composition.addMutableTrack(withMediaType: .video,
                                                      preferredTrackID: kCMPersistentTrackID_Invalid)
        else { throw MediaServiceError.cannotPrepare }
        try video.insertTimeRange(range, of: picture, at: .zero)
        video.preferredTransform = try await picture.load(.preferredTransform)
        // A video with no sound, or sound that can't be laid in, goes silent.
        if let sound = try? await asset.loadTracks(withMediaType: .audio).first,
           let audio = composition.addMutableTrack(withMediaType: .audio,
                                                   preferredTrackID: kCMPersistentTrackID_Invalid) {
            do {
                try audio.insertTimeRange(range, of: sound, at: .zero)
            } catch {
                composition.removeTrack(audio)
            }
        }
        guard let session = AVAssetExportSession(asset: composition, presetName: Self.preset) else {
            throw MediaServiceError.cannotPrepare
        }
        session.shouldOptimizeForNetworkUse = true
        session.metadataItemFilter = .forSharing()
        session.fileLengthLimit = Int64(seconds * Self.bitsPerSecond / 8)
        let watching = Task {
            for await state in session.states(updateInterval: 0.25) {
                if case let .exporting(now) = state { progress(now.fractionCompleted) }
            }
        }
        defer { watching.cancel() }
        try await session.export(to: out, as: .mp4)
        // All of it: said here, as a short export ends between two reports.
        progress(1)
    }
}

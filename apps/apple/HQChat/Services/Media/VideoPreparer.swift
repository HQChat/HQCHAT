import AVFoundation
import CoreMedia
import Foundation
import HQChatCore

/// The picked video, decoded by AVFoundation (the user's pick, so no
/// sandbox), its frames handed to the core, which turns them upright, scales
/// them, encodes them to AV1 and writes a metadata-free MP4, with a blurred
/// preview of the first frame. Its sound, when mono or stereo at a rate AAC
/// takes, is decoded by AVFoundation and encoded to AAC-LC by the platform's
/// encoder; the core checks each frame and muxes it. Sound in any other
/// layout is left out and the video goes silent.
struct VideoPreparer {
    let media: MediaService

    /// The rates the core sends sound at (AAC's, 8 to 48 kHz), by their
    /// index in the AAC frequency table.
    private static let soundRates: [Int: UInt8] = [
        48000: 3, 44100: 4, 32000: 5, 24000: 6, 22050: 7, 16000: 8, 12000: 9, 11025: 10, 8000: 11,
    ]

    func prepare(_ url: URL) async throws -> OutgoingFile {
        let asset = AVURLAsset(url: url)
        let duration = try await asset.load(.duration)
        let longest = Double(videoSendLimits().maxDurationMs) / 1000
        // A minute and a few frames is still a minute: the core keeps the first 60 s.
        if duration.seconds > longest + 1 { throw MediaServiceError.videoTooLong }
        guard let track = try await asset.loadTracks(withMediaType: .video).first else {
            throw MediaServiceError.cannotPrepare
        }
        let transform = try await track.load(.preferredTransform)
        let size = try await track.load(.naturalSize)
        let encoder = try await Task.detached(priority: .userInitiated) {
            try Self.decodeFrames(asset: asset, track: track, size: size, rotation: Self.rotation(transform))
        }.value
        if let audio = try? await asset.loadTracks(withMediaType: .audio).first,
           let format = try? await audio.load(.formatDescriptions).first,
           let basic = CMAudioFormatDescriptionGetStreamBasicDescription(format)?.pointee {
            try? await Task.detached(priority: .userInitiated) {
                try Self.addSound(asset: asset, track: audio, format: basic, into: encoder, longest: longest)
            }.value
        }
        let done = try await Task.detached(priority: .userInitiated) { try encoder.finish() }.value
        guard let poster = MediaService.image(done.width, done.height, done.poster) else {
            throw MediaServiceError.cannotPrepare
        }
        return OutgoingFile(kind: .video, content: done.mp4, preview: try await media.previewJPEG(poster),
                            width: done.width, height: done.height, durationMs: done.durationMs, name: "")
    }

    /// Clockwise degrees the track's transform turns its frames by.
    private static func rotation(_ t: CGAffineTransform) -> UInt32 {
        let degrees = Int((atan2(t.b, t.a) * 180 / .pi).rounded())
        return UInt32(((degrees % 360) + 360) % 360 / 90 * 90)
    }

    /// The track's frames as planar 4:2:0, to a new encoder, until the end or
    /// a full minute.
    private static func decodeFrames(asset: AVAsset, track: AVAssetTrack, size: CGSize,
                                     rotation: UInt32) throws -> VideoEncoder {
        let reader = try AVAssetReader(asset: asset)
        let output = AVAssetReaderTrackOutput(track: track, outputSettings: [
            kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_420YpCbCr8Planar,
        ])
        output.alwaysCopiesSampleData = false
        guard reader.canAdd(output) else { throw MediaServiceError.cannotPrepare }
        reader.add(output)
        guard reader.startReading() else { throw reader.error ?? MediaServiceError.cannotPrepare }
        defer { reader.cancelReading() }
        var encoder: VideoEncoder?
        while let sample = output.copyNextSampleBuffer() {
            try Task.checkCancellation()
            guard let pixels = CMSampleBufferGetImageBuffer(sample) else { continue }
            let at = max(CMSampleBufferGetPresentationTimeStamp(sample).seconds, 0)
            let atUs = UInt64(at * 1_000_000)
            let enc = try encoder ?? VideoEncoder(width: UInt32(CVPixelBufferGetWidth(pixels)),
                                                  height: UInt32(CVPixelBufferGetHeight(pixels)),
                                                  rotation: rotation)
            encoder = enc
            if enc.full() { break }
            if enc.wants(atUs: atUs) { try enc.push(frame: frame(pixels, atUs: atUs)) }
        }
        guard let encoder else { throw MediaServiceError.cannotPrepare }
        return encoder
    }

    /// A decoded frame's planes as AVFoundation lays them out; the core checks
    /// them before any read.
    private static func frame(_ buffer: CVPixelBuffer, atUs: UInt64) throws -> SourceFrame {
        guard CVPixelBufferGetPlaneCount(buffer) == 3 else { throw MediaServiceError.cannotPrepare }
        CVPixelBufferLockBaseAddress(buffer, .readOnly)
        defer { CVPixelBufferUnlockBaseAddress(buffer, .readOnly) }
        func plane(_ i: Int) throws -> SourcePlane {
            guard let base = CVPixelBufferGetBaseAddressOfPlane(buffer, i) else { throw MediaServiceError.cannotPrepare }
            let stride = CVPixelBufferGetBytesPerRowOfPlane(buffer, i)
            let rows = CVPixelBufferGetHeightOfPlane(buffer, i)
            return SourcePlane(bytes: Data(bytes: base, count: stride * rows), rowStride: UInt32(stride), pixelStride: 1)
        }
        return SourceFrame(width: UInt32(CVPixelBufferGetWidth(buffer)), height: UInt32(CVPixelBufferGetHeight(buffer)),
                           left: 0, top: 0, y: try plane(0), u: try plane(1), v: try plane(2), atUs: atUs)
    }

    /// The pick's sound, decoded by AVFoundation and encoded to AAC-LC by the
    /// platform, into `video`. A layout the encoder can't take (more than two
    /// channels, an odd rate) leaves the video silent rather than refusing it.
    private static func addSound(asset: AVAsset, track: AVAssetTrack, format basic: AudioStreamBasicDescription,
                                 into video: VideoEncoder, longest: Double) throws {
        let rate = Int(basic.mSampleRate)
        let channels = Int(basic.mChannelsPerFrame)
        guard (1 ... 2).contains(channels), let rateIndex = soundRates[rate] else { return }
        guard let pcmFormat = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: Double(rate),
                                            channels: AVAudioChannelCount(channels), interleaved: true)
        else { return }
        var aacDescription = AudioStreamBasicDescription(
            mSampleRate: Double(rate), mFormatID: kAudioFormatMPEG4AAC,
            mFormatFlags: AudioFormatFlags(MPEG4ObjectID.AAC_LC.rawValue), mBytesPerPacket: 0, mFramesPerPacket: 1024,
            mBytesPerFrame: 0, mChannelsPerFrame: UInt32(channels), mBitsPerChannel: 0, mReserved: 0)
        guard let aacFormat = AVAudioFormat(streamDescription: &aacDescription),
              let converter = AVAudioConverter(from: pcmFormat, to: aacFormat)
        else { return }
        converter.bitRate = Int(videoSendLimits().audioBitratePerChannel) * channels

        let reader = try AVAssetReader(asset: asset)
        reader.timeRange = CMTimeRange(start: .zero, duration: CMTime(seconds: longest, preferredTimescale: 1000))
        let output = AVAssetReaderTrackOutput(track: track, outputSettings: [
            AVFormatIDKey: kAudioFormatLinearPCM, AVLinearPCMBitDepthKey: 16, AVLinearPCMIsFloatKey: false,
            AVLinearPCMIsBigEndianKey: false, AVLinearPCMIsNonInterleaved: false,
            AVSampleRateKey: rate, AVNumberOfChannelsKey: channels,
        ])
        guard reader.canAdd(output) else { return }
        reader.add(output)
        guard reader.startReading() else { return }
        defer { reader.cancelReading() }

        // AudioSpecificConfig for AAC-LC: object type 2, the rate's index, the channels.
        let asc = Data([UInt8(2 << 3) | (rateIndex >> 1), ((rateIndex & 1) << 7) | (UInt8(channels) << 3)])
        try video.setAudio(config: asc)

        var ended = false
        var pending: AVAudioPCMBuffer?
        var packets: UInt64 = 0
        let frameUs = 1024.0 * 1_000_000 / Double(rate)
        while true {
            let out = AVAudioCompressedBuffer(format: aacFormat, packetCapacity: 8,
                                              maximumPacketSize: converter.maximumOutputPacketSize)
            var error: NSError?
            let status = converter.convert(to: out, error: &error) { _, inputStatus in
                if let next = pending {
                    pending = nil
                    inputStatus.pointee = .haveData
                    return next
                }
                if ended {
                    inputStatus.pointee = .endOfStream
                    return nil
                }
                guard let sample = output.copyNextSampleBuffer(), let buffer = Self.pcm(sample, format: pcmFormat) else {
                    ended = true
                    inputStatus.pointee = .endOfStream
                    return nil
                }
                inputStatus.pointee = .haveData
                return buffer
            }
            if status == .error { throw error ?? MediaServiceError.cannotPrepare }
            for i in 0 ..< Int(out.packetCount) {
                guard let d = out.packetDescriptions?[i] else { continue }
                let bytes = Data(bytes: out.data.advanced(by: Int(d.mStartOffset)), count: Int(d.mDataByteSize))
                if !bytes.isEmpty {
                    try video.pushAudio(frame: bytes, atUs: UInt64(Double(packets) * frameUs))
                }
                packets += 1
            }
            if status == .endOfStream { break }
        }
    }

    /// A sample of interleaved 16-bit PCM as a buffer the converter takes.
    private static func pcm(_ sample: CMSampleBuffer, format: AVAudioFormat) -> AVAudioPCMBuffer? {
        let frames = AVAudioFrameCount(CMSampleBufferGetNumSamples(sample))
        guard frames > 0, let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: frames) else { return nil }
        buffer.frameLength = frames
        let status = CMSampleBufferCopyPCMDataIntoAudioBufferList(sample, at: 0, frameCount: Int32(frames),
                                                                  into: buffer.mutableAudioBufferList)
        return status == noErr ? buffer : nil
    }
}

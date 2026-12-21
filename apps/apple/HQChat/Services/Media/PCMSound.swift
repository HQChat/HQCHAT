import AVFoundation
import Foundation
import HQChatCore

/// A video's sound through AVAudioEngine, decoded in the sandbox in spans a
/// few seconds long, the next one while the current one plays. Its playback
/// position is the clip's clock.
final class PCMSound: ClipSound, @unchecked Sendable {
    private let rate: Int
    private let channels: Int
    private let durationUs: Int64
    private let spanUs: Int64
    private let span: @Sendable (Int64, Int64) async throws -> MediaPcm
    private let engine = AVAudioEngine()
    private let player = AVAudioPlayerNode()
    private let format: AVAudioFormat
    private let lock = NSLock()
    private var fromUs: Int64 = 0
    private var feeding: Task<Void, Never>?
    private var playing = false

    init(rate: Int, channels: Int, durationUs: Int64, spanUs: Int64,
         span: @escaping @Sendable (Int64, Int64) async throws -> MediaPcm) {
        self.rate = rate
        self.channels = max(1, min(channels, 2))
        self.durationUs = durationUs
        self.spanUs = spanUs
        self.span = span
        format = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: Double(rate),
                               channels: AVAudioChannelCount(self.channels), interleaved: false)
            ?? AVAudioFormat(standardFormatWithSampleRate: Double(rate), channels: 1)!
    }

    func start(fromUs: Int64) async throws {
        lock.withLock { self.fromUs = fromUs }
        let first = try await span(fromUs, min(fromUs + spanUs, durationUs))
        #if os(iOS)
        try? AVAudioSession.sharedInstance().setCategory(.playback, mode: .moviePlayback)
        try? AVAudioSession.sharedInstance().setActive(true)
        #endif
        engine.attach(player)
        engine.connect(player, to: engine.mainMixerNode, format: format)
        try engine.start()
        // Whole AAC frames come back: skip what plays before where each span picks up.
        var written = fromUs * Int64(rate) / 1_000_000
        written = schedule(first, from: written)
        player.play()
        lock.withLock { playing = true }
        let rate = Int64(self.rate)
        feeding = Task { [weak self, spanUs, durationUs, span] in
            var at = min(fromUs + spanUs, durationUs)
            while at < durationUs, !Task.isCancelled {
                let until = min(at + spanUs, durationUs)
                guard let pcm = try? await span(at, until), let self, !Task.isCancelled else { return }
                written = self.schedule(pcm, from: written)
                at = until
                // Stay about one span ahead of what plays.
                while !Task.isCancelled, let now = self.positionUs(), written * 1_000_000 / rate - now > spanUs {
                    try? await Task.sleep(nanoseconds: 250_000_000)
                }
            }
        }
    }

    /// Queues the part of `pcm` from sample `from` on; returns where the
    /// sound now ends, in samples.
    private func schedule(_ pcm: MediaPcm, from: Int64) -> Int64 {
        let frameBytes = 2 * channels
        let start = Int64(pcm.startUs) * Int64(rate) / 1_000_000
        let total = pcm.samples.count / frameBytes
        let skip = Int(max(0, min(from - start, Int64(total))))
        let count = total - skip
        guard count > 0, let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(count)),
              let out = buffer.floatChannelData
        else { return max(from, start + Int64(total)) }
        buffer.frameLength = AVAudioFrameCount(count)
        pcm.samples.withUnsafeBytes { raw in
            let s16 = raw.bindMemory(to: Int16.self)
            for i in 0 ..< count {
                for c in 0 ..< channels {
                    // Interleaved little-endian 16-bit in, planar float out.
                    out[c][i] = Float(Int16(littleEndian: s16[(skip + i) * channels + c])) / 32768
                }
            }
        }
        player.scheduleBuffer(buffer)
        return max(from, start + Int64(total))
    }

    func positionUs() -> Int64? {
        guard lock.withLock({ playing }), let node = player.lastRenderTime,
              let time = player.playerTime(forNodeTime: node)
        else { return nil }
        return lock.withLock { fromUs } + Int64(Double(time.sampleTime) * 1_000_000 / time.sampleRate)
    }

    func stop() {
        feeding?.cancel()
        lock.withLock { playing = false }
        player.stop()
        engine.stop()
    }
}

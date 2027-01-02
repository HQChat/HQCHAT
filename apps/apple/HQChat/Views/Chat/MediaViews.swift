import AVFoundation
import AVKit
import HQChatCore
import SwiftUI

/// Media kinds in words, lowercase like the rest of the app's chrome.
enum MediaWords {
    static func label(_ kind: MediaKind) -> String {
        switch kind {
        case .image: "photo"
        case .video: "video"
        case .audio: "voice note"
        case .document: "document"
        case .text: "text file"
        }
    }

    static func plural(_ kind: MediaKind) -> String {
        switch kind {
        case .image: "photos"
        case .video: "videos"
        case .audio: "voice notes"
        case .document: "documents"
        case .text: "text files"
        }
    }

    static func size(_ bytes: UInt64) -> String {
        bytes < 1_000_000 ? "\(max(bytes / 1000, 1)) kB" : String(format: "%.1f MB", Double(bytes) / 1_000_000)
    }

    static func failure(_ reason: MediaFailure) -> String {
        switch reason {
        case .gone: "no longer available"
        case .network: "couldn't download · tap to retry"
        case .corrupt: "damaged in transit · tap to retry"
        }
    }

    static func time(_ us: Int64) -> String {
        let s = (us + 500_000) / 1_000_000
        return String(format: "%d:%02d", s / 60, s % 60)
    }
}

/// A message's file, in its bubble: an opt-in first, then the file as the
/// core lets it be shown.
struct MediaBlock: View {
    let message: ChatMessage
    let summary: MediaSummary
    let contact: Contact
    let state: ChatStore.MediaState?
    /// How far the upload of this outgoing file is, from 0 to 1; nil when
    /// none is under way.
    var sending: Double?
    let media: MediaService
    let allow: (MediaKind) -> Void
    let fetch: () -> Void

    var body: some View {
        let kind = summary.kind
        if !message.isOutgoing, !contact.mediaAllowed.contains(kind) {
            OptInCard(name: contact.username, kind: kind) { allow(kind) }
        } else if !message.isOutgoing, kind == .video, state != .ready {
            // A tap fetches it whole: it is checked and opened once it is here.
            TapToLoad(summary: summary, state: state, fetch: fetch)
        } else {
            VStack(alignment: .leading, spacing: 6) {
                FileView(message: message, summary: summary, state: state, media: media, fetch: fetch)
                if message.isOutgoing, let sending { SendingBar(fraction: sending) }
            }
        }
    }
}

/// How far an outgoing file's upload is, under the file.
private struct SendingBar: View {
    let fraction: Double

    var body: some View {
        let percent = Int((min(max(fraction, 0), 1) * 100).rounded())
        VStack(alignment: .leading, spacing: 4) {
            ProgressView(value: min(max(fraction, 0), 1))
                .tint(HQColor.green)
                .accessibilityHidden(true)
            Text("sending · \(percent)%")
                .font(HQFont.mono(13))
                .foregroundColor(HQColor.textSecond)
        }
        .frame(width: 260, alignment: .leading)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("sending, \(percent) percent")
        .accessibilityIdentifier("sending-progress")
    }
}

/// Nothing of theirs is fetched, previewed or opened before the receiver
/// allows the type.
private struct OptInCard: View {
    let name: String
    let kind: MediaKind
    let allow: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("@\(name) sent a \(MediaWords.label(kind))")
                .font(HQFont.mono(14, weight: .bold))
                .foregroundColor(HQColor.purpleLight)
            Text("\(MediaWords.plural(kind).capitalized) from @\(name) are off: nothing of it is downloaded until you allow them. You can stop them again from @\(name)'s screen.")
                .font(HQFont.ui(14))
                .foregroundColor(HQColor.textSecond)
                .fixedSize(horizontal: false, vertical: true)
            Button(action: allow) {
                Text("allow \(MediaWords.plural(kind)) from @\(name)")
            }
            .buttonStyle(HQCompactButtonStyle(look: .accent(HQColor.purpleLight)))
            .accessibilityIdentifier("opt-in:\(MediaWords.label(kind))")
        }
        .padding(14)
        .frame(maxWidth: 290, alignment: .leading)
        .background(HQColor.surface)
        .overlay(Rectangle().stroke(HQColor.purpleLight.opacity(0.55), lineWidth: 1))
    }
}

/// A video is never fetched or decoded on its own: the receiver taps.
private struct TapToLoad: View {
    let summary: MediaSummary
    let state: ChatStore.MediaState?
    let fetch: () -> Void

    var body: some View {
        let size = MediaWords.size(summary.blobLen)
        let line: String = switch state {
        case .fetching: "loading video · \(size)"
        case let .failed(reason): MediaWords.failure(reason)
        default: "video · \(size) · tap to load"
        }
        Button(action: fetch) {
            ZStack {
                HQColor.surface
                VStack(spacing: 10) {
                    HQIconCap(systemName: state == .fetching ? "arrow.down" : "play.fill", tint: HQColor.green)
                    Text(line)
                        .font(HQFont.mono(13, weight: .medium))
                        .foregroundColor(HQColor.textPrimary)
                        .multilineTextAlignment(.center)
                }
                .padding(8)
            }
            .frame(width: 260)
            .aspectRatio(16 / 9, contentMode: .fit)
            .overlay(Rectangle().stroke(HQColor.controlBorder, lineWidth: 1))
        }
        .buttonStyle(.plain)
        .disabled(state == .fetching)
        .accessibilityIdentifier("tap-to-load")
    }
}

private struct FileView: View {
    let message: ChatMessage
    let summary: MediaSummary
    let state: ChatStore.MediaState?
    let media: MediaService
    let fetch: () -> Void

    @State private var clear = false
    @State private var shown: Shown?
    @State private var preview: CGImage?
    @State private var confirming = false
    private var isVideo: Bool { summary.kind == .video }

    /// What opens the file again: a fetch landing (or failing), and "show
    /// anyway".
    private var openKey: String { "\(message.id):\(String(describing: state)):\(clear)" }

    var body: some View {
        content
            .task(id: openKey) {
                shown = await media.show(message, clear: clear || message.isOutgoing || media.shownAnyway(message.id))
            }
            .task(id: message.id) {
                if !summary.preview.isEmpty { preview = await media.preview(summary) }
            }
            .confirmationDialog(isVideo ? "Show this video?" : "Show this picture?", isPresented: $confirming,
                                titleVisibility: .visible) {
                Button("Show") { reveal() }
                Button("Cancel", role: .cancel) {}
            } message: {
                Text("Frncaa's on-device check rated it explicit. It runs only on this device and tells no one, and it can be wrong.")
            }
    }

    @ViewBuilder
    private var content: some View {
        switch shown {
        case let .image(p):
            PictureView(picture: p, neverShow: media.neverShowSensitive) { ask(p.tier) }
        case let .video(clip):
            VideoView(clip: clip, neverShow: media.neverShowSensitive) { ask(clip.poster.tier) }
        case let .text(text):
            Text(text)
                .font(HQFont.mono(13.5))
                .foregroundColor(HQColor.textPrimary)
                .lineLimit(40)
                .padding(12)
                .frame(maxWidth: 290, alignment: .leading)
                .background(HQColor.surface)
                .overlay(Rectangle().stroke(HQColor.surfaceBorder, lineWidth: 1))
                .accessibilityIdentifier("text-file")
        case .unplayable:
            Note(text: "video · this device can't play its format")
        case .notYet:
            Note(text: "\(MediaWords.label(summary.kind)) · this version can't open it yet")
        case .refused:
            Note(text: "\(MediaWords.label(summary.kind)) · couldn't be opened safely on this device")
        case nil:
            loading
        }
    }

    private var loading: some View {
        let line: String = if case let .failed(reason) = state {
            MediaWords.failure(reason)
        } else {
            "loading \(MediaWords.label(summary.kind)) · \(MediaWords.size(summary.blobLen))"
        }
        let canRetry: Bool = if case let .failed(reason) = state { reason != .gone } else { false }
        return Button(action: fetch) {
            ZStack {
                HQColor.surface
                if let preview {
                    Image(decorative: preview, scale: 1).resizable().scaledToFill()
                }
                VStack(spacing: 8) {
                    if canRetry { HQIconCap(systemName: "arrow.clockwise", tint: HQColor.warning) }
                    Text(line)
                        .font(HQFont.mono(13))
                        .foregroundColor(HQColor.textPrimary)
                        .multilineTextAlignment(.center)
                        .padding(6)
                        .background(Color.black.opacity(0.6))
                }
            }
            .frame(width: 260, height: 260 / ratio(summary))
            .clipped()
            .overlay(Rectangle().stroke(HQColor.surfaceBorder, lineWidth: 1))
        }
        .buttonStyle(.plain)
        .disabled(!canRetry)
    }

    private func ask(_ tier: SafetyTier) {
        if tier == .explicit { confirming = true } else { reveal() }
    }

    private func reveal() {
        media.showAnyway(message.id)
        clear = true
    }
}

private func ratio(_ s: MediaSummary) -> CGFloat {
    guard s.width > 0, s.height > 0 else { return 4 / 3 }
    return min(max(CGFloat(s.width) / CGFloat(s.height), 0.4), 2.5)
}

private func ratio(_ image: CGImage) -> CGFloat {
    guard image.height > 0 else { return 4 / 3 }
    return min(max(CGFloat(image.width) / CGFloat(image.height), 0.4), 2.5)
}

private struct PictureView: View {
    let picture: Picture
    let neverShow: Bool
    let showAnyway: () -> Void

    /// The picture is open at full size.
    @State private var opened = false

    var body: some View {
        ZStack(alignment: .bottom) {
            Image(picture.image, scale: 1, label: Text(picture.blurred ? "blurred picture" : "picture"))
                .resizable()
                .scaledToFill()
                .frame(width: 260, height: 260 / ratio(picture.image))
                .clipped()
                .contentShape(Rectangle())
                // A blurred picture is opened by "show anyway" first.
                .onTapGesture { if !picture.blurred { opened = true } }
                .accessibilityAddTraits(picture.blurred ? [] : .isButton)
                .accessibilityHint(picture.blurred ? "" : "opens at full size")
            if picture.blurred { Flagged(tier: picture.tier, neverShow: neverShow, showAnyway: showAnyway) }
        }
        .accessibilityIdentifier(picture.blurred ? "picture-blurred" : "picture")
        #if os(iOS)
        .fullScreenCover(isPresented: $opened) { PictureViewer(image: picture.image) }
        #else
        .sheet(isPresented: $opened) { PictureViewer(image: picture.image).frame(minWidth: 480, minHeight: 480) }
        #endif
    }
}

/// A picture at full size, on black: pinch or double-tap to zoom, drag to
/// move it once zoomed, "close" to go back. It is the picture the bubble
/// shows, already checked and decoded; nothing is written outside the app.
private struct PictureViewer: View {
    let image: CGImage

    @Environment(\.dismiss) private var dismiss
    /// The zoom kept between gestures, and the one a pinch under way adds.
    @State private var zoom: CGFloat = 1
    @GestureState private var pinch: CGFloat = 1
    /// Where the picture was moved to, and where a drag under way moves it.
    @State private var offset: CGSize = .zero
    @GestureState private var drag: CGSize = .zero

    private static let most: CGFloat = 5

    private var scale: CGFloat { min(max(zoom * pinch, 1), Self.most) }

    var body: some View {
        ZStack(alignment: .topTrailing) {
            Color.black.ignoresSafeArea()
            Image(image, scale: 1, label: Text("picture at full size"))
                .resizable()
                .scaledToFit()
                .scaleEffect(scale)
                .offset(x: offset.width + drag.width, y: offset.height + drag.height)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .contentShape(Rectangle())
                .gesture(
                    MagnifyGesture()
                        .updating($pinch) { value, state, _ in state = value.magnification }
                        .onEnded { value in
                            zoom = min(max(zoom * value.magnification, 1), Self.most)
                            if zoom == 1 { offset = .zero }
                        }
                )
                .simultaneousGesture(
                    DragGesture()
                        .updating($drag) { value, state, _ in if zoom > 1 { state = value.translation } }
                        .onEnded { value in
                            guard zoom > 1 else { return }
                            offset.width += value.translation.width
                            offset.height += value.translation.height
                        }
                )
                .onTapGesture(count: 2) {
                    withAnimation(.easeOut(duration: 0.15)) {
                        if zoom > 1 { zoom = 1; offset = .zero } else { zoom = 2.5 }
                    }
                }
                .accessibilityIdentifier("picture-full")
            Button("close") { dismiss() }
                .buttonStyle(HQCompactButtonStyle())
                .padding(16)
                .accessibilityIdentifier("picture-close")
        }
    }
}

/// The core's verdict over a blurred picture or video, and "show anyway"
/// unless the user refused it.
private struct Flagged: View {
    let tier: SafetyTier
    let neverShow: Bool
    let showAnyway: () -> Void

    var body: some View {
        let explicit = tier == .explicit
        VStack(spacing: 6) {
            Text(explicit ? "may be explicit" : "may be sensitive")
                .font(HQFont.mono(13.5, weight: .bold))
                .foregroundColor(explicit ? HQColor.dangerLight : HQColor.warning)
            if !neverShow {
                Button("show anyway", action: showAnyway)
                    .buttonStyle(HQCompactButtonStyle())
                    .accessibilityIdentifier("show-anyway")
            }
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 8)
        .padding(.horizontal, 10)
        .background(Color.black.opacity(0.7))
    }
}

/// A video: its poster until tapped, then the system's player with its own
/// controls (play, pause, seek, full screen), reading the checked bytes from
/// memory. A flagged video shows a blurred poster and does not play until
/// "show anyway". The player and the bytes go when the bubble leaves the
/// screen.
private struct VideoView: View {
    let clip: Clip
    let neverShow: Bool
    let showAnyway: () -> Void

    @State private var player: AVPlayer?
    @State private var failed = false

    var body: some View {
        ZStack(alignment: .bottom) {
            if let player {
                VideoPlayer(player: player)
                    .accessibilityIdentifier("video-player")
            } else {
                poster
            }
        }
        .frame(width: 260, height: 260 / ratio(clip.poster.image))
        .clipped()
        .onDisappear(perform: stop)
    }

    private var poster: some View {
        ZStack(alignment: .bottom) {
            Image(clip.poster.image, scale: 1, label: Text(clip.poster.blurred ? "blurred video" : "video"))
                .resizable()
                .scaledToFill()
                .frame(width: 260, height: 260 / ratio(clip.poster.image))
                .clipped()
            VStack(spacing: 8) {
                if !failed, !clip.poster.blurred { HQIconCap(systemName: "play.fill", tint: HQColor.green) }
                Text(failed ? "couldn't play it" : MediaWords.time(clip.durationUs))
                    .font(HQFont.mono(13, weight: .medium))
                    .foregroundColor(HQColor.textPrimary)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 3)
                    .background(Color.black.opacity(0.6))
            }
            .frame(maxHeight: .infinity)
            .accessibilityElement(children: .combine)
            .accessibilityIdentifier("play")
            if clip.poster.blurred {
                Flagged(tier: clip.poster.tier, neverShow: neverShow, showAnyway: showAnyway)
            }
        }
        .contentShape(Rectangle())
        .onTapGesture(perform: start)
        .accessibilityAddTraits(.isButton)
        .accessibilityIdentifier(clip.poster.blurred ? "video-blurred" : "video")
    }

    private func start() {
        guard !clip.poster.blurred else { return }
        guard let video = clip.open() else {
            failed = true
            return
        }
        #if os(iOS)
        try? AVAudioSession.sharedInstance().setCategory(.playback, mode: .moviePlayback)
        try? AVAudioSession.sharedInstance().setActive(true)
        #endif
        let player = AVPlayer(playerItem: AVPlayerItem(asset: video.asset))
        // The bytes are in this app's memory: nothing to hand to another screen.
        player.allowsExternalPlayback = false
        self.player = player
        player.play()
    }

    private func stop() {
        player?.pause()
        player = nil
    }
}

private struct Note: View {
    let text: String

    var body: some View {
        Text(text)
            .font(HQFont.mono(13))
            .foregroundColor(HQColor.textSecond)
            .padding(12)
            .frame(maxWidth: 290, alignment: .leading)
            .background(HQColor.surface)
            .overlay(Rectangle().stroke(HQColor.surfaceBorder, lineWidth: 1))
    }
}

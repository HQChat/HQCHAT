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
    let media: MediaService
    let allow: (MediaKind) -> Void
    let fetch: () -> Void

    @State private var tapped = false

    var body: some View {
        let kind = summary.kind
        if !message.isOutgoing, !contact.mediaAllowed.contains(kind) {
            OptInCard(name: contact.username, kind: kind) { allow(kind) }
        } else if !message.isOutgoing, kind == .video, state != .ready, !tapped {
            // A tap streams it: the player opens as soon as the head and keyframes are checked.
            TapToLoad(summary: summary, state: state) { tapped = true }
        } else {
            FileView(message: message, summary: summary, state: state, media: media, fetch: fetch)
        }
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
        .frame(width: 290, alignment: .leading)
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
    /// A video streams, so its arrival in full changes nothing; it opens
    /// again only on a retry.
    @State private var retry = 0

    private var isVideo: Bool { summary.kind == .video }

    /// What opens the file again: a fetch landing (or failing) for a
    /// picture, a retry for a video, and "show anyway" for both.
    private var openKey: String {
        let trigger = isVideo ? "\(retry)" : String(describing: state)
        return "\(message.id):\(trigger):\(clear)"
    }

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
                Button("show") { reveal() }
                Button("Cancel", role: .cancel) {}
            } message: {
                Text("HQChat's on-device check rated it explicit. It runs only on this device and tells no one, and it can be wrong.")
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
                .frame(width: 290, alignment: .leading)
                .background(HQColor.surface)
                .overlay(Rectangle().stroke(HQColor.surfaceBorder, lineWidth: 1))
                .accessibilityIdentifier("text-file")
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
        return Button(action: { isVideo ? (retry += 1) : fetch() }) {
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

    var body: some View {
        ZStack(alignment: .bottom) {
            Image(picture.image, scale: 1, label: Text(picture.blurred ? "blurred picture" : "picture"))
                .resizable()
                .scaledToFill()
                .frame(width: 260, height: 260 / ratio(picture.image))
                .clipped()
            if picture.blurred { Flagged(tier: picture.tier, neverShow: neverShow, showAnyway: showAnyway) }
        }
        .accessibilityIdentifier(picture.blurred ? "picture-blurred" : "picture")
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

/// A video: its poster until tapped, then its frames at their times, decoded
/// a run ahead so the next run is ready when the current one ends. The
/// sound, when there is one, is the clock the frames follow; the seek bar
/// starts both again from any point. A flagged video plays blurred, every
/// frame, until "show anyway".
private struct VideoView: View {
    let clip: Clip
    let neverShow: Bool
    let showAnyway: () -> Void

    @State private var playing = false
    @State private var frame: CGImage?
    @State private var failed = false
    /// Where play starts, and where it is, in microseconds.
    @State private var from: Int64 = 0
    @State private var at: Int64 = 0
    @State private var seeking: Double?

    var body: some View {
        VStack(spacing: 4) {
            ZStack(alignment: .bottom) {
                Image(frame ?? clip.poster.image, scale: 1, label: Text(clip.poster.blurred ? "blurred video" : "video"))
                    .resizable()
                    .scaledToFill()
                    .frame(width: 260, height: 260 / ratio(clip.poster.image))
                    .clipped()
                if !playing {
                    VStack(spacing: 8) {
                        if !failed { HQIconCap(systemName: "play.fill", tint: HQColor.green) }
                        Text(failed ? "couldn't play it safely" : MediaWords.time(from > 0 ? from : clip.durationUs))
                            .font(HQFont.mono(13, weight: .medium))
                            .foregroundColor(HQColor.textPrimary)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 3)
                            .background(Color.black.opacity(0.6))
                    }
                    .frame(maxHeight: .infinity)
                    .accessibilityElement(children: .combine)
                    .accessibilityIdentifier("play")
                }
                if clip.poster.blurred {
                    Flagged(tier: clip.poster.tier, neverShow: neverShow, showAnyway: showAnyway)
                }
            }
            .frame(width: 260, height: 260 / ratio(clip.poster.image))
            .contentShape(Rectangle())
            .onTapGesture {
                if playing { from = at }
                playing.toggle()
            }
            .accessibilityAddTraits(.isButton)
            .accessibilityIdentifier(clip.poster.blurred ? "video-blurred" : "video")
            if clip.durationUs > 0 {
                Slider(value: Binding(
                    get: { seeking ?? min(max(Double(playing ? at : from) / Double(clip.durationUs), 0), 1) },
                    set: { seeking = $0 }
                ), onEditingChanged: { editing in
                    guard !editing, let s = seeking else { return }
                    from = min(max(Int64(s * Double(clip.durationUs)), 0), clip.durationUs - 1)
                    seeking = nil
                    playing = true
                })
                .tint(HQColor.green)
                .accessibilityIdentifier("seek")
            }
        }
        .frame(width: 260)
        .task(id: "\(playing):\(from)") { await play() }
    }

    private func play() async {
        guard playing else { return }
        failed = false
        let sound = clip.sound?()
        defer { sound?.stop() }
        do {
            let total = max(clip.frames, 1)
            var first = Int(min(max(from * Int64(total) / max(clip.durationUs, 1), 0), Int64(total - 1)))
            let start = first
            var next = Task { try await clip.play(start, min(clip.perRun, clip.frames - start)) }
            try await sound?.start(fromUs: from)
            let started = Date()
            let origin = from
            // The sound's position when it plays; the wall clock from where play started otherwise.
            let now = { sound?.positionUs() ?? (origin + Int64(Date().timeIntervalSince(started) * 1_000_000)) }
            while first < clip.frames {
                let run = try await next.value
                if run.isEmpty { break }
                first += run.count
                if first < clip.frames {
                    let f = first
                    next = Task { try await clip.play(f, min(clip.perRun, clip.frames - f)) }
                }
                for f in run {
                    let wait = f.atUs - now()
                    if wait > 0 { try await Task.sleep(nanoseconds: UInt64(wait) * 1000) }
                    frame = f.image
                    at = f.atUs
                }
            }
            next.cancel()
            from = 0
            at = 0
        } catch is CancellationError {
            return
        } catch {
            failed = true
        }
        frame = nil
        playing = false
    }
}

private struct Note: View {
    let text: String

    var body: some View {
        Text(text)
            .font(HQFont.mono(13))
            .foregroundColor(HQColor.textSecond)
            .padding(12)
            .frame(width: 290, alignment: .leading)
            .background(HQColor.surface)
            .overlay(Rectangle().stroke(HQColor.surfaceBorder, lineWidth: 1))
    }
}

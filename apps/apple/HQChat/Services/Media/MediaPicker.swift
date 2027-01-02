import CoreTransferable
import HQChatCore
import ImageIO
import PhotosUI
import SwiftUI
import UniformTypeIdentifiers

/// A picked video, copied out of the picker into a file of this app's own.
private struct PickedMovie: Transferable {
    let url: URL

    static var transferRepresentation: some TransferRepresentation {
        FileRepresentation(importedContentType: .movie) { received in
            let copy = FileManager.default.temporaryDirectory
                .appendingPathComponent(UUID().uuidString)
                .appendingPathExtension(received.file.pathExtension)
            try FileManager.default.copyItem(at: received.file, to: copy)
            return PickedMovie(url: copy)
        }
    }
}

/// A picked photo or video while it is made ready to send.
struct Preparing: Equatable {
    var kind: MediaKind
    /// How far a video's export is, from 0 to 1; nil for a photo and before
    /// the export starts.
    var fraction: Double?
}

/// The line above the composer while a picked photo or video is prepared:
/// what is going on, how far a video's export is, and a way to stop it.
struct PreparingRow: View {
    let preparing: Preparing
    let cancel: () -> Void

    var body: some View {
        HStack(alignment: .center, spacing: 10) {
            VStack(alignment: .leading, spacing: 6) {
                Text(preparing.kind == .video ? "preparing the video… this can take a minute" : "preparing the photo…")
                    .font(HQFont.mono(13))
                    .foregroundColor(HQColor.textSecond)
                    .fixedSize(horizontal: false, vertical: true)
                if let fraction = preparing.fraction {
                    ProgressView(value: min(max(fraction, 0), 1))
                        .tint(HQColor.green)
                        .accessibilityLabel("video prepared")
                        .accessibilityIdentifier("preparing-progress")
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            if preparing.kind == .video {
                Button("cancel", action: cancel)
                    .buttonStyle(HQCompactButtonStyle())
                    .accessibilityIdentifier("preparing-cancel")
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 6)
        .accessibilityIdentifier("preparing")
    }
}

extension View {
    /// The system's photo and video picker, which runs outside the app and
    /// needs no access to the library. `preparing` holds what was picked from
    /// the moment it is, and how far a video's export is; a photo is then
    /// re-encoded in the sandbox, a video exported by the system to H.264
    /// and AAC, and the result handed to `send`; `failed` says why it could
    /// not be. Setting `preparing` back to nil while a video is exported
    /// stops the export: nothing is sent and nothing is said.
    func mediaPicker(isPresented: Binding<Bool>, media: MediaService,
                     preparing: Binding<Preparing?>,
                     send: @escaping (OutgoingFile) async -> Void,
                     failed: @escaping (String) -> Void) -> some View {
        modifier(MediaPickerModifier(isPresented: isPresented, media: media, preparing: preparing,
                                     send: send, failed: failed))
    }
}

private struct MediaPickerModifier: ViewModifier {
    @Binding var isPresented: Bool
    let media: MediaService
    @Binding var preparing: Preparing?
    let send: (OutgoingFile) async -> Void
    let failed: (String) -> Void

    @State private var item: PhotosPickerItem?
    /// The preparation under way, to stop it.
    @State private var work: Task<Void, Never>?

    func body(content: Content) -> some View {
        content
            .photosPicker(isPresented: $isPresented, selection: $item, matching: .any(of: [.images, .videos]),
                          preferredItemEncoding: .current)
            .onChange(of: item) { _, picked in
                guard let picked else { return }
                item = nil
                work = Task { await prepare(picked) }
            }
            .onChange(of: preparing == nil) { _, stopped in
                // Cleared by the screen's cancel button while the file is
                // made ready: the work stops. Once it is being sent there is
                // no work left to stop.
                if stopped { work?.cancel() }
            }
    }

    private func prepare(_ picked: PhotosPickerItem) async {
        let video = picked.supportedContentTypes.contains { $0.conforms(to: .movie) }
        preparing = Preparing(kind: video ? .video : .image)
        do {
            let file: OutgoingFile
            if video {
                guard let movie = try await picked.loadTransferable(type: PickedMovie.self) else {
                    throw MediaServiceError.cannotPrepare
                }
                defer { try? FileManager.default.removeItem(at: movie.url) }
                file = try await VideoPreparer(media: media).prepare(movie.url) { fraction in
                    Task { @MainActor in
                        // Only while this video is the one being prepared.
                        if preparing?.kind == .video { preparing?.fraction = fraction }
                    }
                }
            } else {
                guard let data = try await picked.loadTransferable(type: Data.self),
                      let image = Self.photo(data, longest: Int(mediaSendLimits().longestSide))
                else { throw MediaServiceError.cannotPrepare }
                file = try await media.preparePhoto(image)
            }
            if Task.isCancelled {
                // Stopped after the export was made: it is not sent.
                if let path = file.path { try? FileManager.default.removeItem(atPath: path) }
                return
            }
            // From here it is sent: the screen clearing `preparing` stops nothing.
            work = nil
            await send(file)
        } catch is CancellationError {
            // Stopped by the person: nothing to say.
        } catch MediaServiceError.videoTooLong {
            failed("Videos can be up to \(videoSendLimits().maxDurationMs / 1000) seconds long.")
        } catch {
            // An export that was stopped fails in the system's own words.
            if Task.isCancelled { return }
            failed(video ? "That video couldn't be prepared for sending." : "That photo couldn't be prepared for sending.")
        }
    }

    private static func photo(_ data: Data, longest: Int) -> CGImage? {
        CGImageSourceCreateWithData(data as CFData, nil).flatMap { MediaService.upright($0, longest: longest) }
    }
}

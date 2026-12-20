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

extension View {
    /// The system's photo and video picker, which runs outside the app and
    /// needs no access to the library. `preparing` hears what was picked as
    /// soon as it is; a photo is then re-encoded in the sandbox, a video
    /// decoded by the platform and encoded by the core, and the result handed
    /// to `send`; `failed` says why it could not be.
    func mediaPicker(isPresented: Binding<Bool>, media: MediaService,
                     preparing: @escaping (MediaKind) -> Void,
                     send: @escaping (OutgoingFile) async -> Void,
                     failed: @escaping (String) -> Void) -> some View {
        modifier(MediaPickerModifier(isPresented: isPresented, media: media, preparing: preparing,
                                     send: send, failed: failed))
    }
}

private struct MediaPickerModifier: ViewModifier {
    @Binding var isPresented: Bool
    let media: MediaService
    let preparing: (MediaKind) -> Void
    let send: (OutgoingFile) async -> Void
    let failed: (String) -> Void

    @State private var item: PhotosPickerItem?

    func body(content: Content) -> some View {
        content
            .photosPicker(isPresented: $isPresented, selection: $item, matching: .any(of: [.images, .videos]),
                          preferredItemEncoding: .current)
            .onChange(of: item) { _, picked in
                guard let picked else { return }
                item = nil
                Task { await prepare(picked) }
            }
    }

    private func prepare(_ picked: PhotosPickerItem) async {
        let video = picked.supportedContentTypes.contains { $0.conforms(to: .movie) }
        preparing(video ? .video : .image)
        do {
            let file: OutgoingFile
            if video {
                guard let movie = try await picked.loadTransferable(type: PickedMovie.self) else {
                    throw MediaServiceError.cannotPrepare
                }
                defer { try? FileManager.default.removeItem(at: movie.url) }
                file = try await VideoPreparer(media: media).prepare(movie.url)
            } else {
                guard let data = try await picked.loadTransferable(type: Data.self),
                      let image = Self.photo(data, longest: Int(mediaSendLimits().longestSide))
                else { throw MediaServiceError.cannotPrepare }
                file = try await media.preparePhoto(image)
            }
            await send(file)
        } catch MediaServiceError.videoTooLong {
            failed("Videos can be up to \(videoSendLimits().maxDurationMs / 1000) seconds long.")
        } catch {
            failed(video ? "That video couldn't be prepared for sending." : "That photo couldn't be prepared for sending.")
        }
    }

    /// The pick decoded upright and scaled down by ImageIO (the user's own
    /// photo, so no sandbox); none of its metadata goes further.
    private static func photo(_ data: Data, longest: Int) -> CGImage? {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil) else { return nil }
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: longest,
            kCGImageSourceShouldCacheImmediately: true,
        ]
        return CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary)
    }
}

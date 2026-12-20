import SwiftUI
import UIKit
import UniformTypeIdentifiers

/// The share sheet's "HQChat": copies the shared photos or video into the
/// share inbox and says to open HQChat, which asks who gets them. It never
/// sees the friend list or a key, and prepares nothing: an extension gets too
/// little memory for the sandbox or the video encoder.
final class ShareViewController: UIViewController {
    private lazy var model = ShareModel(context: extensionContext)

    override func viewDidLoad() {
        super.viewDidLoad()
        let host = UIHostingController(rootView: ShareView(model: model))
        addChild(host)
        host.view.frame = view.bounds
        host.view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        view.addSubview(host.view)
        host.didMove(toParent: self)
        Task { await model.save() }
    }
}

@MainActor
final class ShareModel: ObservableObject {
    enum State: Equatable {
        case saving
        case saved(String)
        case failed(String)
    }

    @Published private(set) var state = State.saving
    private weak var context: NSExtensionContext?

    init(context: NSExtensionContext?) {
        self.context = context
    }

    func save() async {
        let providers = (context?.inputItems as? [NSExtensionItem] ?? [])
            .flatMap { $0.attachments ?? [] }
        let videos = providers.filter { $0.hasItemConformingToTypeIdentifier(UTType.movie.identifier) }
        let photos = providers.filter {
            !$0.hasItemConformingToTypeIdentifier(UTType.movie.identifier)
                && $0.hasItemConformingToTypeIdentifier(UTType.image.identifier)
        }
        guard !(videos.isEmpty && photos.isEmpty) else {
            return state = .failed("hqchat can send photos and videos only.")
        }
        guard videos.count <= ShareInbox.maxVideos, photos.count <= ShareInbox.maxPhotos,
              videos.isEmpty || photos.isEmpty
        else {
            return state = .failed("share one video, or up to \(ShareInbox.maxPhotos) photos, at a time.")
        }
        var incoming: URL?
        do {
            let dir = try ShareInbox.begin()
            incoming = dir
            for (index, provider) in (videos + photos).enumerated() {
                try await Self.copy(provider, type: videos.isEmpty ? .image : .movie, into: dir, index: index)
            }
            try ShareInbox.commit(dir)
            let what = videos.isEmpty ? (photos.count == 1 ? "photo" : "\(photos.count) photos") : "video"
            state = .saved("your \(what) is ready to send. open hqchat to choose who gets it.")
        } catch ShareError.tooLarge {
            if let incoming { try? FileManager.default.removeItem(at: incoming) }
            state = .failed("that file is too large to send.")
        } catch {
            if let incoming { try? FileManager.default.removeItem(at: incoming) }
            state = .failed("that couldn't be handed to hqchat.")
        }
    }

    func done() {
        context?.completeRequest(returningItems: nil)
    }

    private enum ShareError: Error {
        case tooLarge, unreadable
    }

    /// Copies one shared item, a file the system made for the extension, into
    /// the share's directory, named by its position so the order is kept.
    private static func copy(_ provider: NSItemProvider, type: UTType, into dir: URL, index: Int) async throws {
        let ext = provider.registeredContentTypes.first { $0.conforms(to: type) }?.preferredFilenameExtension
            ?? (type == .movie ? "mov" : "jpg")
        let target = dir.appendingPathComponent("\(index).\(ext)")
        try await withCheckedThrowingContinuation { (done: CheckedContinuation<Void, Error>) in
            // The file exists only during this callback.
            _ = provider.loadFileRepresentation(for: type, openInPlace: false) { url, _, error in
                guard let url else { return done.resume(throwing: error ?? ShareError.unreadable) }
                do {
                    let size = try url.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0
                    guard Int64(size) <= ShareInbox.maxFileBytes else { throw ShareError.tooLarge }
                    try FileManager.default.copyItem(at: url, to: target)
                    try FileManager.default.setAttributes([.protectionKey: FileProtectionType.complete],
                                                          ofItemAtPath: target.path)
                    done.resume()
                } catch {
                    done.resume(throwing: error)
                }
            }
        }
    }
}

private struct ShareView: View {
    @ObservedObject var model: ShareModel

    var body: some View {
        VStack(spacing: 18) {
            Text("hqchat")
                .font(.system(size: 20, weight: .bold, design: .monospaced))
                .foregroundColor(.white)
            switch model.state {
            case .saving:
                ProgressView().tint(.white)
                Text("handing it to hqchat…").foregroundColor(.white.opacity(0.7))
            case let .saved(message), let .failed(message):
                Text(message)
                    .multilineTextAlignment(.center)
                    .foregroundColor(.white.opacity(0.85))
                    .accessibilityIdentifier("share-status")
            }
            if model.state != .saving {
                Button("done") { model.done() }
                    .font(.system(size: 16, weight: .semibold))
                    .foregroundColor(Color(red: 0.25, green: 0.85, blue: 0.45))
                    .padding(.top, 6)
            }
        }
        .font(.system(size: 15))
        .padding(28)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Color(white: 0.07).ignoresSafeArea())
    }
}

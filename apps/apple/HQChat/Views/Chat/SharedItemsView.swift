#if os(iOS)
import HQChatCore
import ImageIO
import SwiftUI

extension View {
    /// Photos and videos shared to HQChat from another app's share button
    /// (the HQChat Share extension) wait in the share inbox; once this profile
    /// is unlocked and on screen, asks who gets them and sends them.
    func sharedItems() -> some View {
        modifier(SharedItemsModifier())
    }
}

private struct SharedItemsModifier: ViewModifier {
    @EnvironmentObject private var chat: ChatStore
    @Environment(\.scenePhase) private var scenePhase
    @State private var batch: ShareInbox.Batch?

    func body(content: Content) -> some View {
        content
            .onAppear(perform: look)
            .onChange(of: scenePhase) { _, phase in if phase == .active { look() } }
            .onChange(of: chat.isUnlocked) { _, _ in look() }
            .sheet(item: $batch, onDismiss: look) { batch in
                SendSharedView(batch: batch)
                    .environmentObject(chat)
            }
    }

    /// Shows the oldest share waiting, if nothing is shown yet.
    private func look() {
        guard batch == nil, chat.isUnlocked, scenePhase == .active else { return }
        batch = ShareInbox.pending().first
    }
}

/// "Send to…": the friends this profile can write to, most recent first. A
/// tap prepares every shared file as the in-app picker does (a photo through
/// the sandbox, a video through AVFoundation and the core's encoder) and
/// sends it; the share is deleted once sent, or when discarded.
struct SendSharedView: View {
    let batch: ShareInbox.Batch

    @EnvironmentObject private var chat: ChatStore
    @Environment(\.dismiss) private var dismiss
    @State private var sending: String?
    @State private var done = 0
    @State private var failure: String?

    private var friends: [Contact] {
        chat.contacts
            .filter { $0.inviteStatus == .accepted && !$0.isReadOnly && !$0.isPending }
            .sorted { ($0.lastMessage?.timestamp ?? .distantPast) > ($1.lastMessage?.timestamp ?? .distantPast) }
    }

    private var what: String {
        let photos = batch.items.filter { $0.kind == .photo }.count
        if photos == 0 { return batch.items.count == 1 ? "video" : "\(batch.items.count) videos" }
        return photos == 1 ? "photo" : "\(photos) photos"
    }

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 10) {
                Button("discard") {
                    ShareInbox.remove(batch)
                    dismiss()
                }
                .buttonStyle(HQCompactButtonStyle(look: .danger))
                .disabled(sending != nil)
                Spacer(minLength: 4)
                Text("send \(what) to…")
                    .font(HQFont.ui(17, weight: .bold))
                    .foregroundColor(HQColor.textPrimary)
                    .lineLimit(1)
                    .minimumScaleFactor(0.7)
                Spacer(minLength: 4)
                Button("later") { dismiss() }
                    .buttonStyle(HQCompactButtonStyle())
                    .disabled(sending != nil)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .overlay(Rectangle().fill(HQColor.hairline).frame(height: 1), alignment: .bottom)

            if let sending {
                VStack(spacing: 12) {
                    ProgressView().tint(.white)
                    Text("preparing \(min(done + 1, batch.items.count)) of \(batch.items.count) for @\(sending)…")
                        .font(HQFont.ui(15))
                        .foregroundColor(HQColor.textSecond)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if friends.isEmpty {
                Text("no friends to send to yet.")
                    .font(HQFont.ui(15))
                    .foregroundColor(HQColor.textSecond)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                ScrollView {
                    LazyVStack(spacing: 0) {
                        ForEach(friends) { friend in
                            Button { send(to: friend) } label: {
                                HStack(spacing: 12) {
                                    HQAvatar(name: friend.username, size: 40, glow: HQColor.purple)
                                    Text("@\(friend.username)")
                                        .font(HQFont.ui(17, weight: .semibold))
                                        .foregroundColor(HQColor.textPrimary)
                                    Spacer()
                                    HQIconCap(systemName: "paperplane.fill", solid: true)
                                }
                                .padding(.horizontal, HQMetric.gutter)
                                .padding(.vertical, 8)
                                .frame(minHeight: HQMetric.row)
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(HQPressStyle())
                            .accessibilityLabel("send to \(friend.username)")
                            HQRowDivider()
                        }
                    }
                }
            }
        }
        .hqScreenBackground()
        .interactiveDismissDisabled(sending != nil)
        .alert("not sent", isPresented: Binding(get: { failure != nil }, set: { if !$0 { failure = nil } })) {
            Button("ok") { dismiss() }
        } message: {
            Text(failure ?? "")
        }
    }

    private func send(to friend: Contact) {
        sending = friend.username
        Task {
            do {
                for item in batch.items {
                    let file = try await Self.prepare(item, media: chat.mediaService)
                    try await chat.sendFile(file, to: friend.peerID)
                    done += 1
                }
                ShareInbox.remove(batch)
                sending = nil
                dismiss()
            } catch MediaServiceError.videoTooLong {
                finish("videos can be up to \(videoSendLimits().maxDurationMs / 1000) seconds long.")
            } catch let error as AppError {
                finish(error.userMessage)
            } catch {
                finish(done == 0 ? "that couldn't be prepared for sending."
                                 : "\(done) of \(batch.items.count) were sent; the rest couldn't be prepared.")
            }
        }
    }

    /// Stops after a failure. What was not sent stays in the inbox, unless
    /// some of it went: then the share is dropped, so nothing goes twice.
    private func finish(_ message: String) {
        if done > 0 { ShareInbox.remove(batch) }
        sending = nil
        failure = message
    }

    /// One shared file, prepared as a pick from the in-app picker is.
    static func prepare(_ item: ShareInbox.Item, media: MediaService) async throws -> OutgoingFile {
        switch item.kind {
        case .video:
            return try await VideoPreparer(media: media).prepare(item.url)
        case .photo:
            guard let source = CGImageSourceCreateWithURL(item.url as CFURL, nil),
                  let image = MediaService.upright(source, longest: Int(mediaSendLimits().longestSide))
            else { throw MediaServiceError.cannotPrepare }
            return try await media.preparePhoto(image)
        }
    }
}
#endif

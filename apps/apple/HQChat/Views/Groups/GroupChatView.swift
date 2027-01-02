import HQChatCore
import SwiftUI

/// A group's conversation: the same header, transcript and composer as a
/// conversation with one person, with a name over what others wrote and one
/// line of status under what this user wrote.
struct GroupChatView: View {
    /// The group's id; the group and its messages are read live from the store.
    let group: String
    let open: (GroupRoute) -> Void

    @EnvironmentObject private var chat: ChatStore
    @Environment(\.dismiss) private var dismiss

    @State private var messageText = ""
    @State private var isSending = false
    @State private var appError: AppError?
    @State private var isSearching = false
    @State private var searchText = ""
    @State private var reportDraft: GroupReport?
    @FocusState private var composerFocused: Bool
    @State private var picking = false
    @State private var preparing: Preparing?

    /// A report and whom it is about.
    private struct GroupReport: Identifiable {
        let draft: ReportDraft
        let sender: Contact
        var id: UUID { draft.id }
    }

    /// The group, or a placeholder for a moment after it is forgotten.
    private var info: GroupChat {
        chat.groups.first { $0.id == group } ?? GroupChat(id: group, members: [], left: true)
    }

    private var messages: [ChatMessage] { chat.groupMessages(group) }

    var body: some View {
        VStack(spacing: 0) {
            banners
            header
            if isSearching {
                ChatSearchBar(text: $searchText)
            }
            transcript
            if let preparing {
                PreparingRow(preparing: preparing) { self.preparing = nil }
            }
            composer
                .padding(.horizontal, HQMetric.gutter)
                .padding(.vertical, 10)
                .background(HQColor.screen.opacity(0.7))
                .overlay(Rectangle().fill(HQColor.hairline).frame(height: 1), alignment: .top)
        }
        .sheet(item: $reportDraft) { report in
            ReportSheet(friend: report.sender, draft: report.draft, group: group) { _ in }
        }
        .mediaPicker(isPresented: $picking, media: chat.mediaService,
                     preparing: $preparing,
                     send: { file in
                         preparing = nil
                         do { try await chat.sendFile(file, toGroup: group) } catch { appError = .from(error) }
                     },
                     failed: { why in
                         preparing = nil
                         appError = .validation(why)
                     })
        .hqError($appError)
        .hqScreenBackground()
        #if os(iOS)
        .toolbar(.hidden, for: .tabBar)
        .toolbar(.hidden, for: .navigationBar)
        .hqSwipeNavigation(onBack: { dismiss() })
        #endif
        .task {
            await chat.unlock()
            chat.loadGroupConversation(group)
            chat.markGroupRead(group)
        }
        .onAppear {
            NotificationService.shared.visibleConversation = info.title
            chat.loadGroupConversation(group)
            chat.markGroupRead(group)
        }
        .onDisappear {
            if NotificationService.shared.visibleConversation == info.title {
                NotificationService.shared.visibleConversation = nil
            }
        }
        .onChange(of: messages.count) { _, _ in chat.markGroupRead(group) }
        .onChange(of: isSearching) { _, searching in
            if !searching { searchText = "" }
        }
    }

    // MARK: Header

    @ViewBuilder
    private var banners: some View {
        // Said once, when the group was made: which of its first invitations did not go.
        if let notice = chat.groupNotices[group] {
            HQBanner(kind: .warning, text: notice, actionTitle: "ok", action: { chat.dismissGroupNotice(group) })
                .accessibilityIdentifier("group-notice")
        }
        if info.frozen, !info.left {
            HQBanner(kind: .warning, text: "this group has no admin any more: nobody can be added or removed")
        }
        if info.adminIsBlocked, !info.left {
            HQBanner(kind: .warning,
                     text: "you blocked this group's admin: changes to it no longer reach you",
                     actionTitle: "group", action: { open(.detail(group)) })
        }
    }

    /// The conversation's top bar, as a contact's: back, the group (which
    /// opens its page), and search.
    private var header: some View {
        HStack(spacing: 2) {
            #if os(iOS)
            HQIconButton(systemName: "chevron.left", label: "back to chats",
                         tint: HQColor.green, bare: true) { dismiss() }
            #endif

            Button { open(.detail(group)) } label: {
                HStack(spacing: 10) {
                    HQAvatar(name: info.title, size: 38, glow: HQColor.green, flat: true)
                    VStack(alignment: .leading, spacing: 1) {
                        Text(info.title)
                            .font(HQFont.ui(17, weight: .semibold))
                            .foregroundColor(HQColor.textPrimary)
                            .lineLimit(1)
                            .minimumScaleFactor(0.8)
                        Text(GroupWords.status(members: info.members.count, left: info.left, frozen: info.frozen))
                            .font(HQFont.mono(12, weight: .medium))
                            .lineLimit(1)
                            .minimumScaleFactor(0.85)
                            .foregroundColor(info.left || info.frozen ? HQColor.warning : HQColor.green)
                    }
                    Spacer(minLength: 0)
                }
                .frame(minHeight: HQMetric.tap)
                .contentShape(Rectangle())
            }
            .buttonStyle(HQPressStyle())
            .layoutPriority(1)
            .accessibilityIdentifier("group-detail")
            .accessibilityLabel("group \(info.title), \(GroupWords.members(info.members.count))")
            .accessibilityHint("opens this group: members, invitations, leaving")

            HQIconButton(systemName: "slider.horizontal.3", label: "group settings",
                         tint: HQColor.green, bare: true) { open(.detail(group)) }

            HQIconButton(systemName: isSearching ? "xmark" : "magnifyingglass",
                         label: isSearching ? "close search" : "search this conversation",
                         bare: true) {
                withAnimation { isSearching.toggle() }
            }
        }
        #if os(iOS)
        .padding(.horizontal, 3)
        #else
        .padding(.leading, HQMetric.gutter)
        .padding(.trailing, 3)
        #endif
        .padding(.vertical, 6)
        .background(HQColor.screen.opacity(0.7))
        .overlay(Rectangle().fill(HQColor.hairline).frame(height: 1), alignment: .bottom)
    }

    // MARK: Transcript

    private var displayedMessages: [ChatMessage] {
        guard !searchText.isEmpty else { return messages }
        return messages.filter { $0.content.localizedCaseInsensitiveContains(searchText) }
    }

    private var transcript: some View {
        ScrollViewReader { proxy in
            ScrollView {
                if !messages.isEmpty {
                    let list = displayedMessages
                    LazyVStack(alignment: .leading, spacing: 10) {
                        if !searchText.isEmpty && list.isEmpty {
                            Text("no messages match \"\(searchText)\"")
                                .font(HQFont.mono(14))
                                .foregroundColor(HQColor.textSecond)
                                .frame(maxWidth: .infinity)
                                .padding(.top, 40)
                        }
                        ForEach(Array(list.enumerated()), id: \.element.id) { i, message in
                            let previous = i > 0 ? list[i - 1] : nil
                            let newDay = previous.map {
                                !Calendar.current.isDate($0.timestamp, inSameDayAs: message.timestamp)
                            } ?? true
                            if newDay {
                                DaySeparator(text: ChatView.dayLabel(message.timestamp))
                            }
                            if message.missed > 0 {
                                HQBanner(kind: .warning,
                                         text: GroupWords.missed(message.missed, from: info.name(of: message.peer)))
                            }
                            row(message, namesSender: newDay || message.missed > 0
                                || previous?.peer != message.peer || previous?.isOutgoing != false)
                                .id(message.id)
                        }
                    }
                    .padding()
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .scrollDismissesKeyboard(.interactively)
            .onTapGesture { composerFocused = false }
            // A file's bubble grows once its picture is ready: whoever is at the end stays there.
            .defaultScrollAnchor(.bottom, for: .sizeChanges)
            .onChange(of: messages.count) { _, _ in scrollToBottom(proxy, after: 0) }
            .onChange(of: composerFocused) { _, focused in
                if focused { scrollToBottom(proxy, after: 0.1) }
            }
            .onAppear { scrollToBottom(proxy, after: 0.1) }
        }
    }

    /// One message: who wrote it, when it is someone else's and the one
    /// before was not theirs, then the bubble.
    private func row(_ message: ChatMessage, namesSender: Bool) -> some View {
        let sender = self.sender(of: message)
        return VStack(alignment: .leading, spacing: 4) {
            if !message.isOutgoing, namesSender {
                senderLine(message.peer)
            }
            MessageBubble(
                message: message,
                onRetry: { chat.retry(message) },
                onReport: message.isOutgoing ? nil : {
                    reportDraft = GroupReport(
                        draft: ReportDraft(excerpt: message.content, messageId: message.id,
                                           file: message.attachment.map { MediaWords.label($0.kind) }),
                        sender: sender)
                },
                attachment: message.attachment.map { summary in
                    AnyView(MediaBlock(
                        message: message, summary: summary, contact: sender,
                        state: chat.media[message.id], sending: chat.uploading[message.id],
                        media: chat.mediaService,
                        allow: { kind in run { try await chat.setMediaAllowed(message.peer, kind, true) } },
                        fetch: { run { try await chat.fetchGroupMedia(group, message.id) } }))
                },
                status: GroupWords.delivery(delivered: message.delivered, recipients: message.recipients))
        }
    }

    /// `@pavel_k`, and that they are not a contact when they are not: a name
    /// in a group is only as good as the key behind it.
    private func senderLine(_ peer: String) -> some View {
        let member = info.member(peer)
        return HStack(spacing: 6) {
            Text("@\(info.name(of: peer))")
                .font(HQFont.mono(12, weight: .semibold))
                .foregroundColor(HQColor.purpleLight)
            if let member, !member.friend {
                Text("· not a contact")
                    .font(HQFont.mono(12, weight: .medium))
                    .foregroundColor(HQColor.warning)
            }
        }
        .contentShape(Rectangle())
        .onTapGesture { if member != nil { open(.member(group: group, member: peer)) } }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(info.name(of: peer))\(member?.friend == false ? ", not a contact" : "")")
        .accessibilityAddTraits(member == nil ? [] : .isButton)
    }

    /// Whoever wrote `message`, in the shape a contact's screens take: the
    /// contact when they are one, the member otherwise.
    private func sender(of message: ChatMessage) -> Contact {
        if let contact = chat.contacts.first(where: { $0.peerID == message.peer && $0.inviteStatus == .accepted }) {
            return contact
        }
        if let member = info.member(message.peer) { return Contact(member: member) }
        return Contact(peerID: message.peer, username: String(message.peer.prefix(8)), inviteStatus: .accepted)
    }

    private func scrollToBottom(_ proxy: ScrollViewProxy, after delay: TimeInterval) {
        guard let last = messages.last else { return }
        DispatchQueue.main.asyncAfter(deadline: .now() + delay) {
            withAnimation { proxy.scrollTo(last.id, anchor: .bottom) }
        }
    }

    // MARK: Sending

    @ViewBuilder
    private var composer: some View {
        if info.left {
            VStack(spacing: 8) {
                ReadOnlyNotice(title: "you left this group",
                               detail: "what you have of it stays on this device until you delete it.")
                Button("delete from this device") { open(.detail(group)) }
                    .buttonStyle(HQCompactButtonStyle(look: .danger))
            }
        } else {
            // The same field and keys as a conversation with one person.
            ChatComposer(friend: Contact(peerID: group, username: info.title, inviteStatus: .accepted),
                         text: $messageText, isSending: isSending,
                         focused: $composerFocused, onSend: sendMessage,
                         onAttach: preparing == nil ? { picking = true } : nil)
        }
    }

    private func sendMessage() {
        guard !messageText.isEmpty else { return }
        let text = messageText
        messageText = ""
        isSending = true
        Task {
            do {
                try await chat.sendToGroup(text, group: group)
            } catch {
                // Refused before it was stored: keep the text,
                // ahead of whatever was typed since.
                appError = .from(error)
                messageText = messageText.isEmpty ? text : text + "\n" + messageText
            }
            isSending = false
        }
    }

    private func run(_ action: @escaping () async throws -> Void) {
        Task {
            do { try await action() } catch { appError = .from(error) }
        }
    }
}

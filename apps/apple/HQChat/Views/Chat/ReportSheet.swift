import SwiftUI

/// What a report is about, snapshotted when the user asks. A value with its own
/// UUID, so the sheet's identity cannot change under it the way a SwiftData
/// model's can. `excerpt` and `messageId` are nil for a conversation report.
struct ReportDraft: Identifiable {
    let id = UUID()
    /// The reporter's copy of one message, or nil to report the conversation.
    let excerpt: String?
    /// The frame's id, when the report is about a specific message.
    let messageId: String?
    /// What the reported message's file is ("photo"), when it carries one.
    var file: String? = nil
    /// Whether this build can hand that file in: only sealed to the
    /// operator's moderation key, so a build without one reports the person.
    var canHandInFile: Bool { Deployment.moderationKey != nil }
    /// The message id that goes with the report: none for a file this build
    /// cannot hand in, so the core reports the person without it.
    var reportedMessageId: String? { file != nil && !canHandInFile ? nil : messageId }
}

/// Reports a message or conversation to the server operator (App Store
/// Guideline 1.2), optionally blocking too. The copy states that a message
/// report uploads that message's text and that an excerpt is the reporter's
/// own, unverifiable copy. The report is sent before the block, because the
/// server only accepts reports from conversation members.
struct ReportSheet: View {
    let friend: Contact
    /// What is being reported.
    let draft: ReportDraft
    /// The group the reported message was written in, if it was in one.
    var group: String? = nil
    /// Called once filed, with whether the friend was blocked too.
    let onFinished: (Bool) -> Void

    @EnvironmentObject private var chat: ChatStore

    @Environment(\.dismiss) private var dismiss
    @State private var category = "harassment"
    @State private var note = ""
    @State private var alsoBlock = true
    @State private var sending = false
    @State private var appError: AppError?

    /// One row of the category picker.
    private struct Category: Identifiable {
        let id: String       // exactly what goes on the wire
        let label: String    // what the user reads
    }

    /// The categories the server accepts (`REPORT_CATEGORIES`).
    private static let categories: [Category] = [
        Category(id: "harassment", label: "harassment or bullying"),
        Category(id: "spam", label: "spam or a scam"),
        Category(id: "sexual", label: "sexual content"),
        Category(id: "violence", label: "violence or threats"),
        Category(id: "csae", label: "child sexual abuse or exploitation"),
        Category(id: "other", label: "something else"),
    ]

    /// What the sheet is about, as its heading.
    private var title: String {
        if let file = draft.file {
            return draft.canHandInFile ? "report \(file)" : "report @\(friend.username)"
        }
        // With no message picked, the report is about the person.
        return draft.messageId == nil ? "report @\(friend.username)" : "report message"
    }

    var body: some View {
        VStack(spacing: 0) {
            HQSubScreenHeader(path: "report", closes: true) { dismiss() }
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    Text(title)
                        .font(HQFont.ui(22, weight: .bold))
                        .foregroundColor(HQColor.textPrimary)
                        .accessibilityAddTraits(.isHeader)
                        .padding(.bottom, 18)
                    subject
                    HQFieldLabel(text: "what happened", tint: HQColor.textSecond).padding(.top, 26).padding(.bottom, 9)
                    categoryPicker
                    HQFieldLabel(text: "anything to add (optional)", tint: HQColor.textSecond)
                        .padding(.top, 26).padding(.bottom, 9)
                    HQTextField(placeholder: "what should we know?", text: $note)
                    // What will be sent, stated above the button that sends it.
                    disclosure.padding(.top, 26)
                    blockToggle.padding(.top, 14)
                }
                .padding(.horizontal, HQMetric.gutter)
                .padding(.top, 18)
                .padding(.bottom, 24)
            }

            // Sending is a filled button at the bottom, not a red word in a corner.
            Button(sending ? "sending…" : "send report") { send() }
                .buttonStyle(HQDangerButtonStyle(height: HQMetric.primary))
                .disabled(sending)
                .accessibilityIdentifier("send-report")
                .padding(.horizontal, HQMetric.gutter)
                .padding(.top, 10)
                .padding(.bottom, 12)
                .background(HQColor.screen.opacity(0.7))
                .overlay(Rectangle().fill(HQColor.hairline).frame(height: 1), alignment: .top)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .hqScreenBackground()
        .sheetSizing(minHeight: 620)
        .hqError($appError)
    }

    /// A quoted passage: the message, or what the report covers.
    private func quote(_ text: String, minHeight: CGFloat? = nil) -> some View {
        Text(text)
            .font(HQFont.ui(15))
            .foregroundColor(HQColor.textOnCard)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, minHeight: minHeight, alignment: .topLeading)
            .hqCard(padding: 14)
    }

    /// The quoted message, or what a conversation report covers.
    @ViewBuilder
    private var subject: some View {
        if let file = draft.file, draft.messageId != nil {
            HQFieldLabel(text: "the \(file)", tint: HQColor.textSecond).padding(.bottom, 9)
            quote(draft.canHandInFile
                  ? "this \(file) is sent to hqchat's moderators with your report, sealed so only "
                    + "they can open it, and can't be taken back. your other messages stay encrypted."
                  : "this version can't hand in the \(file) itself: the report goes to hqchat's "
                    + "moderators with @\(friend.username)'s username. your messages stay encrypted.")
                .accessibilityElement(children: .combine)
                .accessibilityIdentifier(draft.canHandInFile ? "report-uploads-file" : "report-file-withheld")
        } else if let excerpt = draft.excerpt {
            HQFieldLabel(text: "the message", tint: HQColor.textSecond).padding(.bottom, 9)
            // A minimum height, scaled with Dynamic Type.
            quote(excerpt, minHeight: HQFont.scaled(40))
        } else {
            HQFieldLabel(text: "what you're reporting", tint: HQColor.textSecond).padding(.bottom, 9)
            quote("this conversation with @\(friend.username). no message text is "
                  + "attached — say what happened below, and name a message if you can.")
        }
    }

    /// One reason, picked from a list where every row is the target.
    private var categoryPicker: some View {
        VStack(spacing: 0) {
            ForEach(Array(Self.categories.enumerated()), id: \.element.id) { index, option in
                if index > 0 { HQRowDivider() }
                Button { category = option.id } label: {
                    HStack(spacing: 12) {
                        Rectangle()
                            .fill(category == option.id ? HQColor.danger : Color.clear)
                            .frame(width: 12, height: 12)
                            .frame(width: 24, height: 24)
                            .background(HQColor.control)
                            .overlay(Rectangle().stroke(category == option.id ? HQColor.danger : HQColor.controlBorder,
                                                        lineWidth: 1))
                            .accessibilityHidden(true)
                        Text(option.label)
                            .font(HQFont.ui(16, weight: category == option.id ? .semibold : .regular))
                            .foregroundColor(HQColor.textPrimary)
                        Spacer(minLength: 0)
                    }
                    .padding(.horizontal, 14)
                    .frame(minHeight: HQMetric.control)
                    .contentShape(Rectangle())
                }
                .buttonStyle(HQPressStyle())
                .accessibilityLabel(option.label)
                .accessibilityAddTraits(category == option.id ? [.isSelected] : [])
            }
        }
        .hqCard(padding: 0)
    }

    private var disclosure: some View {
        HStack(alignment: .top, spacing: 12) {
            HQIconTile(systemName: "arrow.up.doc", tint: HQColor.warning)
            VStack(alignment: .leading, spacing: 4) {
                Text(draft.excerpt == nil
                     ? "this sends what you type to the server"
                     : "this sends the message text to the server")
                    .font(HQFont.ui(15, weight: .semibold))
                    .foregroundColor(HQColor.textPrimary)
                Text(draft.excerpt == nil
                     ? "no message text is attached to this one — only your note, the "
                       + "category, and which conversation it is about. we cannot check "
                       + "whether a report is real, so it is read as what you handed in. "
                       + "it is deleted after 90 days."
                     : "it is the only thing in this app that does. we cannot check whether "
                       + "an excerpt is real — anyone could type anything here — so it is "
                       + "read as what you handed in, not as proof of what was said. "
                       + "it is deleted after 90 days.")
                    .font(HQFont.ui(13.5))
                    .foregroundColor(HQColor.textMuted)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 0)
        }
        .hqCard(padding: 14, accent: HQColor.warning)
        .accessibilityElement(children: .combine)
    }

    private var blockToggle: some View {
        Button { alsoBlock.toggle() } label: {
            HStack(alignment: .center, spacing: 12) {
                Image(systemName: "checkmark")
                    .font(.system(size: 13, weight: .heavy))
                    .foregroundColor(alsoBlock ? HQColor.onGreen : .clear)
                    .frame(width: 24, height: 24)
                    .background(alsoBlock ? HQColor.danger : HQColor.control)
                    .overlay(Rectangle().stroke(alsoBlock ? HQColor.danger : HQColor.controlBorder, lineWidth: 1))
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 2) {
                    Text("also block @\(friend.username)")
                        .font(HQFont.ui(16, weight: .semibold))
                        .foregroundColor(HQColor.textPrimary)
                    Text("they can no longer reach you, and cannot add you again. "
                         + "your messages stay on this device.")
                        .font(HQFont.ui(13.5))
                        .foregroundColor(HQColor.textMuted)
                        .fixedSize(horizontal: false, vertical: true)
                        .multilineTextAlignment(.leading)
                }
                Spacer(minLength: 0)
            }
            .frame(maxWidth: .infinity, minHeight: HQMetric.row - 24, alignment: .leading)
            .hqCard(padding: 12)
            .contentShape(Rectangle())
        }
        .buttonStyle(HQPressStyle())
        .accessibilityLabel("also block \(friend.username)")
        .accessibilityAddTraits(alsoBlock ? [.isSelected] : [])
    }

    private func send() {
        sending = true
        Task {
            do {
                // The core files the report first and blocks only once it is
                // in: the block ends the membership the server checks.
                try await chat.report(friend, category: category, note: note.isEmpty ? nil : note,
                                      messageID: draft.reportedMessageId, block: alsoBlock, group: group)
                sending = false
                onFinished(alsoBlock)
                dismiss()
            } catch {
                sending = false
                appError = .from(error)
            }
        }
    }
}

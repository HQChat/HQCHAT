// One contact's own screen: who they are, whether their key is verified, what
// they may send, and the ways to end it. Each is a row with a name: none hides
// behind a swipe on a list row, a long press, a menu of three dots or a status
// line.

import HQChatCore
import SwiftUI

struct ContactDetailView: View {
    /// The friend's id; the contact is read live from the store.
    let peer: String
    /// Opens the conversation, or goes back to it.
    let onMessage: () -> Void
    /// The contact has left the list: leave every screen about them.
    let onRemoved: () -> Void

    @EnvironmentObject private var chat: ChatStore
    @Environment(\.dismiss) private var dismiss

    @State private var appError: AppError?
    @State private var showingVerification = false
    @State private var explainingAI = false
    @State private var reportDraft: ReportDraft?
    @State private var confirming: Confirmation?
    /// New keys were asked for; said on the row until the screen closes.
    @State private var rotationRequested = false

    private enum Confirmation: String, Identifiable {
        case block, remove, reset
        var id: String { rawValue }
    }

    /// The contact, or a placeholder for a moment after they are removed.
    private var friend: Contact {
        chat.contacts.first { $0.peerID == peer }
            ?? Contact(peerID: peer, username: String(peer.prefix(8)), inviteStatus: .accepted)
    }

    var body: some View {
        VStack(spacing: 0) {
            HQSubScreenHeader(path: "contacts/\(friend.username)") { dismiss() }
            ScrollView {
                VStack(spacing: 22) {
                    identity
                    messageButton
                    encryption
                    if !friend.isReadOnly { media }
                    if Deployment.isHelper(friend.peerID) { helper }
                    actions
                }
                .padding(HQMetric.gutter)
            }
        }
        .background(HQScreenBackground())
        #if os(iOS)
        .toolbar(.hidden, for: .navigationBar)
        .toolbar(.hidden, for: .tabBar)
        .hqSwipeNavigation(onBack: { dismiss() })
        #endif
        .hqError($appError)
        .sheet(isPresented: $showingVerification) {
            KeyVerificationView(
                friend: friend,
                safetyNumber: chat.safetyNumber(with: peer),
                onMarkVerified: { run { try await chat.setVerified(peer, true) } },
                onClearVerification: { run { try await chat.setVerified(peer, false) } }
            )
        }
        .sheet(isPresented: $explainingAI) { HelperAISheet() }
        .sheet(item: $reportDraft) { draft in
            ReportSheet(friend: friend, draft: draft) { _ in }
        }
        // `alert`, not `confirmationDialog`, whose cancel action iOS 26 never delivers.
        .alert(confirmationTitle, isPresented: Binding(get: { confirming != nil },
                                                       set: { if !$0 { confirming = nil } }),
               presenting: confirming) { what in
            Button("Cancel", role: .cancel) {}
            switch what {
            case .block:
                Button("Block", role: .destructive) { run { try await chat.block(friend) } }
            case .remove:
                Button(friend.isVanished ? "Delete" : "Remove", role: .destructive) {
                    let gone = friend
                    run {
                        try await chat.remove(gone)
                        onRemoved()
                    }
                }
            case .reset:
                Button("Reset", role: .destructive) { run { try await chat.resetSession(peer) } }
            }
        } message: { what in
            Text(confirmationMessage(what))
        }
    }

    // MARK: Sections

    private var identity: some View {
        VStack(spacing: 12) {
            HQAvatar(name: friend.username, size: 76, glow: HQColor.purple, isOnline: friend.isOnline)

            VStack(spacing: 6) {
                HStack(spacing: 8) {
                    Text("@\(friend.username)")
                        .font(HQFont.ui(22, weight: .bold))
                        .foregroundColor(HQColor.textPrimary)
                        .lineLimit(1)
                        .minimumScaleFactor(0.7)
                    if Deployment.isHelper(friend.peerID) { HelperAIMark() }
                }
                SessionStatus(friend: friend)
                // The id names this person to the server and tells two
                // contacts with one handle apart; short enough to read out.
                Text("id \(HQFingerprint.short(clientID: friend.peerID))")
                    .font(HQFont.mono(13))
                    .foregroundColor(HQColor.textSecond)
                    .textSelection(.enabled)
                    .accessibilityLabel("id \(HQFingerprint.short(clientID: friend.peerID))")
            }
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 6)
        .hqCard(padding: 16, accent: HQColor.purple)
    }

    @ViewBuilder
    private var messageButton: some View {
        if friend.isReadOnly {
            // Nothing can be sent, but the history is still there to read.
            Button("read the conversation", action: onMessage)
                .buttonStyle(HQSecondaryButtonStyle())
        } else {
            Button(action: onMessage) {
                HStack(spacing: 9) {
                    Image(systemName: "bubble.left.fill").accessibilityHidden(true)
                    Text("message")
                }
            }
            .buttonStyle(HQPrimaryButtonStyle())
            .accessibilityLabel("message")
        }
    }

    private var encryption: some View {
        let verified = friend.isKeyVerified && !friend.isVanished
        return HQGroup(title: "encryption", tint: verified ? HQColor.green : HQColor.warning) {
            HStack(spacing: 14) {
                HQIconTile(systemName: verified ? "checkmark.shield.fill" : "exclamationmark.shield.fill",
                           tint: verified ? HQColor.green : HQColor.warning)
                VStack(alignment: .leading, spacing: 2) {
                    Text(encryptionTitle)
                        .font(HQFont.ui(16, weight: .semibold))
                        .foregroundColor(HQColor.textPrimary)
                    Text(encryptionDetail)
                        .font(HQFont.ui(13))
                        .foregroundColor(HQColor.textMuted)
                        .fixedSize(horizontal: false, vertical: true)
                }
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 11)
            .frame(minHeight: HQMetric.row)
            .accessibilityElement(children: .combine)

            HQRowDivider()
            HQActionRow(icon: "qrcode", tint: HQColor.green,
                        title: verified ? "safety number" : "verify safety number",
                        subtitle: "compare it with @\(friend.username), in person or over another channel",
                        trailing: .chevron) { showingVerification = true }

            if friend.hasSession, !friend.isVanished {
                HQRowDivider()
                // The core never steps twice in a row: two steps that cross
                // would fork the session.
                HQActionRow(icon: "arrow.triangle.2.circlepath", tint: HQColor.green,
                            title: "rotate keys",
                            subtitle: rotationRequested
                                ? "asked: new keys with your next message, or with the one after their reply"
                                : "new keys with your next message, or with the one after their reply") {
                    run {
                        try await chat.rotateKeys(peer)
                        rotationRequested = true
                    }
                }
                HQRowDivider()
                HQActionRow(icon: "arrow.counterclockwise", tint: HQColor.warning,
                            title: "reset secure session",
                            subtitle: "only if messages stopped arriving between you") { confirming = .reset }
            }
        }
    }

    private var encryptionTitle: String {
        if friend.isVanished { return "this identity is gone" }
        if !friend.hasPinnedKey { return "waiting for their key" }
        return friend.isKeyVerified ? "key verified" : "key not verified"
    }

    private var encryptionDetail: String {
        if friend.isVanished {
            return "@\(friend.username) signs in with a different key now, which makes them a separate contact"
        }
        if !friend.hasPinnedKey {
            return "it arrives with the next sync, and is checked against their id before it's used"
        }
        return friend.isKeyVerified
            ? "you compared safety numbers: messages are end-to-end encrypted to this person"
            : "messages are end-to-end encrypted, but nothing yet proves this key is @\(friend.username)'s"
    }

    /// What this contact may send. Nothing of theirs is fetched, previewed or
    /// opened before its type is allowed.
    private var media: some View {
        HQGroup(title: "photos and videos", tint: HQColor.purpleLight,
                footer: "nothing of theirs is downloaded until its type is on. each file is opened in a sandbox.") {
            HQSwitchRow(title: "photos from @\(friend.username)", tint: HQColor.purpleLight,
                        isOn: allowed(.image))
                .accessibilityIdentifier("allow-photos")
            HQRowDivider()
            HQSwitchRow(title: "videos from @\(friend.username)", tint: HQColor.purpleLight,
                        isOn: allowed(.video))
                .accessibilityIdentifier("allow-videos")
        }
    }

    private func allowed(_ kind: MediaKind) -> Binding<Bool> {
        Binding(get: { friend.mediaAllowed.contains(kind) },
                set: { on in run { try await chat.setMediaAllowed(peer, kind, on) } })
    }

    private var helper: some View {
        HQGroup(title: "helper", tint: HQColor.purpleLight) {
            HQActionRow(icon: "sparkles", tint: HQColor.purpleLight,
                        title: "AI replies",
                        subtitle: "off until you send /ai on · what it shares",
                        trailing: .chevron) { explainingAI = true }
        }
    }

    private var actions: some View {
        HQGroup(title: "this contact") {
            if !friend.isReadOnly {
                HQActionRow(icon: "flag.fill", tint: HQColor.warning,
                            title: "report",
                            subtitle: "tell frncaa's moderators about @\(friend.username)") {
                    reportDraft = ReportDraft(excerpt: nil, messageId: nil)
                }
                HQRowDivider()
            }
            if friend.isBlocked {
                // The block lives on the server, so it holds across devices and re-invites.
                HQActionRow(icon: "hand.raised.slash.fill", tint: HQColor.green,
                            title: "unblock",
                            subtitle: "you invite each other again to start over") {
                    run { try await chat.unblock(friend) }
                }
                HQRowDivider()
            } else if !friend.isVanished {
                HQActionRow(icon: "hand.raised.fill", tint: HQColor.warning,
                            title: "block",
                            subtitle: "they can't reach you or add you again; the conversation stays, read-only") {
                    confirming = .block
                }
                HQRowDivider()
            }
            HQActionRow(icon: friend.isVanished ? "trash.fill" : "person.crop.circle.badge.minus",
                        tint: HQColor.danger,
                        title: friend.isVanished ? "delete conversation" : "remove contact",
                        subtitle: "deletes the conversation and shared keys from this device",
                        titleColor: HQColor.dangerLight) {
                confirming = .remove
            }
        }
    }

    // MARK: Confirmations

    private var confirmationTitle: String {
        switch confirming {
        case .block: return "Block contact"
        case .remove: return friend.isVanished ? "Delete conversation" : "Remove contact"
        case .reset: return "Reset the secure session?"
        case nil: return ""
        }
    }

    private func confirmationMessage(_ what: Confirmation) -> String {
        switch what {
        case .block:
            return "Block \(friend.username)? They can no longer reach you and cannot add you again. Your conversation stays on this device, read-only, and you can unblock them later."
        case .remove:
            // A vanished identity has no friendship left to end; only the history goes.
            return friend.isVanished
                ? "Delete this conversation with \(friend.username)? It's with an identity that no longer exists, so nothing is unfriended — the messages are just removed from this device."
                : "Remove \(friend.username)? Your conversation and shared keys are deleted from this device."
        case .reset:
            return "Only if messages stopped arriving. @\(friend.username) is asked to accept, and your messages they never received go again on the new session."
        }
    }

    /// Runs an action, surfacing its error.
    private func run(_ action: @escaping () async throws -> Void) {
        Task {
            do { try await action() } catch { appError = .from(error) }
        }
    }
}

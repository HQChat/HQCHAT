// One member of a group, as this user sees them from inside it: whether
// their key is verified, what they may send, what the admin can do about
// them, and the ways to keep them away. A member who is a contact keeps
// their contact screen; this one is the group's side of them.

import HQChatCore
import SwiftUI

struct GroupMemberScreen: View {
    let group: String
    let member: String
    let open: (GroupRoute) -> Void

    @EnvironmentObject private var chat: ChatStore
    @Environment(\.dismiss) private var dismiss

    @State private var appError: AppError?
    @State private var showingVerification = false
    @State private var reportDraft: ReportDraft?
    @State private var confirming: Confirmation?
    /// An invite to be contacts was sent from here.
    @State private var invitedAsContact = false

    private enum Confirmation: String, Identifiable {
        case remove, handOver, block
        var id: String { rawValue }
    }

    private var info: GroupChat {
        chat.groups.first { $0.id == group } ?? GroupChat(id: group, members: [], left: true)
    }

    /// The member, or what is left of them a moment after they are removed.
    private var who: GroupMemberView {
        info.member(member) ?? GroupMemberView(id: member, username: nil, me: false, friend: false, verified: false)
    }

    private var isMember: Bool { info.member(member) != nil }
    private var name: String { GroupChat.name(who, id: member) }
    private var contact: Contact { Contact(member: who) }

    var body: some View {
        VStack(spacing: 0) {
            HQSubScreenHeader(path: "groups/\(GroupWords.path(info.name))/\(name)") { dismiss() }
            ScrollView {
                VStack(spacing: 22) {
                    identity
                    if isMember {
                        encryption
                        if !who.blocked { media }
                        if info.canChange { admin }
                        person
                    }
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
                friend: contact,
                safetyNumber: chat.safetyNumber(with: member),
                onMarkVerified: { run { try await chat.setVerified(member, true) } },
                onClearVerification: { run { try await chat.setVerified(member, false) } }
            )
        }
        .sheet(item: $reportDraft) { draft in
            ReportSheet(friend: contact, draft: draft, group: group) { _ in }
        }
        .alert(confirmationTitle, isPresented: Binding(get: { confirming != nil },
                                                       set: { if !$0 { confirming = nil } }),
               presenting: confirming) { what in
            Button("Cancel", role: .cancel) {}
            switch what {
            case .remove:
                Button("Remove", role: .destructive) {
                    run {
                        try await chat.removeFromGroup(group, member: member)
                        dismiss()
                    }
                }
            case .handOver:
                Button("Make admin") { run { try await chat.handOverGroup(group, to: member) } }
            case .block:
                Button("Block", role: .destructive) { run { try await chat.setBlocked(who, true) } }
            }
        } message: { what in
            switch what {
            case .remove:
                Text("Remove \(name) from \(info.title)? Nothing written from now on reaches them. What they already received stays with them.")
            case .handOver:
                Text("Hand \(info.title) to \(name)? They become its only admin. You stay a member, and only they can give it back.")
            case .block:
                Text("Block \(name)? Nothing they write reaches you, in this group or any other, and nothing you write is sent to them. The others still see what both of you write.")
            }
        }
    }

    // MARK: Sections

    private var identity: some View {
        VStack(spacing: 12) {
            HQAvatar(name: name, size: 76, glow: HQColor.purple)
            VStack(spacing: 6) {
                Text("@\(name)")
                    .font(HQFont.ui(22, weight: .bold))
                    .foregroundColor(HQColor.textPrimary)
                    .lineLimit(1)
                    .minimumScaleFactor(0.7)
                Text(isMember ? "in \(info.title) · \(GroupDetailView.words(who, admin: info.admin))"
                              : "no longer in \(info.title)")
                    .font(HQFont.mono(12, weight: .medium))
                    .foregroundColor(isMember ? GroupDetailView.tint(who) : HQColor.warning)
                    .multilineTextAlignment(.center)
                Text("id \(HQFingerprint.short(clientID: member))")
                    .font(HQFont.mono(13))
                    .foregroundColor(HQColor.textSecond)
                    .textSelection(.enabled)
            }
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 6)
        .hqCard(padding: 16, accent: HQColor.purple)
    }

    private var encryption: some View {
        let number = chat.safetyNumber(with: member)
        return HQGroup(title: "encryption", tint: who.verified ? HQColor.green : HQColor.warning) {
            HStack(spacing: 14) {
                HQIconTile(systemName: who.verified ? "checkmark.shield.fill" : "exclamationmark.shield.fill",
                           tint: who.verified ? HQColor.green : HQColor.warning)
                VStack(alignment: .leading, spacing: 2) {
                    Text(number == nil ? "waiting for their key" : (who.verified ? "key verified" : "key not verified"))
                        .font(HQFont.ui(16, weight: .semibold))
                        .foregroundColor(HQColor.textPrimary)
                    Text(number == nil
                         ? "it arrives with the first message either of you writes here, and is checked against their id"
                         : (who.verified
                            ? "you compared safety numbers: what you write here is end-to-end encrypted to this person"
                            : "what you write here is end-to-end encrypted to each member, but nothing yet proves this key is @\(name)'s"))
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

            if number != nil {
                HQRowDivider()
                HQActionRow(icon: "qrcode", tint: HQColor.green,
                            title: who.verified ? "safety number" : "verify safety number",
                            subtitle: "compare it with @\(name), in person or over another channel",
                            trailing: .chevron) { showingVerification = true }
            }
        }
    }

    /// What this person may send, here and anywhere else they reach this user.
    private var media: some View {
        HQGroup(title: "photos and videos", tint: HQColor.purpleLight,
                footer: "nothing of theirs is downloaded until its type is on. each file is opened in a sandbox.") {
            HQSwitchRow(title: "photos from @\(name)", tint: HQColor.purpleLight, isOn: allowed(.image))
            HQRowDivider()
            HQSwitchRow(title: "videos from @\(name)", tint: HQColor.purpleLight, isOn: allowed(.video))
        }
    }

    private func allowed(_ kind: MediaKind) -> Binding<Bool> {
        Binding(get: { who.mediaAllowed.contains(kind) },
                set: { on in run { try await chat.setMediaAllowed(member, kind, on) } })
    }

    private var admin: some View {
        HQGroup(title: "admin · only you see this", tint: HQColor.green) {
            HQActionRow(icon: "key.fill", tint: HQColor.green,
                        title: "make admin",
                        subtitle: "hands the group to @\(name). you stay a member") { confirming = .handOver }
            HQRowDivider()
            HQActionRow(icon: "person.crop.circle.badge.minus", tint: HQColor.danger,
                        title: "remove from group",
                        subtitle: "nothing written from now on reaches them",
                        titleColor: HQColor.dangerLight) { confirming = .remove }
        }
    }

    @ViewBuilder
    private var person: some View {
        if who.friend {
            // Message, block and remove are on their own screen, as ever.
            HQGroup(title: "this person") {
                HQActionRow(icon: "person.crop.circle", tint: HQColor.green,
                            title: "contact",
                            subtitle: "message @\(name), block or remove them",
                            trailing: .chevron) { open(.contact(member)) }
                HQRowDivider()
                reportRow
            }
        } else {
            HQGroup(title: "this person") {
                if !who.blocked, who.username != nil {
                    HQActionRow(icon: "person.badge.plus", tint: HQColor.green,
                                title: invitedAsContact ? "invite sent" : "add contact",
                                subtitle: invitedAsContact
                                    ? "@\(name) is a contact once they accept"
                                    : "sends @\(name) an invite, to write to each other outside the group") {
                        guard !invitedAsContact else { return }
                        run {
                            try await chat.invite(name)
                            invitedAsContact = true
                        }
                    }
                    HQRowDivider()
                }
                reportRow
                HQRowDivider()
                if who.blocked {
                    HQActionRow(icon: "hand.raised.slash.fill", tint: HQColor.green,
                                title: "unblock",
                                subtitle: "what they write in your groups reaches you again") {
                        run { try await chat.setBlocked(who, false) }
                    }
                } else {
                    HQActionRow(icon: "hand.raised.fill", tint: HQColor.warning,
                                title: "block",
                                subtitle: "nothing they write reaches you, in any group") { confirming = .block }
                }
            }
        }
    }

    private var reportRow: some View {
        HQActionRow(icon: "flag.fill", tint: HQColor.warning,
                    title: "report",
                    subtitle: "tell hqchat's moderators about @\(name)") {
            reportDraft = ReportDraft(excerpt: nil, messageId: nil)
        }
    }

    private var confirmationTitle: String {
        switch confirming {
        case .remove: return "Remove from group"
        case .handOver: return "Make admin"
        case .block: return "Block member"
        case nil: return ""
        }
    }

    /// Runs an action, surfacing its error.
    private func run(_ action: @escaping () async throws -> Void) {
        Task {
            do { try await action() } catch { appError = .from(error) }
        }
    }
}

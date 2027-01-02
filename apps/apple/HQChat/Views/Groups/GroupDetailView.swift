// A group's own screen, laid out as a contact's: what it is, who is in it,
// who was asked, and the way out. What only the admin can do shows only to
// the admin.

import HQChatCore
import SwiftUI

struct GroupDetailView: View {
    /// The group's id; the group is read live from the store.
    let group: String
    let open: (GroupRoute) -> Void
    /// The group has left the list: leave every screen about it.
    let onGone: () -> Void

    @EnvironmentObject private var chat: ChatStore
    @Environment(\.dismiss) private var dismiss

    @State private var appError: AppError?
    @State private var confirming: Confirmation?
    @State private var renaming = false
    @State private var newName = ""
    /// The row a refusal belongs under, and its words.
    @State private var refusal: String?

    private enum Confirmation: String, Identifiable {
        case leave, forget
        var id: String { rawValue }
    }

    /// The most members a group holds, pending invitations included.
    static let memberLimit = 32

    private var info: GroupChat {
        chat.groups.first { $0.id == group } ?? GroupChat(id: group, members: [], left: true)
    }

    var body: some View {
        VStack(spacing: 0) {
            HQSubScreenHeader(path: "groups/\(GroupWords.path(info.name))") { dismiss() }
            ScrollView {
                VStack(spacing: 22) {
                    identity
                    if info.left {
                        kept
                    } else {
                        if info.canChange { settings }
                        members
                        if info.iAmAdmin, !info.invited.isEmpty { invited }
                        leaving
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
        .alert("Rename group", isPresented: $renaming) {
            TextField("group name", text: $newName)
            Button("Cancel", role: .cancel) {}
            Button("Save") {
                let name = newName.trimmingCharacters(in: .whitespacesAndNewlines)
                guard name != info.name else { return }
                guard NewGroupView.isValid(name) else {
                    appError = .validation(NewGroupView.nameRule)
                    return
                }
                run { try await chat.renameGroup(group, to: name) }
            }
        } message: {
            Text("Only members can read a group's name.")
        }
        // `alert`, not `confirmationDialog`, whose cancel action iOS 26 never delivers.
        .alert(confirming == .forget ? "Delete this group" : "Leave group",
               isPresented: Binding(get: { confirming != nil }, set: { if !$0 { confirming = nil } }),
               presenting: confirming) { what in
            Button("Cancel", role: .cancel) {}
            switch what {
            case .leave:
                Button("Leave", role: .destructive) { run { try await chat.leaveGroup(group) } }
            case .forget:
                Button("Delete", role: .destructive) {
                    run {
                        try await chat.forgetGroup(group)
                        onGone()
                    }
                }
            }
        } message: { what in
            switch what {
            case .leave:
                Text(info.iAmAdmin && info.members.count > 1
                     ? "You are the admin. If you leave without handing \(info.title) to someone, nobody can be added or removed any more. Nothing written after you leave reaches you."
                     : "Leave \(info.title)? Nothing written after you leave reaches you. What you have stays on this device, read-only.")
            case .forget:
                Text("Delete what this device keeps of \(info.title)? Its messages and files are removed from this device.")
            }
        }
    }

    // MARK: Sections

    private var identity: some View {
        VStack(spacing: 12) {
            HQAvatar(name: info.title, size: 76, glow: HQColor.green)
            VStack(spacing: 6) {
                Text(info.title)
                    .font(HQFont.ui(22, weight: .bold))
                    .foregroundColor(HQColor.textPrimary)
                    .lineLimit(2)
                    .multilineTextAlignment(.center)
                    .minimumScaleFactor(0.7)
                Text(statusLine)
                    .font(HQFont.mono(12, weight: .medium))
                    .foregroundColor(info.left || info.frozen ? HQColor.warning : HQColor.green)
                    .multilineTextAlignment(.center)
            }
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 6)
        .hqCard(padding: 16, accent: HQColor.green)
        .accessibilityElement(children: .combine)
    }

    private var statusLine: String {
        let status = GroupWords.status(members: info.members.count, left: info.left, frozen: info.frozen)
        return info.iAmAdmin ? "\(status) · you are the admin" : status
    }

    /// After leaving: only the copy on this device is left to deal with.
    private var kept: some View {
        HQGroup(title: "this device",
                footer: "you are no longer in this group. nothing written in it reaches you.") {
            HQActionRow(icon: "bubble.left.fill", tint: HQColor.green,
                        title: "read the conversation",
                        subtitle: "what arrived while you were in it",
                        trailing: .chevron) { dismiss() }
            HQRowDivider()
            HQActionRow(icon: "trash.fill", tint: HQColor.danger,
                        title: "delete from this device",
                        subtitle: "removes its messages and files here",
                        titleColor: HQColor.dangerLight) { confirming = .forget }
        }
    }

    private var settings: some View {
        HQGroup(title: "group", tint: HQColor.green) {
            HQActionRow(icon: "pencil", tint: HQColor.green,
                        title: "rename",
                        subtitle: "only members can read the name",
                        trailing: .chevron) {
                newName = info.name ?? ""
                renaming = true
            }
        }
    }

    private var members: some View {
        let taken = info.members.count + info.invited.count
        let full = taken >= Self.memberLimit
        return HQGroup(title: info.iAmAdmin
                        ? "members · \(info.members.count) of \(Self.memberLimit)"
                        : "members · \(info.members.count)",
                       tint: HQColor.purpleLight,
                       footer: memberFooter(full: full)) {
            if info.canChange {
                HQActionRow(icon: "person.badge.plus", tint: full ? HQColor.textDim : HQColor.green,
                            title: "invite a contact",
                            subtitle: "they join once they accept",
                            trailing: .chevron,
                            titleColor: full ? HQColor.textOff : HQColor.textPrimary) {
                    if full {
                        refusal = ChatStore.groupFull
                    } else {
                        refusal = nil
                        open(.invite(group))
                    }
                }
                .accessibilityIdentifier("group-invite")
                HQRowDivider()
            }
            ForEach(Array(sortedMembers.enumerated()), id: \.element.id) { i, member in
                if i > 0 { HQRowDivider() }
                if member.me {
                    GroupPersonRow(name: GroupChat.name(member, id: member.id),
                                   detail: member.id == info.admin ? "you · admin" : "you") { EmptyView() }
                } else {
                    Button { open(.member(group: group, member: member.id)) } label: {
                        GroupPersonRow(name: GroupChat.name(member, id: member.id),
                                       detail: Self.words(member, admin: info.admin),
                                       detailTint: Self.tint(member)) {
                            Image(systemName: "chevron.right")
                                .font(.system(size: 13, weight: .semibold))
                                .foregroundColor(HQColor.textSecond)
                                .accessibilityHidden(true)
                        }
                    }
                    .buttonStyle(HQPressStyle())
                }
            }
        }
    }

    private func memberFooter(full: Bool) -> String? {
        if let refusal { return refusal.lowercased() }
        if info.frozen { return "this group has no admin any more, so nobody can be added or removed." }
        if info.adminIsBlocked { return "you blocked this group's admin: changes to it no longer reach you. leaving is the way out." }
        if full, info.canChange { return ChatStore.groupFull.lowercased() }
        return nil
    }

    /// This user first, then the admin, then by name.
    private var sortedMembers: [GroupMemberView] {
        info.members.sorted { a, b in
            if a.me != b.me { return a.me }
            if (a.id == info.admin) != (b.id == info.admin) { return a.id == info.admin }
            return GroupChat.name(a, id: a.id).lowercased() < GroupChat.name(b, id: b.id).lowercased()
        }
    }

    /// `admin · contact · verified`, `not a contact`, `blocked`.
    static func words(_ m: GroupMemberView, admin: String?) -> String {
        var parts: [String] = []
        if m.id == admin { parts.append("admin") }
        if m.blocked {
            parts.append("blocked")
        } else if m.friend {
            parts.append("contact")
            parts.append(m.verified ? "verified" : "not verified")
        } else {
            parts.append("not a contact")
            if m.verified { parts.append("verified") }
        }
        return parts.joined(separator: " · ")
    }

    /// Never green when unverified, as on a contact.
    static func tint(_ m: GroupMemberView) -> Color {
        if m.blocked { return HQColor.warning }
        return m.verified ? HQColor.green : (m.friend ? HQColor.textSecond : HQColor.warning)
    }

    private var invited: some View {
        HQGroup(title: "invited · \(info.invited.count)", tint: HQColor.warning,
                footer: "only you see these. each joins once they accept.") {
            ForEach(Array(info.invited.enumerated()), id: \.element.id) { i, invitee in
                if i > 0 { HQRowDivider() }
                let name = invitee.username ?? String(invitee.id.prefix(8))
                GroupPersonRow(name: name,
                               detail: "invite sent · \(HQStamp.compact(Date(milliseconds: invitee.sentAt)) ?? "")",
                               detailTint: HQColor.warning) {
                    Button("withdraw") { run { try await chat.cancelGroupInvite(group, peer: invitee.id) } }
                        .buttonStyle(HQCompactButtonStyle())
                        .accessibilityLabel("withdraw the invitation to \(name)")
                }
            }
        }
    }

    private var leaving: some View {
        HQGroup(title: "this group") {
            HQActionRow(icon: "rectangle.portrait.and.arrow.right", tint: HQColor.danger,
                        title: "leave group",
                        subtitle: info.iAmAdmin && info.members.count > 1
                            ? "hand it to someone first, or it stays without an admin"
                            : "nothing written after you leave reaches you",
                        titleColor: HQColor.dangerLight) { confirming = .leave }
        }
    }

    /// Runs an action, surfacing its error.
    private func run(_ action: @escaping () async throws -> Void) {
        Task {
            do { try await action() } catch { appError = .from(error) }
        }
    }
}

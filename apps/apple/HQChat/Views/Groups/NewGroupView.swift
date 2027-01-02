import HQChatCore
import SwiftUI

/// A new group: its name, and which contacts to invite. The user becomes
/// its admin; each person invited joins once they accept.
struct NewGroupView: View {
    /// Called with the new group's id.
    let onCreated: (String) -> Void

    @EnvironmentObject private var chat: ChatStore
    @Environment(\.dismiss) private var dismiss

    @State private var name = ""
    @State private var picked: Set<String> = []
    @State private var creating = false
    @State private var appError: AppError?

    /// A name the protocol takes: something to show, in at most 64 bytes.
    static func isValid(_ name: String) -> Bool {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        return !trimmed.isEmpty && trimmed.utf8.count <= 64
            && !trimmed.unicodeScalars.contains { CharacterSet.controlCharacters.contains($0) }
    }

    /// What a name that is not valid is told.
    static let nameRule = "A group needs a name, and a short one: 64 letters at most, fewer with accents or emoji."

    /// Contacts who can be written to, by name.
    private var contacts: [Contact] {
        chat.contacts
            .filter { $0.inviteStatus == .accepted && !$0.isReadOnly }
            .sorted { $0.username.lowercased() < $1.username.lowercased() }
    }

    /// The admin counts too.
    private var room: Int { GroupDetailView.memberLimit - 1 }

    var body: some View {
        VStack(spacing: 0) {
            HQSubScreenHeader(path: "groups/new") { dismiss() }
            ScrollView {
                VStack(alignment: .leading, spacing: 22) {
                    VStack(alignment: .leading, spacing: 8) {
                        HQFieldLabel(text: "group name", tint: HQColor.purpleLight)
                        HQTextField(placeholder: "weekend hike", text: $name)
                            .accessibilityIdentifier("group-name")
                        Text("only members can read the name.")
                            .font(HQFont.ui(13))
                            .foregroundColor(HQColor.textMuted)
                    }
                    if contacts.isEmpty {
                        Text("you have no contacts to invite yet. you can make the group now and invite them later.")
                            .font(HQFont.ui(13))
                            .foregroundColor(HQColor.textMuted)
                    } else {
                        HQGroup(title: picked.isEmpty ? "invite contacts" : "invite contacts · \(picked.count) picked",
                                tint: HQColor.green,
                                footer: picked.count >= room ? ChatStore.groupFull.lowercased() : nil) {
                            ForEach(Array(contacts.enumerated()), id: \.element.id) { i, contact in
                                if i > 0 { HQRowDivider() }
                                PickRow(contact: contact, picked: picked.contains(contact.peerID)) {
                                    toggle(contact.peerID)
                                }
                            }
                        }
                    }
                }
                .padding(HQMetric.gutter)
            }
            VStack(spacing: 8) {
                Button(action: create) {
                    HStack(spacing: 9) {
                        if creating {
                            ProgressView().controlSize(.small)
                        } else {
                            Image(systemName: "person.3.fill").accessibilityHidden(true)
                        }
                        Text(picked.isEmpty ? "create group" : "create group · invite \(picked.count)")
                    }
                }
                .buttonStyle(HQPrimaryButtonStyle())
                .disabled(!Self.isValid(name) || creating)
                .accessibilityIdentifier("group-create")
                Text("each person has to accept. you are the admin, and you can hand that over.")
                    .font(HQFont.ui(13))
                    .foregroundColor(HQColor.textMuted)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            .padding(.horizontal, HQMetric.gutter)
            .padding(.top, 10)
            .padding(.bottom, 14)
        }
        .background(HQScreenBackground())
        #if os(iOS)
        .toolbar(.hidden, for: .navigationBar)
        .toolbar(.hidden, for: .tabBar)
        .hqSwipeNavigation(onBack: { dismiss() })
        #endif
        .hqError($appError)
    }

    private func toggle(_ peer: String) {
        if picked.contains(peer) {
            picked.remove(peer)
        } else if picked.count < room {
            picked.insert(peer)
        }
    }

    private func create() {
        let title = name.trimmingCharacters(in: .whitespacesAndNewlines)
        // In the list's order, so the invitations go out as they read.
        let peers = contacts.map(\.peerID).filter(picked.contains)
        creating = true
        Task {
            do {
                onCreated(try await chat.createGroup(title, inviting: peers))
            } catch {
                appError = .from(error)
            }
            creating = false
        }
    }
}

/// A contact with a box to tick.
private struct PickRow: View {
    let contact: Contact
    let picked: Bool
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            GroupPersonRow(name: contact.username, detail: SessionStatus.text(contact),
                           detailTint: SessionStatus.tint(contact)) {
                ZStack {
                    Rectangle()
                        .fill(picked ? HQColor.green : HQColor.controlOff)
                    Rectangle()
                        .stroke(picked ? HQColor.greenBright : HQColor.controlBorder, lineWidth: 1)
                    if picked {
                        Image(systemName: "checkmark")
                            .font(.system(size: 13, weight: .bold))
                            .foregroundColor(HQColor.onGreen)
                    }
                }
                .frame(width: 24, height: 24)
                .accessibilityHidden(true)
            }
        }
        .buttonStyle(HQPressStyle())
        .accessibilityLabel(contact.username)
        .accessibilityValue(picked ? "picked" : "not picked")
        .accessibilityAddTraits(picked ? [.isSelected] : [])
    }
}

/// Inviting contacts to a group that exists (its admin only): each row sends
/// one invitation.
struct InviteToGroupView: View {
    let group: String

    @EnvironmentObject private var chat: ChatStore
    @Environment(\.dismiss) private var dismiss

    @State private var appError: AppError?
    /// Invitations on their way to the server.
    @State private var sending: Set<String> = []
    /// What the server said about the last one it refused, under the list.
    @State private var refusal: String?

    private var info: GroupChat {
        chat.groups.first { $0.id == group } ?? GroupChat(id: group, members: [], left: true)
    }

    /// Contacts who can be written to and are not in the group yet.
    private var candidates: [Contact] {
        let inside = Set(info.members.map(\.id))
        return chat.contacts
            .filter { $0.inviteStatus == .accepted && !$0.isReadOnly && !inside.contains($0.peerID) }
            .sorted { $0.username.lowercased() < $1.username.lowercased() }
    }

    private var invited: Set<String> { Set(info.invited.map(\.id)) }

    var body: some View {
        VStack(spacing: 0) {
            HQSubScreenHeader(path: "groups/\(GroupWords.path(info.name))/invite") { dismiss() }
            if candidates.isEmpty {
                HQEmptyState(title: "nobody left to invite",
                             message: "every contact of yours is in this group already. only a contact can be invited.",
                             systemImage: "person.2")
                    .frame(maxHeight: .infinity)
            } else {
                ScrollView {
                    HQGroup(title: "your contacts", tint: HQColor.green,
                            footer: refusal?.lowercased() ?? "each joins once they accept. only a contact can be invited.") {
                        ForEach(Array(candidates.enumerated()), id: \.element.id) { i, contact in
                            if i > 0 { HQRowDivider() }
                            let asked = invited.contains(contact.peerID)
                            GroupPersonRow(name: contact.username,
                                           detail: asked ? "invite sent" : SessionStatus.text(contact),
                                           detailTint: asked ? HQColor.warning : SessionStatus.tint(contact)) {
                                if asked {
                                    Button("withdraw") {
                                        run(contact.peerID) { try await chat.cancelGroupInvite(group, peer: contact.peerID) }
                                    }
                                    .buttonStyle(HQCompactButtonStyle())
                                    .accessibilityLabel("withdraw the invitation to \(contact.username)")
                                } else {
                                    Button("invite") {
                                        run(contact.peerID) { try await chat.inviteToGroup(group, peer: contact.peerID) }
                                    }
                                    .buttonStyle(HQCompactButtonStyle(look: .primary))
                                    .disabled(sending.contains(contact.peerID))
                                    .accessibilityLabel("invite \(contact.username)")
                                }
                            }
                        }
                    }
                    .padding(HQMetric.gutter)
                }
            }
        }
        .background(HQScreenBackground())
        #if os(iOS)
        .toolbar(.hidden, for: .navigationBar)
        .toolbar(.hidden, for: .tabBar)
        .hqSwipeNavigation(onBack: { dismiss() })
        #endif
        .hqError($appError)
    }

    /// Runs one row's action. A refusal about the group is said under the
    /// list; anything else is an alert.
    private func run(_ peer: String, _ action: @escaping () async throws -> Void) {
        sending.insert(peer)
        refusal = nil
        Task {
            do {
                try await action()
            } catch let AppError.server(code, message) where code.map(GroupWords.refusals.contains) == true {
                refusal = message
            } catch {
                appError = .from(error)
            }
            sending.remove(peer)
        }
    }
}

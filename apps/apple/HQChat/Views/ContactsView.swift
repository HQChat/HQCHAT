#if os(iOS)
import SwiftUI

/// The Contacts tab: pending invites, established contacts, blocked and vanished
/// identities, and adding someone new.
struct ContactsView: View {
    @EnvironmentObject var appState: AppState
    @EnvironmentObject var chat: ChatStore

    let profileManager: ProfileManager?

    @State private var path = NavigationPath()
    @State private var appError: AppError?
    /// The rows whose action waits for the server: an answer can take as
    /// long as the link is slow.
    @State private var busy: Set<String> = []
    @State private var friendToRemove: Contact?
    @State private var friendToBlock: Contact?
    /// The rows with swipe actions, so their swipes don't also change tab.
    @State private var swipeClaims = HQSwipeClaims()

    private var scoped: [Contact] { chat.contacts.sorted { $0.username < $1.username } }

    private var incoming: [Contact] { scoped.filter { $0.inviteStatus == .inviteReceived } }
    private var outgoing: [Contact] { scoped.filter { $0.inviteStatus == .inviteSent } }
    private var accepted: [Contact] { scoped.filter { $0.inviteStatus == .accepted } }
    /// Read-only histories (a vanished identity, or one the user blocked) are
    /// listed apart from the people who can be written to.
    private var vanished: [Contact] { accepted.filter(\.isVanished) }
    private var blocked: [Contact] { scoped.filter(\.isBlocked) }
    private var reachable: [Contact] { accepted.filter { !$0.isVanished && !$0.isBlocked } }

    var body: some View {
        NavigationStack(path: $path) {
            VStack(spacing: 0) {
                HQScreenHeader(path: "contacts", appState: appState, profileManager: profileManager)
                if scoped.isEmpty {
                    HQEmptyState(title: "no contacts yet",
                                 message: "add someone by their username to start messaging securely",
                                 actionTitle: "add contact",
                                 action: { path.append(Route.add) })
                        .frame(maxHeight: .infinity)
                } else {
                    contactList
                }
                // At the bottom, within thumb reach, without pushing the list down.
                if !scoped.isEmpty {
                    Button { path.append(Route.add) } label: {
                        HStack(spacing: 9) {
                            Image(systemName: "person.badge.plus").accessibilityHidden(true)
                            Text("add contact")
                        }
                    }
                    .buttonStyle(HQPrimaryButtonStyle())
                    .accessibilityLabel("add contact")
                    .padding(.horizontal, HQMetric.gutter)
                    .padding(.top, 10)
                    .padding(.bottom, 14)
                }
            }
            .background(HQScreenBackground())
            .hqTabSwipe(claims: swipeClaims)
            // The prompt header names the screen.
            .toolbar(.hidden, for: .navigationBar)
            .navigationDestination(for: Route.self) { route in
                switch route {
                case .add:
                    addContact
                case let .detail(peer):
                    ContactDetailView(peer: peer,
                                      onMessage: { path.append(Route.chat(peer)) },
                                      onRemoved: { path = NavigationPath() })
                case let .chat(peer):
                    ChatView(peer: peer, profileManager: profileManager)
                }
            }
            .hqError($appError)
            .alert("Remove contact", isPresented: isPresent($friendToRemove), presenting: friendToRemove) { friend in
                Button("Cancel", role: .cancel) {}
                Button("Remove", role: .destructive) { remove(friend) }
            } message: { friend in
                // A vanished identity has no friendship left to end; only the history goes.
                Text(friend.isVanished
                     ? "Delete this conversation with \(friend.username)? It's with an identity that no longer exists, so nothing is unfriended — the messages are just removed from this device."
                     : "Remove \(friend.username)? Your conversation and shared keys are deleted from this device.")
            }
            // An alert rather than a confirmationDialog, whose cancel action iOS 26
            // never delivers.
            .alert("Block contact", isPresented: isPresent($friendToBlock), presenting: friendToBlock) { friend in
                Button("Cancel", role: .cancel) {}
                Button("Block", role: .destructive) { block(friend) }
            } message: { friend in
                Text("Block \(friend.username)? They can no longer reach you and cannot add you again. Your conversation stays on this device, read-only, and you can unblock them later.")
            }
        }
    }

    private var contactList: some View {
        List {
            // A friend asks this user into a group: a question like the ones under it.
            if !chat.groupInvites.isEmpty {
                Section(header: HQFieldLabel(text: "invited to a group · \(chat.groupInvites.count)", tint: HQColor.green)) {
                    ForEach(chat.groupInvites, id: \.group) { invite in
                        GroupInviteRow(invite: invite,
                                       onJoin: { run(row: invite.group) { try await chat.acceptGroup(invite.group) } },
                                       onDecline: { run(row: invite.group) { try await chat.declineGroup(invite.group) } },
                                       working: busy.contains(invite.group))
                            .hqListRow()
                    }
                }
            }
            section("wants to connect", incoming, tint: HQColor.purpleLight) { friend in
                ContactRow(friend: friend, onAccept: { accept(friend) }, onCancel: { cancel(friend) },
                           working: busy.contains(friend.peerID))
            }
            section("invites you sent", outgoing, tint: HQColor.warning) { friend in
                ContactRow(friend: friend, onCancel: { cancel(friend) }, working: busy.contains(friend.peerID))
            }
            // A contact opens its own screen, where message, verify, block and
            // remove are rows with names. The swipes stay as shortcuts.
            section("contacts", reachable) { friend in
                NavigationLink(value: Route.detail(friend.peerID)) {
                    ContactRow(friend: friend)
                }
                .hqClaimsSwipe(swipeClaims)
                .swipeActions(edge: .trailing) {
                    Button(role: .destructive) {
                        friendToRemove = friend
                    } label: {
                        Label("Remove", systemImage: "person.crop.circle.badge.minus")
                    }
                    // The tab bar's green tint would otherwise colour a destructive action.
                    .tint(HQColor.danger)
                    Button {
                        friendToBlock = friend
                    } label: {
                        Label("Block", systemImage: "hand.raised")
                    }
                    .tint(HQColor.warning)
                }
            }
            // The block lives on the server, so it holds across devices and re-invites.
            section("blocked", blocked, tint: HQColor.warning) { friend in
                NavigationLink(value: Route.detail(friend.peerID)) {
                    ContactRow(friend: friend, onUnblock: { run { try await chat.unblock(friend) } })
                }
            }
            // The person re-keyed; their new identity is a separate contact above.
            section("identities that are gone", vanished, tint: HQColor.warning) { friend in
                NavigationLink(value: Route.detail(friend.peerID)) {
                    ContactRow(friend: friend)
                }
                .hqClaimsSwipe(swipeClaims)
                .swipeActions(edge: .trailing) {
                    Button(role: .destructive) {
                        friendToRemove = friend
                    } label: {
                        Label("Delete", systemImage: "trash")
                    }
                    .tint(HQColor.danger)
                }
            }
        }
        .hqList()
        .refreshable { chat.refresh() }
    }

    @ViewBuilder
    private func section<Row: View>(_ title: String, _ friends: [Contact],
                                    tint: Color = HQColor.textSecond,
                                    @ViewBuilder row: @escaping (Contact) -> Row) -> some View {
        if !friends.isEmpty {
            Section(header: HQFieldLabel(text: "\(title) · \(friends.count)", tint: tint)) {
                ForEach(friends) { friend in
                    row(friend)
                        .hqListRow()
                }
            }
        }
    }

    private var addContact: some View {
        AddContactView(pendingUsernames: Set(outgoing.map(\.username)),
                       // A vanished identity's handle belongs to whoever holds it now.
                       contactUsernames: Set(accepted.filter { !$0.isVanished }.map(\.username)),
                       incomingUsernames: Set(incoming.map(\.username)),
                       myUsername: profileManager?.currentProfile?.username)
    }

    /// Where this tab can go: the search, a contact's screen, and from there
    /// the conversation.
    private enum Route: Hashable {
        case add
        case detail(String)
        case chat(String)
    }

    // MARK: Actions

    private func accept(_ friend: Contact) {
        run(row: friend.peerID) { try await chat.accept(friend) }
    }

    private func cancel(_ friend: Contact) {
        run(row: friend.peerID) { try await chat.cancel(friend) }
    }

    /// By id, not by handle: after an identity change two rows share a handle.
    private func remove(_ friend: Contact) {
        run { try await chat.remove(friend) }
    }

    private func block(_ friend: Contact) {
        run { try await chat.block(friend) }
    }

    /// Runs a friend-graph action, surfacing its error. With a `row`, that
    /// row is busy until the answer is in, and takes no second action meanwhile.
    private func run(row: String? = nil, _ action: @escaping () async throws -> Void) {
        if let row {
            guard !busy.contains(row) else { return }
            busy.insert(row)
        }
        Task {
            do { try await action() } catch { appError = .from(error) }
            if let row { busy.remove(row) }
        }
    }

    /// Presents while `item` is set; dismissal clears it.
    private func isPresent<T>(_ item: Binding<T?>) -> Binding<Bool> {
        Binding(get: { item.wrappedValue != nil }, set: { if !$0 { item.wrappedValue = nil } })
    }
}
#endif

// The Chats tab: conversations only, with one person or with a group.
// Contacts and invites live in their own tab, so this list stops mixing
// three jobs into one screen.

#if os(iOS)
import SwiftUI

struct ChatListView: View {
    @EnvironmentObject var appState: AppState
    @EnvironmentObject var chat: ChatStore

    let profileManager: ProfileManager?

    /// Navigation path, so a demo or screenshot run can open a conversation
    /// without a tap.
    @State private var path = NavigationPath()
    @State private var appError: AppError?

    /// Only established contacts get a conversation. Pending invites can't be
    /// messaged — they have no secure channel yet — so showing them here would
    /// just be a row that fails when tapped.
    private var conversations: [Contact] {
        chat.contacts
            .filter { $0.inviteStatus == .accepted }
            // Most recently active first. Alphabetical is right for a contact
            // list and wrong for a conversation list — the thread you just
            // replied to should not be three screens down because of its name.
            .sorted { lastActivity($0) > lastActivity($1) }
    }

    /// When this conversation last moved. Never-used threads sort to the bottom
    /// but keep a stable order among themselves.
    private func lastActivity(_ friend: Contact) -> Date {
        friend.lastMessage?.timestamp ?? .distantPast
    }

    /// One row of the list: a conversation with a person, or a group.
    private enum Row: Identifiable {
        case friend(Contact)
        case group(GroupChat)

        var id: String {
            switch self {
            case let .friend(c): return c.id
            case let .group(g): return "group:\(g.id)"
            }
        }

        var lastActivity: Date {
            switch self {
            case let .friend(c): return c.lastMessage?.timestamp ?? .distantPast
            case let .group(g): return g.lastMessage?.timestamp ?? .distantPast
            }
        }
    }

    /// People and groups in one list, the most recently active first. A
    /// group the user left sinks under the ones still alive.
    private var rows: [Row] {
        let live = conversations.map(Row.friend) + chat.groups.filter { !$0.left }.map(Row.group)
        return live.sorted { $0.lastActivity > $1.lastActivity }
            + chat.groups.filter(\.left).map(Row.group)
    }

    var body: some View {
        NavigationStack(path: $path) {
            VStack(spacing: 0) {
                HQScreenHeader(path: "chats", appState: appState, profileManager: profileManager)

                if rows.isEmpty {
                    HQEmptyState(
                        title: "no conversations yet",
                        message: "add someone by their username to start messaging securely",
                        actionTitle: "go to contacts",
                        action: { appState.selectedTab = .contacts }
                    )
                    .frame(maxHeight: .infinity)
                } else {
                    List(rows) { row in
                        // A button, not a `NavigationLink`: the link draws the
                        // system's chevron, and here the time and the unread
                        // badge are the row's right edge.
                        Button {
                            switch row {
                            case let .friend(friend): path.append(friend)
                            case let .group(group): path.append(GroupRoute.chat(group.id))
                            }
                        } label: {
                            Group {
                                switch row {
                                case let .friend(friend): ContactRow(friend: friend, style: .conversation)
                                case let .group(group): GroupRow(group: group)
                                }
                            }
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(HQPressStyle())
                        .hqListRow()
                    }
                    .hqList()
                    .contentMargins(.top, 10, for: .scrollContent)
                    .refreshable { chat.refresh() }
                }
                // A group starts from the people in it: offered once there is
                // someone to invite, under the list, within thumb reach.
                if !conversations.isEmpty || !chat.groups.isEmpty {
                    Button { path.append(GroupRoute.new) } label: {
                        HStack(spacing: 9) {
                            Image(systemName: "person.3.fill").accessibilityHidden(true)
                            Text("new group")
                        }
                    }
                    .buttonStyle(HQSecondaryButtonStyle())
                    .accessibilityIdentifier("new-group")
                    .padding(.horizontal, HQMetric.gutter)
                    .padding(.top, 10)
                    .padding(.bottom, 14)
                }
            }
            .background(HQScreenBackground())
            .hqTabSwipe()
            // The prompt header names the screen; a system title on top of it
            // would say it twice, in a different voice.
            .toolbar(.hidden, for: .navigationBar)
            .navigationDestination(for: Contact.self) { friend in
                ChatView(peer: friend.peerID, profileManager: profileManager)
            }
            .groupDestinations(path: $path, profileManager: profileManager)
            .hqError($appError)
            .onAppear {
                // Demo: deep-link straight into a conversation to showcase chat.
                if PersistenceController.isDemo, path.isEmpty,
                   ProcessInfo.processInfo.environment["DEMO_CHAT"] == "1",
                   let friend = conversations.first(where: { $0.lastMessage != nil })
                        ?? conversations.first {
                    path.append(friend)
                }
            }
            // One prompt, here, for every preview on the list. Asking from a
            // screen's `task` rather than from a row keeps authentication off
            // the render path entirely.
            .task { await chat.unlock() }
        }
    }
}
#endif

// iPhone shell: a bottom tab bar replacing the old "…" toolbar menu.
//
// macOS keeps `FriendListView`'s NavigationSplitView + profile rail — a tab bar
// is the wrong shape for a desktop window, and the split view is right there.

#if os(iOS)
import SwiftUI

struct RootTabView: View {
    @EnvironmentObject var appState: AppState
    @EnvironmentObject var chat: ChatStore

    let profileManager: ProfileManager?

    @ObservedObject private var notifications = NotificationService.shared

    /// The selection lives on `AppState` (as `AppTab`), not here: the
    /// "username taken" banner that switches to Settings sits at the root now,
    /// above this view, and cannot reach `@State` declared inside it.
    private var tab: Binding<AppTab> { $appState.selectedTab }

    var body: some View {
        TabView(selection: tab) {
            ChatListView(profileManager: profileManager)
            .tabItem { Label("chats", systemImage: "bubble.left.and.bubble.right.fill") }
            .badge(notifications.unreadMessages)
            .tag(AppTab.chats)

            ContactsView(profileManager: profileManager)
            .tabItem { Label("contacts", systemImage: "person.2.fill") }
            .badge(notifications.pendingInvites)
            .tag(AppTab.contacts)

            SettingsView(profileManager: profileManager, isEmbedded: true)
                .tabItem { Label("settings", systemImage: "gearshape.fill") }
                .tag(AppTab.settings)
        }
        .tint(HQColor.green)
        // Swiping between tabs lives on each tab's root screen (`hqTabSwipe`), not
        // here: around the `TabView` it also fired on every pushed screen.
        .onAppear { chat.refresh() }
    }
}
#endif

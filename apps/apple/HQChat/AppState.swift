// Shared app state for macOS and iOS targets.

import SwiftUI
import SwiftData
import Foundation
import HQChatCore
#if os(iOS)
import UIKit
#endif

/// The iPhone tab bar's tabs, declared outside the iOS-only view so AppState
/// can hold the selection on both platforms.
enum AppTab: Hashable {
    case chats, contacts, settings

    /// Tabs in bar order, so a swipe moves the way the bar reads.
    static let ordered: [AppTab] = [.chats, .contacts, .settings]

    /// Lets a UI test (or a demo run) open straight onto a given tab:
    /// `SIMCTL_CHILD_DEMO_TAB=contacts`.
    static var initialFromEnvironment: AppTab {
        switch ProcessInfo.processInfo.environment["DEMO_TAB"] {
        case "contacts": return .contacts
        case "settings": return .settings
        default: return .chats
        }
    }
}

@MainActor
class AppState: ObservableObject {
    @Published var isAuthenticated = false
    /// Errors with no owning screen, presented once at the root.
    @Published var lastError: AppError?
    @Published var connectionStatus: ConnectionStatus = .disconnected
    /// The link dropped after being up, and the core is bringing it back.
    @Published var isReconnecting = false
    @Published var profileManager: ProfileManager?
    @Published var hasActiveProfile = false
    @Published var showingProfileSwitcher = false  // iOS: drives the profile-switch sheet
    /// macOS: shows the Settings sheet (the root banners need to open it).
    @Published var showingSettings = false
    /// iOS: the selected tab (the root banners need to change it).
    @Published var selectedTab: AppTab = AppTab.initialFromEnvironment
    /// The username asked for, which the server would not give; named on the
    /// screen that asks for another.
    @Published var usernameRejected: String?
    /// The open profile is in hide mode (`TransportMode`): its traffic goes
    /// through ordinary web requests only.
    @Published var hideMode = false
    /// The active profile holds no username and none is waiting to be claimed:
    /// the app asks for one before anything else shows.
    @Published private(set) var usernameNeeded = false
    /// The active profile's conversations and actions.
    @Published private(set) var chat: ChatStore?
    /// A profile whose identity predates HQC v5.1, waiting for the user to
    /// renew it, or being renewed.
    @Published private(set) var migration: MigrationState = .none
    /// The server refused this build's HQC revision (426): only an update helps.
    @Published private(set) var updateRequired = false
    /// The team's announcement, until this device dismisses it.
    @Published private(set) var announcement: Announcement?
    private var announcementCheckedAt: Date?

    enum MigrationState: Equatable {
        case none
        /// The identity predates HQC v5.1 and can never sign in again: the
        /// screen explains, and `renewIdentity` makes a new one.
        case legacy(LegacyProfile)
        case running(LegacyProfile)
    }

    enum LegacyProfile: Equatable {
        /// Still in the 3.1.1 store, never moved to the core.
        case beforeCore
        /// In the core, with a pre-v5.1 identity.
        case core
    }

    enum ConnectionStatus: Equatable {
        /// A new identity's prekey schedule is being built (a second or two
        /// on a phone): nothing can connect until it is.
        case makingKeys
        case disconnected
        case connecting
        case connected
        case authenticated
        /// No network path at all (`.error` means the server was unreachable).
        case offline
        case error(String)
    }

    #if DEBUG
    /// The `UITEST_FRESH` wipe runs once per launch.
    private static var didResetForUITest = false
    #endif

    /// Serialises `initialize()`, which several views call.
    private var isInitializing = false
    private var wasConnected = false

    /// The device's network path, shared by every consumer.
    let reachability = Reachability()
    private var modelContext: ModelContext?

    init() {
        reachability.onBecameOnline = { [weak self] in
            guard let self else { return }
            Log.app.info("[AppState] 📶 Network came back")
            self.chat?.networkChanged()
            self.updateStatus()
        }
        reachability.onInterfaceChanged = { [weak self] in
            Log.app.info("[AppState] 📶 Network interface changed")
            // A link bound to the old interface can look healthy for minutes:
            // the core drops it and reconnects.
            self?.chat?.networkChanged()
        }
    }

    /// Going to the background: presence says offline (so the push bridge
    /// wakes this device), then the unlock is dropped: the core forgets its
    /// keys, and the authenticated context goes too, so the next foreground
    /// asks for Face ID or the passcode again.
    func enterBackground() async {
        // Nothing is on screen now, so every arrival is announced.
        NotificationService.shared.isForeground = false
        defer { clearCachedKey() }
        guard let chat else { return }
        #if os(iOS)
        // Hold a background assertion until the presence frame is written.
        let task = UIApplication.shared.beginBackgroundTask(withName: "hq.presence")
        await chat.enterBackground()
        if task != .invalid { UIApplication.shared.endBackgroundTask(task) }
        #else
        await chat.enterBackground()
        #endif
    }

    /// Back in front: online again, and the unlock that opens the history.
    func enterForeground() async {
        NotificationService.shared.isForeground = true
        guard let chat else { return }
        await chat.enterForeground()
        await chat.unlock()
    }

    /// Drops the unlock; called on background.
    func clearCachedKey() {
        profileManager?.clearCachedKey()
        chat?.lock()
    }

    /// Loads profiles and, with one active, opens its core and connects.
    /// Re-entrant calls return at once.
    func initialize() async {
        if isInitializing { return }
        isInitializing = true
        defer { isInitializing = false }
        Task { await refreshAnnouncement() }

        let context = modelContext ?? PersistenceController.shared.container.mainContext
        modelContext = context
        if profileManager == nil {
            profileManager = ProfileManager(modelContext: context)
        }
        resetForUITestsIfAsked(context)

        // Reload, in case a profile was just created or switched.
        profileManager?.loadProfiles()
        profileManager?.loadActiveProfile()

        // Demo mode: show the seeded UI without biometrics or a server.
        if PersistenceController.isDemo {
            hasActiveProfile = true
            if chat == nil {
                chat = PersistenceController.demoStore()
                // DEMO_USERNAME=needed opens on the screen that asks for a username.
                usernameNeeded = ProcessInfo.processInfo.environment["DEMO_USERNAME"] == "needed"
            }
            isAuthenticated = true
            // DEMO_HIDE=1 opens in hide mode; DEMO_LINK=down with no link.
            let env = ProcessInfo.processInfo.environment
            hideMode = Deployment.offersHide && env["DEMO_HIDE"] == "1"
            connectionStatus = env["DEMO_LINK"] == "down" ? .disconnected : .authenticated
            return
        }

        guard let profile = profileManager?.currentProfile else {
            hasActiveProfile = false
            return
        }
        hasActiveProfile = true
        usernameNeeded = profile.usernameClaim == .needed
        if chat?.profileID != profile.id {
            usernameRejected = nil
            await closeChat()
            do {
                chat = try open(profile)
            } catch {
                lastError = .unknown("This profile could not be opened: \(error.localizedDescription)")
                return
            }
        }
        await prepare(profile)
    }

    /// The core store for `profile`, wired to this state.
    private func open(_ profile: Profile) throws -> ChatStore {
        // Endpoints shown in the app follow the profile's home server.
        ServerConfig.activeHost = profile.serverHost
        let store = try ChatStore(profile: profile)
        hideMode = TransportMode.hide(for: profile.id, offered: Deployment.offersHide)
        store.onEffect = { [weak self] effect in
            if case .connection = effect { self?.updateStatus() }
            if case let .actionFailed(action, status, _, _) = effect, action == .signIn, status == 426 {
                self?.updateRequired = true
            }
            // The server holds no username for this account: asked for again.
            if case let .actionFailed(_, _, code, _) = effect, code == "USERNAME_REQUIRED" {
                self?.usernameLost()
            }
        }
        store.onLegacyIdentity = { [weak self] in self?.migration = .legacy(.core) }
        store.onIDChanged = { [weak self] id in
            guard let self, let profile = self.profileManager?.currentProfile, profile.clientID != id else { return }
            profile.clientID = id
            Log.noting("saving the profile", in: Log.storage) { try self.modelContext?.save() }
        }
        store.onAccountDeleted = { [weak self] in
            Task { await self?.forgetDeletedAccount() }
        }
        return store
    }

    /// Makes sure the core holds the profile's identity (a new one, unless a
    /// 3.1.1 profile waits for the user to renew it), then connects.
    private func prepare(_ profile: Profile) async {
        guard let chat, let context = modelContext else { return }
        if !ChatStore.hasIdentity(profileID: profile.id) {
            if CoreMigration.isNeeded(for: profile) {
                // Its keys predate HQC v5.1: nothing in it can be used again.
                migration = .legacy(.beforeCore)
                return
            } else {
                connectionStatus = .makingKeys
                do {
                    try await chat.createIdentity()
                    profile.clientID = chat.myID
                    Log.noting("saving the profile", in: Log.storage) { try context.save() }
                } catch {
                    connectionStatus = .disconnected
                    lastError = .keychain("This profile's key could not be created: \(error.localizedDescription)")
                    return
                }
            }
        }
        // A move that died between the import and the purge never runs
        // again, so what it left is deleted here, for every profile.
        CoreMigration.sweepLeftovers(profiles: profileManager?.profiles ?? [profile], context: context)
        connect()
    }

    /// The renew screen's button: a new identity for a profile whose own
    /// predates HQC v5.1. A 3.1.1 profile's data is deleted (its keys and
    /// messages could only be read by those keys); a core profile keeps its
    /// history, read-only. The handle, which the server freed, is claimed
    /// again once signed in.
    func renewIdentity() async {
        guard case let .legacy(kind) = migration, let chat, let context = modelContext,
              let profile = profileManager?.currentProfile else { return }
        migration = .running(kind)
        do {
            switch kind {
            case .beforeCore:
                CoreMigration.purge(profileID: profile.id, context: context)
                profile.publicKeyHex = ""
                try await chat.createIdentity()
            case .core:
                try await chat.rekeyLegacy()
            }
            // The server freed the handle: claimed again once signed in, with
            // the banner offering another if someone took it meanwhile.
            if !profile.username.isEmpty { profile.desiredUsername = profile.username }
            usernameNeeded = profile.usernameClaim == .needed
            profile.clientID = chat.myID
            Log.noting("saving the profile", in: Log.storage) { try context.save() }
            migration = .none
            Log.keys.info("[AppState] ✅ a pre-v5.1 identity was renewed")
        } catch {
            migration = .legacy(kind)
            lastError = .keychain("A new identity could not be made: \(error.localizedDescription)")
            return
        }
        if kind == .beforeCore {
            CoreMigration.sweepLeftovers(profiles: profileManager?.profiles ?? [profile], context: context)
            connect()
        }
    }

    /// Starts the core: it asks for the unlock, signs in and connects.
    private func connect() {
        guard let chat else { return }
        updateStatus()
        chat.start()
        PushManager.shared.requestAndRegister()
        PushManager.shared.setSender { [weak self] token in
            self?.chat?.registerPush(token)
        }
    }

    /// The person's switch between speed and hide: kept with the profile, and
    /// the engine changes link at once. The app never changes it by itself.
    func setHideMode(_ on: Bool) {
        guard Deployment.offersHide, let chat else { return }
        TransportMode.set(on, for: chat.profileID)
        chat.setMode(hide: on)
        hideMode = on
    }

    private func closeChat() async {
        await chat?.stop()
        chat = nil
        hideMode = false
        isAuthenticated = false
        wasConnected = false
        connectionStatus = .disconnected
    }

    /// The core's link state, in the status bar's words.
    private func updateStatus() {
        guard let chat else { return }
        let state = chat.connection
        let previous = connectionStatus
        switch state {
        case .connected:
            connectionStatus = .authenticated
            isAuthenticated = true
            isReconnecting = false
            if !wasConnected { Task { await claimDesiredUsername() } }
            wasConnected = true
        case .authenticating:
            connectionStatus = .connected
        case .connecting:
            connectionStatus = .connecting
            isReconnecting = wasConnected
        case .offline:
            connectionStatus = reachability.isOnline ? (wasConnected ? .connecting : .disconnected) : .offline
            isAuthenticated = false
            isReconnecting = wasConnected && reachability.isOnline
        }
        if previous != connectionStatus {
            Log.app.info("[AppState] link: \(String(describing: self.connectionStatus))")
        }
    }

    /// `UITEST_FRESH=1` (debug builds) starts UI tests from an empty store, once per launch.
    private func resetForUITestsIfAsked(_ context: ModelContext) {
        #if DEBUG
        guard ProcessInfo.processInfo.environment["UITEST_FRESH"] == "1", !Self.didResetForUITest else { return }
        Self.didResetForUITest = true
        _ = DataResetService.resetAllData(modelContext: context, profileManager: profileManager)
        #endif
    }

    /// A retry the user asked for (the status chip, the banner).
    func connectToServer(force: Bool = false) async {
        guard let chat else { return await initialize() }
        if case .legacy = migration { return }
        chat.reconnect()
    }

    /// Back in front: catch up, and reconnect if the link did not survive.
    func reconnectIfNeeded() async {
        await refreshAnnouncement()
        guard hasActiveProfile, let chat else { return }
        chat.start()
    }

    /// Reads the site's announcement feed, at most every five minutes. Any
    /// failure keeps what is shown: the feed is news, never a gate.
    func refreshAnnouncement() async {
        if PersistenceController.isDemo { return }
        if let last = announcementCheckedAt, Date().timeIntervalSince(last) < 300 { return }
        announcementCheckedAt = Date()
        let url = Deployment.siteURL.appendingPathComponent("announcement.json")
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 10)
        request.setValue("application/json", forHTTPHeaderField: "accept")
        guard let (data, response) = try? await URLSession.shared.data(for: request),
              (response as? HTTPURLResponse)?.statusCode == 200 else { return }
        let next = Announcement.parse(data)
        let dismissals = AnnouncementDismissals(defaults: .standard)
        announcement = next.flatMap { dismissals.isDismissed($0.id) ? nil : $0 }
    }

    /// The banner's dismiss: this id stays hidden on this device.
    func dismissAnnouncement() {
        guard let announcement else { return }
        AnnouncementDismissals(defaults: .standard).dismiss(announcement.id)
        self.announcement = nil
    }

    /// Claims the username the profile is waiting for: the one chosen at
    /// profile creation, or the one a profile from before the rule shows. A
    /// name the server will never give leaves the profile needing a username;
    /// any other failure is tried again at the next sign-in.
    func claimDesiredUsername() async {
        guard let profile = profileManager?.currentProfile, let chat,
              case let .pending(desired) = profile.usernameClaim else { return }
        do {
            try await chat.setUsername(desired)
            usernameConfirmed(desired)
        } catch {
            guard UsernameClaim.isRefusal(error) else { return }
            usernameRejected = desired
            profile.desiredUsername = nil
            profile.usernameClaimed = false
            Log.noting("saving the profile", in: Log.storage) { try modelContext?.save() }
            usernameNeeded = true
        }
    }

    /// Claims the user's own pick; throws what the server answered when it
    /// does not give it.
    func chooseUsername(_ name: String) async throws {
        guard let chat else { return }
        try await chat.setUsername(name)
        usernameConfirmed(name)
    }

    /// The server gave the active profile `name`.
    func usernameConfirmed(_ name: String) {
        usernameRejected = nil
        usernameNeeded = false
        guard let profile = profileManager?.currentProfile else { return }
        profile.username = name
        profile.desiredUsername = nil
        profile.usernameClaimed = true
        Log.noting("saving the profile", in: Log.storage) { try modelContext?.save() }
    }

    /// The server holds no username for this account any more.
    private func usernameLost() {
        guard let profile = profileManager?.currentProfile else { return }
        profile.desiredUsername = nil
        profile.usernameClaimed = false
        Log.noting("saving the profile", in: Log.storage) { try modelContext?.save() }
        usernameNeeded = true
    }

    func disconnectSession() async {
        await chat?.stop()
    }

    // MARK: - Account

    /// The server did not confirm the deletion, so the account is still
    /// there and nothing was deleted here either.
    struct AccountStillOnServer: Error {
        let why: AppError
    }

    /// Deletes the active profile's account (App Store Guideline 5.1.1(v)):
    /// asks the server to purge it, then deletes that profile and its keys from
    /// this device and returns to profile selection. Other profiles are kept.
    ///
    /// When the server does not confirm, nothing is deleted and the error
    /// says so: once the keys are gone, the account can be neither deleted
    /// nor opened again. `fromThisDeviceOnly` is the person's choice to erase
    /// the profile here all the same.
    func deleteAccount(fromThisDeviceOnly: Bool = false) async throws {
        let profile = profileManager?.currentProfile
        if !fromThisDeviceOnly {
            guard let chat else { throw AccountStillOnServer(why: .network(.cannotConnectToHost)) }
            do {
                try await chat.deleteAccount()
            } catch {
                Log.app.error("[AppState] the server did not delete the account: \(String(describing: error))")
                throw AccountStillOnServer(why: .from(error))
            }
        }
        await closeChat()
        if let profile { try profileManager?.deleteProfile(profile) }
        profileManager?.loadProfiles()
        hasActiveProfile = false
    }

    /// The server deleted the account (from this device or another): the
    /// core already wiped its store; the profile goes too.
    private func forgetDeletedAccount() async {
        guard let profile = profileManager?.currentProfile else { return }
        await closeChat()
        Log.noting("deleting the profile", in: Log.storage) { try profileManager?.deleteProfile(profile) }
        profileManager?.loadProfiles()
        hasActiveProfile = false
    }
}

import CoreShell
import Foundation
import HQChatCore

/// The active profile's conversations, as the screens read them, and every
/// action they take. One per profile.
///
/// The Rust core (`Engine`) holds the protocol and the data: sign-in, the
/// friend graph, the broker session, the ratchet, the sealed history. Its
/// `CoreShell` carries out what the engine asks for (HTTP, the connection,
/// the timer, the unlock prompt). This class turns the engine's effects into
/// published state on the main actor, and the screens' taps into engine
/// commands. Nothing here touches key material.
@MainActor
final class ChatStore: ObservableObject {
    /// Friends, requests either way, and identities kept read-only.
    @Published private(set) var contacts: [Contact] = []
    /// The link to the broker.
    @Published private(set) var connection: ConnState = .offline
    /// The core holds its keys: history can be read and messages sent.
    @Published private(set) var isUnlocked = false
    /// The user declined the unlock; screens offer to ask again.
    @Published private(set) var unlockDeclined = false
    /// The user said yes but the core could not open its keys.
    @Published private(set) var unlockFailed = false
    /// Messages of the conversations opened so far, oldest first, by peer.
    @Published private(set) var conversations: [String: [ChatMessage]] = [:]
    /// Friends who asked to reset the secure session, waiting for an answer.
    @Published private(set) var resetRequests: Set<String> = []
    /// Friends whose keys for this week are not live on this device's clock:
    /// the clock is likely wrong. Cleared once a message to or from them
    /// gets through.
    @Published private(set) var clockSkew: Set<String> = []
    /// This profile's client id, once known.
    @Published private(set) var myID: String?
    /// The groups this profile is in, and those it left and still keeps.
    @Published private(set) var groups: [GroupChat] = []
    /// Invitations to groups, not answered yet.
    @Published private(set) var groupInvites: [GroupInviteView] = []
    /// Something to tell the admin on a group's screen, by group: the
    /// invitations that did not go when it was made.
    @Published private(set) var groupNotices: [String: String] = [:]
    /// Messages of the groups opened so far, oldest first, by group; a
    /// message's `peer` is whoever wrote it.
    @Published private(set) var groupConversations: [String: [ChatMessage]] = [:]
    /// Decodes, rates and prepares files for this profile's conversations.
    private(set) lazy var mediaService = MediaService(store: self, neverShow: {
        UserDefaults.standard.bool(forKey: MediaService.neverShowKey)
    })
    /// Files being fetched, here, or failed, by message id; none until asked.
    @Published private(set) var media: [String: MediaState] = [:]
    /// How far the upload of an outgoing message's file is, from 0 to 1, by
    /// message id; none once it is through or has failed.
    @Published private(set) var uploading: [String: Double] = [:]

    /// Where a message's file has got to on this device.
    enum MediaState: Equatable {
        case fetching
        /// Here and checked: read it with `mediaContent`.
        case ready
        case failed(MediaFailure)
    }

    let profileID: UUID
    private let engine: Engine?
    private let shell: CoreShell?
    private let http: (any HTTPPerformer)?
    private let baseURL: URL?
    /// Previews for the conversation list, by peer.
    private var lastMessages: [String: ChatMessage] = [:]
    /// The same for groups, by group.
    private var lastGroupMessages: [String: ChatMessage] = [:]
    /// The server's answers to the actions under way, each to whoever asked.
    private let answers = ActionAnswers()
    /// Friends accepted on this device, greeted once their key is pinned.
    private var toGreet: Set<String> = []
    private var username: String?
    /// Requests already announced; nil until the server's first list.
    private var knownInvites: Set<String>?
    /// The same for invitations to groups, by group.
    private var knownGroupInvites: Set<String>?
    /// Demo mode's files, by message id: what the engine would hold.
    private let demoFiles = DemoFiles()

    /// Called when the server deleted the account and the core wiped the profile.
    var onAccountDeleted: (() -> Void)?
    /// Called when the unlock found an identity from before HQC v5.1.
    var onLegacyIdentity: (() -> Void)?
    /// Called when an unlock gave the profile another id: its first unlock
    /// on protocol v3 moves a v2 identity to the id its record names.
    var onIDChanged: ((String) -> Void)?
    /// Called on every effect, after the state is updated (tests, the log).
    var onEffect: ((Effect) -> Void)?

    // MARK: - Opening

    /// The engine for `profile`, its store under Application Support, its
    /// vault on the Secure Enclave, and a shell on the pinned session.
    convenience init(profile: Profile) throws {
        try self.init(profileID: profile.id, username: profile.username,
                      server: Self.serverURL(for: profile),
                      vault: SecureEnclaveVault(profileID: profile.id),
                      hide: TransportMode.hide(for: profile.id, offered: Deployment.offersHide))
    }

    /// The engine for `profileID` on `server`, with `vault`. `connections`
    /// replaces the platform's (the live check maps the stack's hosts).
    init(profileID: UUID, username: String?, server: URL, vault: KeyVault,
         connections: ((URLSession) -> any ConnectionFactory)? = nil, hide: Bool = false) throws {
        self.profileID = profileID
        self.username = username
        let root = try Self.storeDirectory(for: profileID)
        #if os(iOS)
        let device = Device.ios
        #else
        let device = Device.macos
        #endif
        let files = try FileStore(root: root)
        let engine = try Engine(
            config: Config(serverUrl: server.absoluteString, profileId: profileID.uuidString, device: device,
                           hqnPins: Deployment.hqnKeyPins, mediaUrl: Deployment.mediaURL,
                           moderationKey: Deployment.moderationKey.flatMap { key in
                               Data(base64Encoded: key.publicKey).map { ModerationKey(id: key.id, public: $0) }
                           },
                           hide: hide),
            vault: vault,
            store: files
        )
        let session = URLSession(configuration: .ephemeral, delegate: TLSPinningDelegate(), delegateQueue: nil)
        let http = URLSessionHTTP(session: session)
        self.engine = engine
        self.http = http
        self.baseURL = server
        let hooks = Hooks()
        // One reader: what the core did reaches the store in the order it
        // did it, so an action's answer never passes what came before it.
        let effects = Inbox<Effect> { effect in await hooks.effect(effect) }
        shell = CoreShell(
            engine: engine,
            baseURL: server,
            http: http,
            connections: connections?(session) ?? PlatformConnections(webSocketSession: session),
            // Its own session: presigned URLs never meet the API's pinned one.
            // An upload is read from the store's own file.
            media: URLSessionMediaTransfer { files.fileURL(for: $0) },
            // The API's pinned session: hide bodies go to the same host.
            carrier: URLSessionCarrier(session: session),
            // The store unlocks the engine itself, so it knows it is unlocked;
            // the shell has nothing left to do.
            askToUnlock: { reason in
                await hooks.unlock(reason)
                return false
            },
            onEffect: { effect in effects.put(effect) },
            onUploadProgress: { msgId, sent, total in
                Task { @MainActor in hooks.uploaded(msgId, sent, total) }
            }
        )
        hooks.effect = { [weak self] effect in self?.apply(effect) }
        hooks.uploaded = { [weak self] msgId, sent, total in self?.noteUpload(msgId, sent: sent, of: total) }
        hooks.unlock = { [weak self] reason in await self?.unlock(reason: reason) }
        myID = engine.myId()
    }

    /// A store with no engine, filled with sample data: DEBUG demo mode and
    /// previews, so the screens run without a server or an Enclave.
    init(demo contacts: [Contact], conversations: [String: [ChatMessage]], myID: String,
         groups: [GroupChat] = [], groupConversations: [String: [ChatMessage]] = [:],
         groupInvites: [GroupInviteView] = [], groupNotices: [String: String] = [:], locked: Bool = false) {
        profileID = UUID()
        engine = nil
        shell = nil
        http = nil
        baseURL = nil
        self.contacts = contacts
        self.conversations = conversations
        self.groups = groups
        self.groupConversations = groupConversations
        self.groupInvites = groupInvites
        self.groupNotices = groupNotices
        self.myID = myID
        isUnlocked = !locked
        unlockDeclined = locked
        connection = .connected
    }

    /// Where every profile's core data lives; a test points it elsewhere.
    nonisolated(unsafe) static var rootOverride: URL?

    nonisolated static func coreRoot() throws -> URL {
        if let rootOverride { return rootOverride }
        let support = try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask,
                                                  appropriateFor: nil, create: true)
        return support.appendingPathComponent("core", isDirectory: true)
    }

    /// Where a profile's core data lives: one sealed file per item.
    nonisolated static func storeDirectory(for profileID: UUID) throws -> URL {
        try coreRoot().appendingPathComponent(profileID.uuidString, isDirectory: true)
    }

    /// Whether the core already holds this profile's identity.
    nonisolated static func hasIdentity(profileID: UUID) -> Bool {
        guard let root = try? storeDirectory(for: profileID) else { return false }
        return FileManager.default.fileExists(atPath: root.appendingPathComponent("state").path)
    }

    /// Deletes a profile's core data (the profile is being deleted).
    nonisolated static func deleteStore(profileID: UUID) {
        guard let root = try? storeDirectory(for: profileID) else { return }
        try? FileManager.default.removeItem(at: root)
    }

    /// The profile's home server, or the build's.
    static func serverURL(for profile: Profile) -> URL {
        if let host = profile.serverHost, let url = URL(string: "https://\(host)") { return url }
        return ServerConfig.apiBaseURL
    }

    // MARK: - Lifecycle

    /// Makes a new identity (a new profile). Needs no prompt: the state is
    /// sealed to the device key's public half.
    func createIdentity() async throws {
        guard let engine, let shell else { return }
        try await shell.perform { engine, now in try engine.createIdentity(now: now) }
        isUnlocked = true
        myID = engine.myId()
    }

    /// A new identity for a profile whose own predates HQC v5.1 (after the
    /// unlock reported it and the user agreed): the history stays, read-only.
    func rekeyLegacy() async throws {
        guard let engine, let shell else { return }
        try await shell.perform { engine, now in try engine.rekeyLegacy(now: now) }
        isUnlocked = true
        unlockDeclined = false
        myID = engine.myId()
        reloadContacts()
        for peer in conversations.keys { loadConversation(peer) }
        for group in groupConversations.keys { loadGroupConversation(group) }
        reloadGroups()
    }

    /// Starts signing in and connecting; asks for the unlock first if needed.
    func start() {
        guard let shell else { return }
        let network = Self.network()
        Task { await shell.start(network: network) }
    }

    /// The person's switch: the engine closes the link of the mode it leaves
    /// and opens the other's.
    func setMode(hide: Bool) {
        guard let shell else { return }
        Task { await shell.perform { $0.setMode(hide: hide, now: $1) } }
    }

    /// The network path changed: the engine reconnects as it sees fit.
    func networkChanged() {
        guard let shell else { return }
        let network = Self.network()
        Task { await shell.networkChanged(network) }
    }

    /// Restarts the link after an error the user wants to retry.
    func reconnect() {
        guard let shell else { return }
        let network = Self.network()
        Task {
            await shell.stop()
            await shell.start(network: network)
        }
    }

    /// Asks the user, then opens the core's keys. True when unlocked.
    @discardableResult
    func unlock(retry: Bool = false) async -> Bool {
        await unlock(reason: .read, retry: retry)
    }

    @discardableResult
    private func unlock(reason: UnlockReason, retry: Bool = false) async -> Bool {
        guard let engine, let shell else {
            // Demo mode: asking is enough.
            if retry { (isUnlocked, unlockDeclined) = (true, false) }
            return isUnlocked
        }
        if isUnlocked { return true }
        await MessageKeyGate.shared.unlock(reason: Self.prompt(reason), retry: retry || reason != .read)
        guard MessageKeyGate.shared.isUnlocked else {
            unlockDeclined = MessageKeyGate.shared.wasDeclined
            return false
        }
        do {
            try await shell.perform { engine, now in try engine.unlock(now: now) }
            isUnlocked = true
            unlockDeclined = false
            unlockFailed = false
            let previous = myID
            myID = engine.myId()
            if let id = myID, id != previous { onIDChanged?(id) }
            reloadContacts()
            for peer in conversations.keys { loadConversation(peer) }
            for group in groupConversations.keys { loadGroupConversation(group) }
            reloadGroups()
            return true
        } catch CoreError.LegacyIdentity {
            Log.keys.info("[ChatStore] the identity predates HQC v5.1; asking to renew it")
            onLegacyIdentity?()
            return false
        } catch {
            Log.keys.error("[ChatStore] the core could not open its keys: \(String(describing: error))")
            unlockFailed = true
            return false
        }
    }

    /// The keys are locked and the last unlock did not open them: the lists
    /// are empty for that reason, and the screen says so with the way out.
    /// False while an unlock is being asked, so the notice does not flash
    /// under the prompt.
    var isLocked: Bool {
        !isUnlocked && (unlockDeclined || unlockFailed)
    }

    /// Forgets the opened keys (background, profile switch). Frames that
    /// arrive meanwhile wait, sealed, for the next unlock.
    func lock() {
        guard let engine else { return }
        _ = engine.lock()
        isUnlocked = false
        media = [:]
        uploading = [:]
        conversations = conversations.mapValues { _ in [] }
        // The list's previews are message text too.
        lastMessages = [:]
        for i in contacts.indices { contacts[i].lastMessage = nil }
        groupConversations = groupConversations.mapValues { _ in [] }
        lastGroupMessages = [:]
        for i in groups.indices { groups[i].lastMessage = nil }
    }

    /// Going to the background: presence says offline, so the push bridge
    /// wakes this device for what arrives while iOS freezes the link.
    func enterBackground() async {
        guard let shell else { return }
        await shell.perform { engine, now in engine.setPresence(online: false, now: now) }
    }

    /// Back in front: online again, and a tick to catch up on the link.
    func enterForeground() async {
        guard let shell else { return }
        await shell.perform { engine, now in engine.setPresence(online: true, now: now) }
        await shell.perform { engine, now in engine.tick(now: now) }
    }

    /// Closes the link; the engine keeps its state.
    func stop() async {
        await shell?.stop()
    }

    // MARK: - Reads

    /// The conversation with `peer`, as loaded so far.
    func messages(with peer: String) -> [ChatMessage] {
        conversations[peer] ?? []
    }

    /// Runs a read whose failure has nobody to be told: it is logged, and nil
    /// comes back. Locked keys are no failure: the read comes with the unlock.
    private nonisolated static func noting<T>(_ what: String, _ body: () throws -> T) -> T? {
        do {
            return try body()
        } catch CoreError.Locked {
            return nil
        } catch {
            Log.storage.error("[ChatStore] \(what, privacy: .public) failed: \(String(describing: error))")
            return nil
        }
    }

    /// Loads (or reloads) the conversation with `peer` from the core.
    func loadConversation(_ peer: String, limit: UInt32 = 500) {
        guard let engine, !peer.isEmpty else { return }
        guard let page = Self.noting("reading a conversation", { try engine.history(peer: peer, before: nil, limit: limit) }) else {
            if conversations[peer] == nil { conversations[peer] = [] }
            return
        }
        let messages = page.map(ChatMessage.init)
        conversations[peer] = messages
        if let last = messages.last { lastMessages[peer] = last }
    }

    /// The safety number with `peer`, to compare in person.
    func safetyNumber(with peer: String) -> String? {
        engine?.fingerprint(peer: peer)
    }

    /// What an exact-username lookup came back with.
    enum Lookup: Equatable {
        case found(UserListItem)
        /// The server answered: no account has that username.
        case notFound
        /// The server was not reached, or did not answer the question.
        case failed(AppError)
    }

    /// Exact-username lookup → client id; usernames are not browsable.
    func lookup(username: String) async -> Lookup {
        guard let http, let baseURL,
              var components = URLComponents(url: baseURL.appendingPathComponent("users"),
                                             resolvingAgainstBaseURL: false) else {
            return Self.demoLinkIsDown ? .failed(.network(.cannotConnectToHost)) : .notFound
        }
        components.queryItems = [URLQueryItem(name: "username", value: username)]
        guard let url = components.url else { return .notFound }
        let (status, body) = await http.perform(method: .get, url: url, bearer: nil, body: Data())
        return Self.lookupAnswer(status: status, body: body)
    }

    /// Reads the server's answer to a lookup. Only a 404, or a 200 that
    /// names nobody, says there is no such account: anything else is a
    /// failure, and says so.
    nonisolated static func lookupAnswer(status: UInt16, body: Data) -> Lookup {
        struct Answer: Decodable { let username: String; let id: String? }
        struct Refusal: Decodable { let error: String? }
        switch status {
        case 200:
            guard let answer = try? JSONDecoder().decode(Answer.self, from: body) else {
                return .failed(appError(action: .invite, status: 502, code: ""))
            }
            guard let id = answer.id else { return .notFound }
            return .found(UserListItem(username: answer.username, id: id))
        case 404:
            return .notFound
        default:
            let code = (try? JSONDecoder().decode(Refusal.self, from: body))?.error ?? ""
            return .failed(appError(action: .invite, status: status, code: code))
        }
    }

    // MARK: - Actions

    /// Sends `text` to `peer`; the session opens first if needed. The message
    /// is stored before anything leaves, so a failure stays visible.
    func send(_ text: String, to peer: String) async throws {
        guard let shell else { return demoSend(text, to: peer) }
        if !isUnlocked, !(await unlock(retry: true)) {
            throw AppError.keychain("Unlock Frncaa to send messages.")
        }
        do {
            try await shell.perform { engine, now in try engine.sendText(peer: peer, text: text, now: now) }
        } catch {
            throw Self.appError(error)
        }
    }

    // MARK: - Media

    /// Allows or revokes one type of media from a friend. Before, nothing of
    /// theirs is fetched, opened or previewed.
    func setMediaAllowed(_ peer: String, _ kind: MediaKind, _ allowed: Bool) async throws {
        guard let shell else {
            if let i = contacts.firstIndex(where: { $0.peerID == peer }) {
                if allowed { contacts[i].mediaAllowed.insert(kind) } else { contacts[i].mediaAllowed.remove(kind) }
            }
            return
        }
        do {
            try await shell.perform { engine, now in
                try engine.setMediaAllowed(peer: peer, kind: kind, allowed: allowed, now: now)
            }
        } catch {
            throw Self.appError(error)
        }
        reloadContacts()
    }

    /// The shell's word on an upload: the bytes that have left, and of how many.
    private func noteUpload(_ msgID: String, sent: Int64, of total: Int64) {
        // Only for an upload under way: a late word must not bring the bar back.
        guard total > 0, uploading[msgID] != nil else { return }
        uploading[msgID] = min(max(Double(sent) / Double(total), 0), 1)
    }

    /// Fetches a message's file; `media[msgID]` follows it.
    func fetchMedia(_ peer: String, _ msgID: String) async throws {
        guard let shell else {
            if demoFiles[msgID] != nil { media[msgID] = .ready }
            return
        }
        if !isUnlocked, !(await unlock(reason: .read)) {
            throw AppError.keychain("Unlock Frncaa to open files.")
        }
        media[msgID] = .fetching
        do {
            try await shell.perform { engine, _ in try engine.fetchMedia(peer: peer, msgId: msgID) }
        } catch {
            media[msgID] = nil
            throw Self.appError(error)
        }
    }

    /// Sends a prepared file (re-encoded, with its blurred preview).
    func sendFile(_ file: OutgoingFile, to peer: String) async throws {
        defer { Self.discard(file) }
        guard let shell else { return demoSendFile(file, to: peer) }
        if !isUnlocked, !(await unlock(retry: true)) {
            throw AppError.keychain("Unlock Frncaa to send files.")
        }
        do {
            try await shell.perform { engine, now in try engine.sendFile(peer: peer, file: file, now: now) }
        } catch {
            throw Self.appError(error)
        }
    }

    /// A file that is here, checked: the content the sender sent, still to be
    /// decoded in the sandbox. Nil while locked or not here.
    nonisolated func mediaContent(_ peer: String, _ msgID: String) -> Data? {
        guard let engine else { return demoFiles[msgID] }
        return Self.noting("reading a file") { try engine.mediaContent(peer: peer, msgId: msgID) }
    }

    /// The same, wherever the message was written: a conversation or a group.
    nonisolated func mediaContent(_ m: ChatMessage) -> Data? {
        guard let group = m.group else { return mediaContent(m.peer, m.id) }
        guard let engine else { return demoFiles[m.id] }
        return Self.noting("reading a file") { try engine.groupMediaContent(group: group, msgId: m.id) }
    }

    /// Re-sends a failed message under its id.
    func retry(_ message: ChatMessage) {
        guard let shell else { return }
        Task { await shell.perform { engine, now in engine.retry(msgId: message.id, now: now) } }
    }

    /// Sends a friend request to a username.
    func invite(_ username: String) async throws {
        try await perform(.invite) { engine, _ in engine.invite(username: username) }
    }

    /// Accepts a request; the new friend is greeted once their key is pinned.
    func accept(_ contact: Contact) async throws {
        toGreet.insert(contact.peerID)
        try await perform(.accept) { engine, _ in engine.accept(peer: contact.peerID) }
    }

    /// Withdraws a request sent, or declines one received.
    func cancel(_ contact: Contact) async throws {
        let peer = contact.isPending ? contact.username : contact.peerID
        try await perform(.cancel) { engine, _ in engine.cancel(peer: peer) }
    }

    /// Ends a friendship, or forgets a vanished identity (which has no
    /// friendship left on the server).
    func remove(_ contact: Contact) async throws {
        if contact.isVanished {
            guard let shell else { return }
            do {
                try await shell.perform { engine, _ in try engine.forget(peer: contact.peerID) }
            } catch {
                throw Self.appError(error)
            }
            forgetConversation(contact.peerID)
            return
        }
        try await perform(.remove) { engine, _ in engine.remove(peer: contact.peerID) }
        forgetConversation(contact.peerID)
    }

    /// Blocks a friend: the conversation stays, read-only.
    func block(_ contact: Contact) async throws {
        try await perform(.block) { engine, _ in engine.block(peer: contact.peerID) }
    }

    /// Lifts a block; the two invite each other again to start over.
    func unblock(_ contact: Contact) async throws {
        try await perform(.unblock) { engine, _ in engine.unblock(peer: contact.peerID) }
    }

    /// Files a report (App Store Guideline 1.2), then blocks if asked.
    /// `group` names the group a reported member wrote in; they need not be
    /// a friend.
    func report(_ contact: Contact, category: String, note: String?, messageID: String?,
                block: Bool, group: String? = nil) async throws {
        let input = ReportInput(peer: contact.peerID, reason: category,
                                msgId: messageID, note: note, block: block, group: group)
        let ask = try await perform(.report) { engine, _ in engine.report(report: input) }
        if block, shell != nil {
            // The block follows the report under the report's number; its
            // answer refreshes the list.
            try await answer(.block, ask: ask)
        }
    }

    /// Claims a username.
    func setUsername(_ name: String) async throws {
        try await perform(.setUsername) { engine, _ in engine.setUsername(username: name) }
        username = name
    }

    /// Deletes the account on the server; the core then wipes the profile.
    func deleteAccount() async throws {
        try await perform(.deleteAccount) { engine, _ in engine.deleteAccount() }
    }

    /// Registers this device's APNs token ("platform:hex").
    func registerPush(_ token: String) {
        guard let shell else { return }
        let hex = token.split(separator: ":", maxSplits: 1).last.map(String.init) ?? token
        #if DEBUG
        let sandbox = true
        #else
        let sandbox = false
        #endif
        Task { await shell.perform { engine, _ in engine.registerPush(token: .apns(token: hex, sandbox: sandbox)) } }
    }

    /// The conversation with `peer` was seen.
    func markRead(_ peer: String) {
        guard let shell, isUnlocked, !peer.isEmpty,
              contacts.contains(where: { $0.peerID == peer && $0.unread > 0 }) else { return }
        Task { try? await shell.perform { engine, _ in try engine.markRead(peer: peer) } }
    }

    /// Records whether the safety number with `peer` was compared.
    func setVerified(_ peer: String, _ verified: Bool) async throws {
        guard let shell else { return }
        do {
            try await shell.perform { engine, _ in try engine.setVerified(peer: peer, verified: verified) }
        } catch {
            throw Self.appError(error)
        }
    }

    /// Steps the ratchet with `peer` on the next message.
    func rotateKeys(_ peer: String) async throws {
        guard let shell else { return }
        if !isUnlocked, !(await unlock(retry: true)) { throw Self.locked }
        do {
            try await shell.perform { engine, _ in try engine.rotateKeys(peer: peer) }
        } catch {
            throw Self.appError(error)
        }
    }

    /// Starts the secure session with `peer` again, for a conversation that
    /// stopped delivering. `peer` is asked to accept; if they asked first,
    /// this accepts theirs.
    func resetSession(_ peer: String) async throws {
        guard let shell else { return }
        if !isUnlocked, !(await unlock(retry: true)) { throw Self.locked }
        do {
            try await shell.perform { engine, now in try engine.resetSession(peer: peer, now: now) }
            resetRequests.remove(peer)
        } catch {
            throw Self.appError(error)
        }
    }

    /// Accepts the reset `peer` asked for.
    func acceptReset(_ peer: String) async throws {
        guard let shell else { return }
        if !isUnlocked, !(await unlock(retry: true)) { throw Self.locked }
        do {
            try await shell.perform { engine, now in try engine.acceptReset(peer: peer, now: now) }
        } catch {
            throw Self.appError(error)
        }
        // Only once it is accepted: a refusal leaves the question on the screen.
        resetRequests.remove(peer)
    }

    /// Declines the reset `peer` asked for; the session stands.
    func declineReset(_ peer: String) async throws {
        guard let shell else { return }
        resetRequests.remove(peer)
        do {
            try await shell.perform { engine, _ in try engine.declineReset(peer: peer) }
        } catch {
            throw Self.appError(error)
        }
    }

    // MARK: - Groups

    /// A group's conversation, as loaded so far.
    func groupMessages(_ group: String) -> [ChatMessage] {
        groupConversations[group] ?? []
    }

    /// Loads (or reloads) a group's conversation; it follows new messages
    /// from then on.
    func loadGroupConversation(_ group: String, limit: UInt32 = 500) {
        guard let engine, !group.isEmpty else { return }
        guard let page = Self.noting("reading a group", { try engine.groupHistory(group: group, before: nil, limit: limit) }) else {
            if groupConversations[group] == nil { groupConversations[group] = [] }
            return
        }
        let messages = page.map(ChatMessage.init)
        groupConversations[group] = messages
        if let last = messages.last { lastGroupMessages[group] = last }
    }

    /// Sends `text` to every member of `group`: one message, sealed once per
    /// member. Stored before anything leaves, so a failure stays visible.
    func sendToGroup(_ text: String, group: String) async throws {
        guard let shell else { return demoSendToGroup(text, nil, group) }
        if !isUnlocked, !(await unlock(retry: true)) {
            throw AppError.keychain("Unlock Frncaa to send messages.")
        }
        do {
            try await shell.perform { engine, now in try engine.sendGroupText(group: group, text: text, now: now) }
        } catch {
            throw Self.appError(error)
        }
    }

    /// Sends a prepared file to a group: one upload, its pointer to each member.
    func sendFile(_ file: OutgoingFile, toGroup group: String) async throws {
        defer { Self.discard(file) }
        guard let shell else { return demoSendToGroup("", file, group) }
        if !isUnlocked, !(await unlock(retry: true)) {
            throw AppError.keychain("Unlock Frncaa to send files.")
        }
        do {
            try await shell.perform { engine, now in try engine.sendGroupFile(group: group, file: file, now: now) }
        } catch {
            throw Self.appError(error)
        }
    }

    /// Fetches the file of a message written in a group; `media[msgID]` follows it.
    func fetchGroupMedia(_ group: String, _ msgID: String) async throws {
        guard let shell else {
            if demoFiles[msgID] != nil { media[msgID] = .ready }
            return
        }
        if !isUnlocked, !(await unlock(reason: .read)) {
            throw AppError.keychain("Unlock Frncaa to open files.")
        }
        media[msgID] = .fetching
        do {
            try await shell.perform { engine, _ in try engine.fetchGroupMedia(group: group, msgId: msgID) }
        } catch {
            media[msgID] = nil
            throw Self.appError(error)
        }
    }

    /// Makes a group this user is the admin of and invites `peers`, friends
    /// of theirs, to it. Returns the group's id.
    @discardableResult
    func createGroup(_ name: String, inviting peers: [String] = []) async throws -> String {
        guard shell != nil else { throw AppError.validation("Groups can't be made in the demo.") }
        let before = Set(groups.map(\.id))
        try await perform(.groupCreate, refusable: { engine, _ in try engine.createGroup(name: name) })
        reloadGroups()
        guard let id = groups.map(\.id).first(where: { !before.contains($0) }) else {
            throw AppError.unknown("The group was not made. Try again.")
        }
        // The group exists from here on: an invitation that does not go is
        // said on the group, and the group is returned all the same, so
        // nobody makes it a second time.
        var refused: [AppError] = []
        for peer in peers {
            do { try await inviteToGroup(id, peer: peer) } catch { refused.append(Self.appError(error)) }
        }
        reloadGroups()
        if let first = refused.first {
            groupNotices[id] = GroupWords.notInvited(refused.count, of: peers.count, why: first.userMessage)
        }
        return id
    }

    /// The admin read what was said on `group`'s screen.
    func dismissGroupNotice(_ group: String) {
        groupNotices[group] = nil
    }

    /// Renames a group (its admin only); the members learn the name sealed.
    func renameGroup(_ group: String, to name: String) async throws {
        guard let shell else { return }
        try await asAdmin(of: group) {
            do {
                try await shell.perform { engine, now in try engine.renameGroup(group: group, name: name, now: now) }
            } catch {
                throw Self.appError(error)
            }
        }
    }

    /// Invites a friend to a group (its admin only). They join once they accept.
    func inviteToGroup(_ group: String, peer: String) async throws {
        try await asAdmin(of: group) { try await self.sendGroupInvite(group, peer: peer) }
    }

    private func sendGroupInvite(_ group: String, peer: String) async throws {
        do {
            try await perform(.groupInvite, refusable: { engine, _ in try engine.inviteToGroup(group: group, peer: peer) })
        } catch let AppError.server(code, _) where code == "STALE_VERSION" {
            // The server orders a group's changes, and the one before this
            // (another invitation, a moment ago) had not come back yet. Once more.
            try? await Task.sleep(nanoseconds: 700_000_000)
            try await perform(.groupInvite, refusable: { engine, _ in try engine.inviteToGroup(group: group, peer: peer) })
        }
    }

    /// Withdraws an invitation to a group.
    func cancelGroupInvite(_ group: String, peer: String) async throws {
        try await asAdmin(of: group) {
            try await self.perform(.groupCancel, refusable: { engine, _ in try engine.cancelGroupInvite(group: group, peer: peer) })
        }
    }

    /// Joins a group this user was invited to.
    func acceptGroup(_ group: String) async throws {
        try await perform(.groupAccept, refusable: { engine, _ in try engine.acceptGroup(group: group) })
    }

    /// Declines an invitation to a group.
    func declineGroup(_ group: String) async throws {
        try await perform(.groupDecline, refusable: { engine, _ in try engine.declineGroup(group: group) })
    }

    /// Removes a member (the admin only): nothing written from then on reaches them.
    func removeFromGroup(_ group: String, member: String) async throws {
        try await asAdmin(of: group) {
            try await self.perform(.groupRemove, refusable: { engine, _ in try engine.removeFromGroup(group: group, member: member) })
        }
    }

    /// Hands the group to another member; this user stays a member.
    func handOverGroup(_ group: String, to member: String) async throws {
        try await asAdmin(of: group) {
            try await self.perform(.groupHandOver, refusable: { engine, _ in try engine.handOverGroup(group: group, to: member) })
        }
    }

    /// Runs an admin's action. The core refuses one from anyone else before
    /// the server is asked, without words a person reads: when it does and
    /// this user is not the admin, the refusal is said in the server's
    /// words, so both read the same.
    private func asAdmin(of group: String, _ action: () async throws -> Void) async throws {
        do {
            try await action()
        } catch AppError.validation {
            guard let g = groups.first(where: { $0.id == group }), !g.iAmAdmin else { throw AppError.validation(Self.groupRefused) }
            throw Self.appError(action: .groupRemove, status: 403, code: "NOT_ADMIN")
        }
    }

    private nonisolated static let groupRefused = "That can't be done in this group any more."

    /// Leaves a group. What this device holds of it stays, read-only.
    func leaveGroup(_ group: String) async throws {
        try await perform(.groupLeave, refusable: { engine, now in try engine.leaveGroup(group: group, now: now) })
    }

    /// Deletes what this device keeps of a group the user is out of.
    func forgetGroup(_ group: String) async throws {
        guard let shell else { return }
        do {
            try await shell.perform { engine, _ in try engine.forgetGroup(group: group) }
        } catch {
            throw Self.appError(error)
        }
        groupConversations[group] = nil
        lastGroupMessages[group] = nil
        reloadGroups()
    }

    /// The group's conversation was seen.
    func markGroupRead(_ group: String) {
        guard let shell, isUnlocked, !group.isEmpty,
              groups.contains(where: { $0.id == group && $0.unread > 0 }) else { return }
        Task { try? await shell.perform { engine, _ in try engine.markGroupRead(group: group) } }
    }

    /// Blocks or unblocks a member who is not a friend: nothing they write
    /// reaches this user, in any group.
    func setBlocked(_ member: GroupMemberView, _ blocked: Bool) async throws {
        let peer = member.id
        if blocked {
            try await perform(.block) { engine, _ in engine.block(peer: peer) }
        } else {
            try await perform(.unblock) { engine, _ in engine.unblock(peer: peer) }
        }
    }

    /// Re-reads friends and invites now (a resume re-syncs the directory).
    func refresh() {
        start()
    }

    // MARK: - Effects

    private func apply(_ effect: Effect) {
        switch effect {
        case let .messageAdded(message):
            let m = ChatMessage(message)
            // A group's message belongs to the group, never to the friend who wrote it.
            if let group = m.group {
                groupMessageAdded(group, m)
                break
            }
            if conversations[m.peer] != nil {
                conversations[m.peer, default: []].removeAll { $0.id == m.id }
                conversations[m.peer, default: []].append(m)
            }
            lastMessages[m.peer] = m
            if !m.isOutgoing || m.deliveryStatus.gotThrough { clockSkew.remove(m.peer) }
            reloadContacts()
        case let .messageStatus(msgId, status):
            let next = ChatMessage.DeliveryStatus(status)
            // Sent, or failed: the upload is over either way.
            if next != .sending { uploading[msgId] = nil }
            for (peer, list) in conversations {
                if let i = list.firstIndex(where: { $0.id == msgId }) {
                    conversations[peer]?[i].deliveryStatus = next
                    if next.gotThrough { clockSkew.remove(peer) }
                }
            }
            for (peer, m) in lastMessages where m.id == msgId {
                lastMessages[peer]?.deliveryStatus = next
                if next.gotThrough { clockSkew.remove(peer) }
            }
            updateGroupMessage(msgId) { $0.deliveryStatus = next }
        case let .clockSkew(peer):
            clockSkew.insert(peer)
        case .friendsChanged:
            reloadContacts()
            greetNewFriends()
            // A member's name, and whether they are a friend, come from the friends.
            if !groups.isEmpty { reloadGroups() }
        case .invitesChanged:
            reloadContacts()
            if knownInvites == nil {
                knownInvites = Set(contacts.filter { $0.inviteStatus == .inviteReceived }.map(\.peerID))
            }
        case let .presenceChanged(peer, online):
            if let i = contacts.firstIndex(where: { $0.peerID == peer }) {
                contacts[i].isOnline = online
            }
        case let .resetRequested(peer):
            resetRequests.insert(peer)
            // The held init carries a message: bring them to the conversation.
            let name = contacts.first { $0.peerID == peer }?.username ?? String(peer.prefix(8))
            NotificationService.shared.notifyMessage(from: name)
        case let .connection(state):
            connection = state
            // Signed in and synced: from here on a new request is announced.
            if state == .connected, knownInvites == nil {
                knownInvites = Set(contacts.filter { $0.inviteStatus == .inviteReceived }.map(\.peerID))
            }
            if state == .connected, knownGroupInvites == nil {
                knownGroupInvites = Set(groupInvites.map(\.group))
            }

        case let .notify(peer):
            // No peer: a first contact that arrived while locked, whose sender
            // is not proven yet, so the notification names no one.
            guard let peer else {
                NotificationService.shared.notifyFirstContact()
                break
            }
            let name = contacts.first { $0.peerID == peer }?.username ?? String(peer.prefix(8))
            NotificationService.shared.notifyMessage(from: name)
        case .actionDone, .actionFailed:
            answers.take(effect)
        case .actionStarted:
            // Read by whoever ran the command, from what the command returned.
            break
        case .accountDeleted:
            onAccountDeleted?()
        case let .dropped(reason):
            ProtocolLog.record(.dropped(stage: "core", peerID: nil, reason: reason))
        case let .storageFailed(reason):
            Log.storage.error("[ChatStore] \(reason)")
        case .tierChanged, .http, .carry, .`open`, .write, .close, .timer, .needUnlock:
            break
        case let .upload(_, _, _, _, msgId):
            // A message's file starts its way up; a file that is no
            // message's shows nowhere.
            if let msgId { uploading[msgId] = 0 }
        case .download:
            break
        case let .mediaReady(_, msgId, _):
            media[msgId] = .ready
        case let .mediaFailed(_, msgId, reason, _):
            media[msgId] = .failed(reason)
        case .groupsChanged:
            reloadGroups()
        case .groupInvitesChanged:
            reloadGroupInvites()
        case let .messageReceipts(msgId, delivered, recipients):
            updateGroupMessage(msgId) {
                $0.delivered = Int(delivered)
                $0.recipients = Int(recipients)
            }
        case let .notifyGroup(group):
            // The group's name; never who wrote, nor what.
            NotificationService.shared.notifyGroupMessage(in: GroupWords.title(groups.first { $0.id == group }?.name))
        }
        onEffect?(effect)
    }

    /// Rebuilds the contact list from the core.
    private func reloadContacts() {
        guard let engine else { return }
        let friends = engine.friends().map { f -> Contact in
            if lastMessages[f.id] == nil, isUnlocked,
               let last = Self.noting("reading a conversation", { try engine.history(peer: f.id, before: nil, limit: 1) })?.first {
                lastMessages[f.id] = ChatMessage(last)
            }
            return Contact(f, lastMessage: lastMessages[f.id])
        }
        let known = Set(friends.map(\.peerID))
        let received = engine.invites().map(Contact.init).filter { !known.contains($0.peerID) }
        let sent = engine.sentInvites().map(Contact.init)
        // A request that arrives while the app runs is announced; the ones
        // already there at launch are not.
        if let known = knownInvites {
            for c in received where !known.contains(c.peerID) {
                NotificationService.shared.notifyInvite(from: c.username)
            }
            knownInvites = Set(received.map(\.peerID))
        }
        contacts = friends + received + sent
        publishCounts()
    }

    /// The tab badges and the app icon: unread in conversations and groups,
    /// and every question waiting for an answer.
    private func publishCounts() {
        let unread = contacts.reduce(0) { $0 + ($1.inviteStatus == .accepted ? $1.unread : 0) }
            + groups.reduce(0) { $0 + $1.unread }
        let asked = contacts.filter { $0.inviteStatus == .inviteReceived }.count + groupInvites.count
        NotificationService.shared.setCounts(unreadMessages: unread, pendingInvites: asked)
    }

    // MARK: - Group state

    /// Rebuilds the groups from the core.
    private func reloadGroups() {
        guard let engine else { return }
        groups = engine.groups().map { g in
            if lastGroupMessages[g.id] == nil, isUnlocked,
               let last = Self.noting("reading a group", { try engine.groupHistory(group: g.id, before: nil, limit: 1) })?.last {
                lastGroupMessages[g.id] = ChatMessage(last)
            }
            return GroupChat(g, lastMessage: lastGroupMessages[g.id])
        }
        publishCounts()
    }

    private func reloadGroupInvites() {
        guard let engine else { return }
        let invites = engine.groupInvites()
        // One that arrives while the app runs is announced; those already
        // there at launch are not.
        if let known = knownGroupInvites {
            for i in invites where !known.contains(i.group) {
                NotificationService.shared.notifyGroupInvite(from: i.fromUsername ?? String(i.from.prefix(8)))
            }
            knownGroupInvites = Set(invites.map(\.group))
        }
        groupInvites = invites
        publishCounts()
    }

    private func groupMessageAdded(_ group: String, _ m: ChatMessage) {
        if groupConversations[group] != nil {
            // Seen again (the same id): shown once, where it was.
            if let i = groupConversations[group]?.firstIndex(where: { $0.id == m.id }) {
                groupConversations[group]?[i] = m
            } else {
                groupConversations[group]?.append(m)
            }
        }
        if let before = lastGroupMessages[group], before.id != m.id, before.timestamp > m.timestamp {
            // An older one that arrived late does not become the preview.
        } else {
            lastGroupMessages[group] = m
        }
        reloadGroups()
    }

    /// Changes one message of a group wherever it is shown: its conversation,
    /// its group's preview.
    private func updateGroupMessage(_ msgID: String, _ change: (inout ChatMessage) -> Void) {
        for (group, list) in groupConversations {
            if let i = list.firstIndex(where: { $0.id == msgID }) {
                change(&groupConversations[group]![i])
            }
        }
        for (group, m) in lastGroupMessages where m.id == msgID {
            change(&lastGroupMessages[group]!)
        }
        for i in groups.indices where groups[i].lastMessage?.id == msgID {
            groups[i].lastMessage = lastGroupMessages[groups[i].id]
        }
    }

    /// Says hello, once, to a friend accepted on this device, so the
    /// conversation does not start empty and inert: the first message carries
    /// the handshake, which opens the session both ways. Not a tamper check.
    private func greetNewFriends() {
        for peer in toGreet {
            guard let c = contacts.first(where: { $0.peerID == peer && $0.inviteStatus == .accepted }),
                  c.hasPinnedKey, !c.isReadOnly else { continue }
            toGreet.remove(peer)
            guard c.lastMessage == nil, isUnlocked else { continue }
            let me = username ?? "someone"
            Task {
                do { try await send("hello @\(c.username), i'm @\(me).", to: peer) } catch {
                    Log.app.error("[ChatStore] the greeting was not sent: \(String(describing: error))")
                }
            }
        }
    }

    private func forgetConversation(_ peer: String) {
        conversations[peer] = nil
        lastMessages[peer] = nil
    }

    // MARK: - Waiting for the server

    /// Runs `command` and waits for the server's answer to `action`.
    /// Returns the number the core gave the command: what the command leads
    /// to (a report that also blocks) is answered under the same number.
    @discardableResult
    private func perform(_ action: Action, _ command: @escaping (Engine, Int64) -> [Effect]) async throws -> UInt64 {
        guard let shell else { return try await demoAnswer() }
        return try await answer(action, in: await shell.perform(command))
    }

    /// Runs a command the core itself may refuse (locked, not this user's
    /// group) and waits for the server's answer to `action`.
    @discardableResult
    private func perform(_ action: Action,
                         refusable command: @escaping (Engine, Int64) throws -> [Effect]) async throws -> UInt64 {
        guard let shell else { return try await demoAnswer() }
        if !isUnlocked, !(await unlock(retry: true)) { throw Self.locked }
        let effects: [Effect]
        do {
            effects = try await shell.perform(command)
        } catch {
            // Nothing went to the server, so no answer will come.
            throw Self.appError(error)
        }
        return try await answer(action, in: effects)
    }

    /// Waits for the answer to the command whose effects these are.
    private func answer(_ action: Action, in effects: [Effect]) async throws -> UInt64 {
        // A command that took nothing up has no answer to wait for.
        guard let ask = ActionAnswers.ask(of: action, in: effects) else { throw AppError.network(.timedOut) }
        try await answer(action, ask: ask)
        return ask
    }

    /// Waits for the answer to `action` under the number `ask`. An answer
    /// that never comes (the link is down and stays down) fails after 30 s
    /// rather than leaving a screen waiting.
    private func answer(_ action: Action, ask: UInt64) async throws {
        do {
            try await answers.answer(to: action, ask: ask)
        } catch let refusal as ActionAnswers.Refusal {
            throw Self.appError(action: refusal.action, status: refusal.status, code: refusal.code)
        } catch is ActionAnswers.NoAnswer {
            throw AppError.network(.timedOut)
        }
    }

    // MARK: - Platform

    private static func network() -> NetworkInfo {
        NetworkInfo(key: Reachability.currentNetworkKey, expensive: false)
    }

    /// What the prompt says the unlock is for.
    private static func prompt(_ reason: UnlockReason) -> String {
        switch reason {
        case .signIn: return "Sign in to Frncaa"
        case .send: return "Send your message"
        case .read: return "Read your messages"
        }
    }

    // MARK: - Errors

    /// A server refusal or an unreachable server. The words are the core's
    /// (`failureWords`), the same on every app: never a code, never a status.
    nonisolated static func appError(action: Action, status: UInt16, code: String) -> AppError {
        if status == 0 && code.isEmpty { return .network(.cannotConnectToHost) }
        return .server(code: code.isEmpty ? nil : code,
                       message: failureWords(action: action, status: status, code: code))
    }

    /// What a group says when it has no room left.
    nonisolated static var groupFull: String {
        failureWords(action: .groupInvite, status: 409, code: "GROUP_FULL")
    }

    /// What an action says when the keys are locked and the unlock was refused.
    nonisolated static var locked: AppError {
        .keychain(failureWords(action: .invite, status: 0, code: "LOCKED"))
    }

    /// The core's own refusals. Its reason is for the log, not for the person.
    nonisolated static func appError(_ error: Error) -> AppError {
        switch error {
        case CoreError.State: return .validation(groupRefused)
        case CoreError.NotAFriend: return .validation("Nothing can be sent to this contact.")
        case CoreError.NoPrekeys: return .crypto("They haven't finished setting up yet. Try again in a moment.")
        case CoreError.Locked: return locked
        case CoreError.Vault:
            Log.keys.error("[ChatStore] \(String(describing: error))")
            return .keychain("The device key couldn't be used.")
        case CoreError.Store:
            Log.storage.error("[ChatStore] \(String(describing: error))")
            return .unknown("Your messages couldn't be saved.")
        default:
            if !(error is AppError), !(error is URLError) {
                Log.app.error("[ChatStore] \(String(describing: error))")
            }
            return .from(error)
        }
    }

    /// A video comes as its export on the disk, which the core reads a
    /// piece at a time: the export goes once the core has had it, sent or not.
    private static func discard(_ file: OutgoingFile) {
        if let path = file.path { try? FileManager.default.removeItem(atPath: path) }
    }

    // MARK: - Demo

    /// Demo mode with no link (`DEMO_LINK=down`): the server is not reached.
    private static var demoLinkIsDown: Bool {
        ProcessInfo.processInfo.environment["DEMO_LINK"] == "down"
    }

    /// What demo mode answers an action with: done at once, or, with no
    /// link, a failure after the wait a person would see.
    private func demoAnswer() async throws -> UInt64 {
        guard Self.demoLinkIsDown else { return 0 }
        try? await Task.sleep(nanoseconds: 3_000_000_000)
        throw AppError.network(.cannotConnectToHost)
    }

    /// What a prepared file holds, wherever it is kept: demo mode has no
    /// core to read an export from the disk.
    private static func content(of file: OutgoingFile) -> Data {
        file.path.flatMap { FileManager.default.contents(atPath: $0) } ?? file.content
    }

    /// A file in demo mode, as if a friend had sent it and it had arrived.
    func demoReceive(_ file: OutgoingFile, from peer: String, at date: Date) {
        let id = UUID().uuidString
        demoFiles[id] = Self.content(of: file)
        let m = ChatMessage(id: id, peer: peer, isOutgoing: false, content: "", timestamp: date,
                            deliveryStatus: .sent, attachment: Self.summary(file))
        conversations[peer, default: []].append(m)
        if let i = contacts.firstIndex(where: { $0.peerID == peer }) { contacts[i].lastMessage = m }
    }

    private func demoSendFile(_ file: OutgoingFile, to peer: String) {
        let id = UUID().uuidString
        demoFiles[id] = Self.content(of: file)
        let m = ChatMessage(id: id, peer: peer, isOutgoing: true, content: "", timestamp: Date(),
                            deliveryStatus: .sent, attachment: Self.summary(file))
        conversations[peer, default: []].append(m)
        media[id] = .ready
        if let i = contacts.firstIndex(where: { $0.peerID == peer }) { contacts[i].lastMessage = m }
    }

    private static func summary(_ f: OutgoingFile) -> MediaSummary {
        MediaSummary(kind: f.kind, width: f.width, height: f.height, durationMs: f.durationMs,
                     blobLen: UInt64(content(of: f).count), preview: f.preview, name: f.name)
    }

    private func demoSendToGroup(_ text: String, _ file: OutgoingFile?, _ group: String) {
        let id = UUID().uuidString
        if let file {
            demoFiles[id] = Self.content(of: file)
            media[id] = .ready
        }
        let others = max((groups.first { $0.id == group }?.members.count ?? 1) - 1, 0)
        let m = ChatMessage(id: id, peer: myID ?? "", isOutgoing: true, content: text, timestamp: Date(),
                            deliveryStatus: .sent, attachment: file.map(Self.summary),
                            group: group, delivered: others, recipients: others)
        groupConversations[group, default: []].append(m)
        if let i = groups.firstIndex(where: { $0.id == group }) { groups[i].lastMessage = m }
    }

    private func demoSend(_ text: String, to peer: String) {
        let m = ChatMessage(id: UUID().uuidString, peer: peer, isOutgoing: true, content: text,
                            timestamp: Date(), deliveryStatus: .sent)
        conversations[peer, default: []].append(m)
        if let i = contacts.firstIndex(where: { $0.peerID == peer }) { contacts[i].lastMessage = m }
    }
}

/// Demo mode's files, readable off the main actor as the engine's are.
private final class DemoFiles: @unchecked Sendable {
    private let lock = NSLock()
    private var files: [String: Data] = [:]

    subscript(id: String) -> Data? {
        get { lock.withLock { files[id] } }
        set { lock.withLock { files[id] = newValue } }
    }
}

/// The shell's callbacks, filled in once the store exists.
private final class Hooks: @unchecked Sendable {
    var effect: @MainActor (Effect) -> Void = { _ in }
    var uploaded: @MainActor (String, Int64, Int64) -> Void = { _, _, _ in }
    var unlock: @MainActor (UnlockReason) async -> Void = { _ in }
}

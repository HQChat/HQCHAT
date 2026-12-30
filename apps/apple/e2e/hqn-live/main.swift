import CoreShell
import CryptoKit
import Foundation
import HQChatCore

// The app's own ChatStore (the core, its shell, the store the screens read),
// live against the local e2e stack: two users sign up, connect over hqn/1
// through noise-gw, befriend each other, exchange messages and read them;
// a third, whose raw TCP is refused, falls back to WSS and messages them; the
// three then share a group. Then the shell alone, with an engine in hide
// mode: it speaks through request bodies only, then chooses speed (the store
// has no mode of its own). Only the vault is a software one: the Secure
// Enclave needs a signed device build.
//
// Driven by run.sh, which is driven by services/server/test/scenarios/run-local.sh.
// Environment: TEST_BASE_URL, TEST_MQTT_URL, TEST_HQN_HOST (optional),
// TEST_HQN_WS_URL (the gateway's WebSocket, where no web server fronts it),
// TEST_HIDE_URL (the gateway's hide listener, likewise).

var failures = 0
func check(_ ok: Bool, _ label: String) {
    print(ok ? "  ✓ \(label)" : "  ✗ \(label)")
    if !ok { failures += 1 }
}

let env = ProcessInfo.processInfo.environment
let base = URL(string: env["TEST_BASE_URL"] ?? "http://127.0.0.1:8090")!
let mqtt = env["TEST_MQTT_URL"] ?? "ws://127.0.0.1:8083/mqtt"
let hqnHost = env["TEST_HQN_HOST"]
let hqnWs = env["TEST_HQN_WS_URL"]

/// A P-256 key in memory, standing in for the Enclave.
final class SoftwareVault: KeyVault, @unchecked Sendable {
    private let key = P256.KeyAgreement.PrivateKey()
    func create() throws -> Tier { .software }
    func devicePublicKey() throws -> Data { key.publicKey.x963Representation }
    func agree(ephemeralPublic: Data) throws -> Data {
        let peer = try P256.KeyAgreement.PublicKey(x963Representation: ephemeralPublic)
        return try key.sharedSecretFromKeyAgreement(with: peer).withUnsafeBytes { Data($0) }
    }
    func stateSecret() throws -> Data { Data(SHA256.hash(data: key.rawRepresentation)) }
    func tier() -> Tier { .software }
}

/// The platform's connections, with the stack's addresses: the gateway as the
/// harness reaches it, and the broker's WebSocket port. `refuseTCP` makes
/// every raw-TCP attempt fail, so the engine falls back to a WebSocket: the
/// gateway's when the server names one, else the broker's.
/// Which transports a user's engine opened.
final class Opened: @unchecked Sendable {
    private let lock = NSLock()
    private var tcp = 0, wss = 0
    func count(tcp isTCP: Bool) { lock.withLock { if isTCP { tcp += 1 } else { wss += 1 } } }
    var counts: (tcp: Int, wss: Int) { lock.withLock { (tcp, wss) } }
}

struct StackConnections: ConnectionFactory {
    let platform: PlatformConnections
    let refuseTCP: Bool
    let opened: Opened

    func open(_ endpoint: Endpoint, events: ConnectionEvents) -> any ByteConnection {
        if case .tcp = endpoint { opened.count(tcp: true) } else { opened.count(tcp: false) }
        switch endpoint {
        case let .tcp(host, port):
            if refuseTCP { return platform.open(.tcp(host: "127.0.0.1", port: 1), events: events) }
            return platform.open(.tcp(host: hqnHost ?? host, port: port), events: events)
        case let .wss(url):
            // The broker's WebSocket is at /mqtt; any other path is the gateway's.
            let brokers = URL(string: url)?.path == "/mqtt"
            return platform.open(.wss(url: brokers ? mqtt : (hqnWs ?? url)), events: events)
        }
    }
}

var transports: [String: Opened] = [:]

@MainActor
func user(_ name: String, refuseTCP: Bool = false) async throws -> ChatStore {
    let opened = Opened()
    transports[name] = opened
    let store = try ChatStore(profileID: UUID(), username: name, server: base, vault: SoftwareVault()) { session in
        StackConnections(platform: PlatformConnections(webSocketSession: session), refuseTCP: refuseTCP,
                         opened: opened)
    }
    try await store.createIdentity()
    store.start()
    return store
}

@MainActor
func until(_ seconds: Double = 20, _ condition: () -> Bool) async -> Bool {
    let deadline = Date().addingTimeInterval(seconds)
    while Date() < deadline {
        if condition() { return true }
        try? await Task.sleep(nanoseconds: 100_000_000)
    }
    return condition()
}

@MainActor
func run() async throws {
    ChatStore.rootOverride = FileManager.default.temporaryDirectory
        .appendingPathComponent("hqchat-live-\(UUID().uuidString)", isDirectory: true)
    let tag = String(UUID().uuidString.prefix(6)).lowercased()
    let (aliceName, bobName, carolName) = ("swift_a\(tag)", "swift_b\(tag)", "swift_c\(tag)")

    print("")
    print("hqn/1 through noise-gw")
    let alice = try await user(aliceName)
    let bob = try await user(bobName)
    check(await until { alice.connection == .connected && bob.connection == .connected },
          "both stores sign in and connect")
    check(transports[aliceName]!.counts == (1, 0) && transports[bobName]!.counts == (1, 0),
          "over hqn/1, never touching WSS")
    try await alice.setUsername(aliceName)
    try await bob.setUsername(bobName)
    check(true, "usernames claimed")

    try await alice.invite(bobName)
    check(alice.contacts.contains { $0.inviteStatus == .inviteSent && $0.username == bobName },
          "a sent request is listed")
    check(await until { bob.contacts.contains { $0.inviteStatus == .inviteReceived } },
          "the request reaches bob")
    let request = bob.contacts.first { $0.inviteStatus == .inviteReceived }!
    try await bob.accept(request)
    check(await until { alice.contacts.contains { $0.username == bobName && $0.inviteStatus == .accepted && $0.hasPinnedKey } },
          "alice has bob as a friend, his key pinned")
    let bobID = alice.contacts.first { $0.username == bobName }!.peerID
    let aliceID = bob.contacts.first { $0.username == aliceName }!.peerID

    // Accepting greets on the user's behalf; then a message each way.
    check(await until { alice.contacts.first { $0.peerID == bobID }?.lastMessage != nil },
          "bob's greeting arrives")
    try await alice.send("hello from swift", to: bobID)
    check(await until { bob.contacts.first { $0.peerID == aliceID }?.lastMessage?.content == "hello from swift" },
          "alice's message reaches bob")
    check(await until { (bob.contacts.first { $0.peerID == aliceID }?.unread ?? 0) >= 1 }, "it counts as unread")
    bob.loadConversation(aliceID)
    bob.markRead(aliceID)
    check(await until { bob.contacts.first { $0.peerID == aliceID }?.unread == 0 }, "reading clears it")
    alice.loadConversation(bobID)
    check(await until { alice.messages(with: bobID).last?.deliveryStatus == .delivered },
          "alice sees it delivered")
    try await bob.send("and back", to: aliceID)
    check(await until { alice.messages(with: bobID).last?.content == "and back" },
          "bob's reply reaches alice's open conversation")
    check(alice.safetyNumber(with: bobID) == bob.safetyNumber(with: aliceID) && alice.safetyNumber(with: bobID) != nil,
          "both sides show the same safety number")

    print("")
    print("WSS, the fallback path")
    let carol = try await user(carolName, refuseTCP: true)
    check(await until { carol.connection == .connected }, "with hqn/1 refused, carol connects over WSS")
    check(transports[carolName]!.counts.wss >= 1, "her engine moved to WSS after the refused attempt")
    try await carol.setUsername(carolName)
    try await carol.invite(aliceName)
    check(await until { alice.contacts.contains { $0.username == carolName && $0.inviteStatus == .inviteReceived } },
          "her request reaches alice")
    try await alice.accept(alice.contacts.first { $0.username == carolName }!)
    check(await until { carol.contacts.contains { $0.username == aliceName && $0.hasPinnedKey } }, "they are friends")
    let carolID = alice.contacts.first { $0.username == carolName }!.peerID
    check(await until { carol.contacts.first { $0.username == aliceName }?.lastMessage != nil },
          "alice's greeting crosses from hqn/1 to WSS")
    try await carol.send("over websockets", to: carol.contacts.first { $0.username == aliceName }!.peerID)
    check(await until { alice.contacts.first { $0.peerID == carolID }?.lastMessage?.content == "over websockets" },
          "and carol's message crosses back")

    print("")
    print("a group")
    // Bob and carol are alice's friends, and strangers to each other.
    let gid = try await alice.createGroup("Swift trio", inviting: [bobID, carolID])
    check(alice.groups.contains { $0.id == gid && $0.title == "Swift trio" && $0.iAmAdmin },
          "alice's new group is listed, and she is its admin")
    check(await until { alice.groups.first { $0.id == gid }?.invited.count == 2 },
          "both invitations show as pending")
    check(await until { bob.groupInvites.contains { $0.group == gid } && carol.groupInvites.contains { $0.group == gid } },
          "the invitations reach bob and carol")
    check(bob.groupInvites.first { $0.group == gid }?.fromUsername == aliceName, "an invitation says who sent it")
    try await bob.acceptGroup(gid)
    try await carol.acceptGroup(gid)
    check(await until {
        [alice, bob, carol].allSatisfy { $0.groups.first { $0.id == gid }?.members.count == 3 }
    }, "once they accept, all three hold the same three members")
    check(bob.groupInvites.isEmpty && bob.groups.first { $0.id == gid }?.title == "Swift trio",
          "the invitation is gone and the group has its name")
    let carolInBob = bob.groups.first { $0.id == gid }?.members.first { $0.id == carolID }
    check(carolInBob?.friend == false && carolInBob?.username == carolName,
          "bob sees carol by name, though she is not a contact of his")

    bob.loadGroupConversation(gid)
    try await carol.sendToGroup("hello, group", group: gid)
    check(await until { bob.groupMessages(gid).last?.content == "hello, group" },
          "carol's message reaches bob's open group")
    check(bob.groupMessages(gid).last?.peer == carolID && bob.groupMessages(gid).last?.group == gid,
          "it is carol's, in the group, not a conversation with her")
    check(!bob.contacts.contains { $0.peerID == carolID }, "and makes no contact of her")
    check(await until { alice.groups.first { $0.id == gid }?.lastMessage?.content == "hello, group" },
          "alice's list shows it as the group's last message")
    check(await until { (alice.groups.first { $0.id == gid }?.unread ?? 0) >= 1 }, "it counts as unread in the group")
    alice.loadGroupConversation(gid)
    alice.markGroupRead(gid)
    check(await until { alice.groups.first { $0.id == gid }?.unread == 0 }, "reading the group clears it")
    carol.loadGroupConversation(gid)
    check(await until { carol.groupMessages(gid).last.map { $0.delivered == 2 && $0.recipients == 2 } == true },
          "carol sees it delivered to 2 of 2")

    check(bob.safetyNumber(with: carolID) != nil && bob.safetyNumber(with: carolID) == carol.safetyNumber(with: bobID),
          "two members who are not contacts share a safety number")
    try await bob.setVerified(carolID, true)
    check(await until { bob.groups.first { $0.id == gid }?.members.first { $0.id == carolID }?.verified == true },
          "and one can mark the other verified")

    try await alice.handOverGroup(gid, to: bobID)
    check(await until { [alice, bob, carol].allSatisfy { $0.groups.first { $0.id == gid }?.admin == bobID } },
          "alice hands the group to bob, and everyone learns it")
    do {
        try await alice.removeFromGroup(gid, member: carolID)
        check(false, "only the admin removes a member")
    } catch {
        check((error as? AppError)?.userMessage == "Only the group's admin can do that.",
              "only the admin removes a member, said in the app's words")
    }
    try await alice.leaveGroup(gid)
    check(await until { alice.groups.first { $0.id == gid }?.left == true }, "alice leaves; her copy stays, read-only")
    check(await until { bob.groups.first { $0.id == gid }?.members.count == 2 }, "bob sees two members left")
    do {
        try await alice.sendToGroup("still here?", group: gid)
        check(false, "nothing is sent to a group the user left")
    } catch {
        check(true, "nothing is sent to a group the user left")
    }
    try await alice.forgetGroup(gid)
    check(!alice.groups.contains { $0.id == gid }, "forgetting it removes it from her list")

    print("")
    print("blocking")
    try await alice.block(alice.contacts.first { $0.peerID == carolID }!)
    check(await until { alice.contacts.first { $0.peerID == carolID }?.isBlocked == true },
          "a blocked friend is kept, read-only")
    do {
        try await alice.send("nope", to: carolID)
        check(false, "nothing is sent to a blocked friend")
    } catch {
        check(true, "nothing is sent to a blocked friend")
    }

    for store in [alice, bob, carol] { await store.stop() }
    try? FileManager.default.removeItem(at: ChatStore.rootOverride!)
}

/// The connection states an engine reported, in order.
final class States: @unchecked Sendable {
    private let lock = NSLock()
    private var seen: [ConnState] = []
    func note(_ effect: Effect) {
        if case let .connection(state) = effect { lock.withLock { seen.append(state) } }
    }
    var last: ConnState? { lock.withLock { seen.last } }
    /// How many times it came online.
    var connects: Int { lock.withLock { seen.filter { $0 == .connected }.count } }
}

/// An engine in hide mode behind the shell, with the platform's carrier
/// (URLSession) against the stack's gateway: the link is held by requests the
/// gateway keeps open, so it has to outlive one of those.
@MainActor
func hide() async throws {
    guard let gateway = env["TEST_HIDE_URL"].flatMap({ URL(string: $0) }) else {
        return check(false, "TEST_HIDE_URL names the gateway's hide listener")
    }
    let root = FileManager.default.temporaryDirectory
        .appendingPathComponent("hqchat-live-hide-\(UUID().uuidString)", isDirectory: true)
    defer { try? FileManager.default.removeItem(at: root) }
    let engine = try Engine(
        config: Config(serverUrl: base.absoluteString, profileId: UUID().uuidString, device: .macos, hqnPins: [],
                       hide: true),
        vault: SoftwareVault(), store: try FileStore(root: root)
    )
    _ = try engine.createIdentity(now: Int64(Date().timeIntervalSince1970 * 1000))
    let session = URLSession(configuration: .ephemeral)
    let opened = Opened()
    let states = States()
    let shell = CoreShell(
        engine: engine, baseURL: base, http: URLSessionHTTP(session: session),
        connections: StackConnections(platform: PlatformConnections(webSocketSession: session), refuseTCP: false,
                                      opened: opened),
        carrier: URLSessionCarrier(session: session, origin: gateway),
        askToUnlock: { _ in true }, onEffect: { states.note($0) }
    )
    await shell.start(network: NetworkInfo(key: "live", expensive: false))
    check(await until { states.last == .connected }, "an engine in hide mode signs in and connects")
    // Longer than the gateway holds a request (60 s): one was held to its
    // end and another took its place, and the link never dropped.
    try await Task.sleep(nanoseconds: 65_000_000_000)
    check(states.last == .connected && states.connects == 1,
          "the link outlives a request the gateway held to its end")
    check(opened.counts == (0, 0), "with no connection of its own, raw or WebSocket")
    await shell.perform { $0.setMode(hide: false, now: $1) }
    check(await until { opened.counts == (1, 0) && states.last == .connected },
          "choosing speed opens a connection over hqn/1")
    await shell.perform { $0.setMode(hide: true, now: $1) }
    check(await until { states.last == .connected }, "choosing hide again connects through bodies")
    check(opened.counts == (1, 0), "still on the one connection it opened in speed mode")
    await shell.stop()
}

do {
    try await run()
    print("")
    print("hide mode, through request bodies only")
    try await hide()
} catch {
    print("  ✗ \(error)")
    failures += 1
}
print("")
if failures > 0 { print("✗ \(failures) live check(s) failed"); exit(1) }
print("✅ the app's store live over hqn/1 and WSS, and the shell over the hide carrier")

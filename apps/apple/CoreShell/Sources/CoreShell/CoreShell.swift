import Foundation
import HQChatCore
import os

/// One request to the home server. Returns status 0 when the server could not
/// be reached, which the engine reads as unreachable.
public protocol HTTPPerformer: Sendable {
    func perform(method: HQChatCore.Method, url: URL, bearer: String?, body: Data) async -> (status: UInt16, body: Data)
}

/// One body of the hide carrier (hqh/1), posted to the home server's domain.
/// Bytes out, bytes back: no authorization and no cookie. Returns status 0
/// when no answer came within `waitMs`.
public protocol BodyCarrier: Sendable {
    func carry(url: URL, body: Data, waitMs: UInt32) async -> (status: UInt16, body: Data)
}

/// An open connection, as the engine sees it: bytes out, and a close.
public protocol ByteConnection: Sendable {
    func write(_ data: Data)
    func close()
}

/// What a connection reports back. Each closure may be called from any thread.
public struct ConnectionEvents: Sendable {
    public let opened: @Sendable () -> Void
    public let received: @Sendable (Data) -> Void
    /// The peer or the network closed it; never called for a `close()` the shell asked for.
    public let closed: @Sendable (_ failure: String?) -> Void

    public init(
        opened: @escaping @Sendable () -> Void,
        received: @escaping @Sendable (Data) -> Void,
        closed: @escaping @Sendable (_ failure: String?) -> Void
    ) {
        self.opened = opened
        self.received = received
        self.closed = closed
    }
}

/// Opens the engine's connections: raw TCP for hqn/1, a pinned WebSocket for WSS.
public protocol ConnectionFactory: Sendable {
    func open(_ endpoint: Endpoint, events: ConnectionEvents) -> any ByteConnection
}

/// Carries out the core Engine's effects and hands every effect to the app.
///
/// The engine decides everything (sign-in, the friend graph, the broker
/// session, the ratchet); the shell only does what it is told: HTTP requests,
/// opening, writing and closing the broker connection, moving sealed files
/// to and from the media domain, waking the engine at its timer, and asking
/// for the unlock when it needs the device key. Engine
/// calls are synchronous and thread-safe; the actor keeps the shell's own
/// state (open connections, the timer) consistent.
public actor CoreShell {
    private let log = Logger(subsystem: "app.hqchat", category: "shell")
    public let engine: Engine
    private let baseURL: URL
    private let http: any HTTPPerformer
    private let carrier: (any BodyCarrier)?
    private let connections: any ConnectionFactory
    private let media: (any MediaTransfer)?
    private let clock: @Sendable () -> Int64
    private let onEffect: @Sendable (Effect) -> Void
    private let onUploadProgress: (@Sendable (String, Int64, Int64) -> Void)?
    private let askToUnlock: @Sendable (UnlockReason) async -> Bool
    private var open: [UInt64: any ByteConnection] = [:]
    private var timer: Task<Void, Never>?
    /// What the connections report, in the order they reported it.
    private var inbox: Inbox<ConnectionEvent>?

    /// One thing a connection reported.
    private enum ConnectionEvent: Sendable {
        case opened(UInt64)
        case received(UInt64, Data)
        case closed(UInt64, String?)
    }

    /// - Parameters:
    ///   - media: moves sealed files to and from the media domain; without
    ///     it every transfer fails, as on a build with media off.
    ///   - carrier: posts the bodies an engine in hide mode asks for; without
    ///     it none gets an answer, and hide mode stays offline.
    ///   - askToUnlock: prompts the user (Face ID, Touch ID, the passcode) so
    ///     the vault can use the device key; true to go ahead with the unlock.
    ///   - onEffect: every effect, after the shell carried out its part; the
    ///     app updates its UI from these (messages, statuses, friends, …).
    ///   - onUploadProgress: for a message's file on its way up: the message,
    ///     the bytes that have left and how many there are.
    public init(
        engine: Engine,
        baseURL: URL,
        http: any HTTPPerformer,
        connections: any ConnectionFactory,
        media: (any MediaTransfer)? = nil,
        carrier: (any BodyCarrier)? = nil,
        clock: @escaping @Sendable () -> Int64 = { Int64(Date().timeIntervalSince1970 * 1000) },
        askToUnlock: @escaping @Sendable (UnlockReason) async -> Bool,
        onEffect: @escaping @Sendable (Effect) -> Void,
        onUploadProgress: (@Sendable (String, Int64, Int64) -> Void)? = nil
    ) {
        self.engine = engine
        self.baseURL = baseURL
        self.http = http
        self.connections = connections
        self.media = media
        self.carrier = carrier
        self.clock = clock
        self.askToUnlock = askToUnlock
        self.onEffect = onEffect
        self.onUploadProgress = onUploadProgress
    }

    /// Signs in and connects, or asks for the unlock first.
    public func start(network: NetworkInfo) {
        let now = clock()
        handle(engine.start(now: now, network: network))
    }

    /// The network path changed (Wi-Fi to cellular, a VPN, …).
    public func networkChanged(_ network: NetworkInfo) {
        let now = clock()
        handle(engine.onNetworkChanged(network: network, now: now))
    }

    /// Runs a user command (send, invite, accept, …) and carries out its effects.
    /// Errors (locked, not a friend, …) go back to the caller.
    @discardableResult
    public func perform(_ command: (Engine, Int64) throws -> [Effect]) rethrows -> [Effect] {
        let effects = try command(engine, clock())
        handle(effects)
        return effects
    }

    /// Closes every connection and stops the timer; the engine keeps its state.
    public func stop() {
        timer?.cancel()
        timer = nil
        for c in open.values { c.close() }
        open.removeAll()
    }

    // MARK: - Effects

    private func handle(_ effects: [Effect]) {
        for effect in effects {
            carryOut(effect)
            onEffect(effect)
        }
    }

    private func carryOut(_ effect: Effect) {
        switch effect {
        case let .http(req, method, path, authorization, body):
            request(req, method: method, path: path, bearer: authorization, body: body)
        case let .carry(req, path, body, waitMs):
            carry(req, path: path, body: body, waitMs: waitMs)
        case let .open(conn, endpoint):
            connect(conn, endpoint)
        case let .write(conn, bytes):
            open[conn]?.write(bytes)
        case let .close(conn):
            // The engine closed it: no onClosed goes back.
            open.removeValue(forKey: conn)?.close()
        case let .timer(at):
            schedule(at)
        case let .needUnlock(reason):
            Task { await self.unlock(reason) }
        case let .upload(job, url, headers, key, msgId):
            let told = onUploadProgress
            transfer(job) {
                await $0.upload(url: url, headers: headers, key: key) { sent, total in
                    if let msgId { told?(msgId, sent, total) }
                }
            } done: { engine, status, now in
                engine.onUploaded(job: job, status: status, now: now)
            }
        case let .download(job, url, maxBytes):
            fetch(job) { await $0.download(url: url, maxBytes: maxBytes) }
        default:
            break
        }
    }

    private func request(_ req: UInt64, method: HQChatCore.Method, path: String, bearer: String?, body: Data) {
        guard let url = URL(string: path, relativeTo: baseURL) else {
            return deliver { $0.onHttp(req: req, status: 0, body: Data(), now: $1) }
        }
        let http = self.http
        Task {
            let (status, answer) = await http.perform(method: method, url: url, bearer: bearer, body: body)
            self.deliver { $0.onHttp(req: req, status: status, body: answer, now: $1) }
        }
    }

    private func carry(_ req: UInt64, path: String, body: Data, waitMs: UInt32) {
        // No carrier, or a path that makes no URL: no answer came.
        guard let carrier, let url = URL(string: path, relativeTo: baseURL) else {
            return deliver { $0.onHttp(req: req, status: 0, body: Data(), now: $1) }
        }
        Task {
            let (status, answer) = await carrier.carry(url: url, body: body, waitMs: waitMs)
            self.deliver { $0.onHttp(req: req, status: status, body: answer, now: $1) }
        }
    }

    private func transfer(
        _ job: UInt64,
        _ run: @escaping @Sendable (any MediaTransfer) async -> UInt16,
        done: @escaping @Sendable (Engine, UInt16, Int64) -> [Effect]
    ) {
        guard let media else { return deliver { done($0, 0, $1) } }
        Task {
            let status = await run(media)
            self.deliver { done($0, status, $1) }
        }
    }

    private func fetch(_ job: UInt64, _ run: @escaping @Sendable (any MediaTransfer) async -> MediaAnswer) {
        guard let media else { return deliver { engine, _ in engine.onDownloaded(job: job, status: 0, body: Data()) } }
        Task {
            let answer = await run(media)
            self.deliver { engine, _ in engine.onDownloaded(job: job, status: answer.status, body: answer.body) }
        }
    }

    private func connect(_ conn: UInt64, _ endpoint: Endpoint) {
        let inbox = reports()
        let events = ConnectionEvents(
            opened: { inbox.put(.opened(conn)) },
            received: { bytes in inbox.put(.received(conn, bytes)) },
            closed: { failure in inbox.put(.closed(conn, failure)) }
        )
        open[conn] = connections.open(endpoint, events: events)
    }

    /// Where connections report. A connection calls back from its own
    /// thread; its reports reach the engine one at a time, in the order it
    /// made them: bytes handed over out of order end the link.
    private func reports() -> Inbox<ConnectionEvent> {
        if let inbox { return inbox }
        let made = Inbox<ConnectionEvent> { [weak self] event in await self?.take(event) }
        inbox = made
        return made
    }

    private func take(_ event: ConnectionEvent) {
        switch event {
        case let .opened(conn): opened(conn)
        case let .received(conn, bytes): received(conn, bytes)
        case let .closed(conn, failure): closed(conn, failure)
        }
    }

    private func opened(_ conn: UInt64) {
        guard open[conn] != nil else { return }
        deliver { $0.onOpened(conn: conn, now: $1) }
    }

    private func received(_ conn: UInt64, _ bytes: Data) {
        guard open[conn] != nil else { return }
        deliver { $0.onBytes(conn: conn, bytes: bytes, now: $1) }
    }

    private func closed(_ conn: UInt64, _ failure: String?) {
        guard open.removeValue(forKey: conn) != nil else { return }
        let reason: CloseReason = failure.map { .failed(message: $0) } ?? .remote
        deliver { $0.onClosed(conn: conn, reason: reason, now: $1) }
    }

    private func schedule(_ at: Int64) {
        timer?.cancel()
        let wait = max(0, at - clock())
        timer = Task {
            try? await Task.sleep(nanoseconds: UInt64(wait) * 1_000_000)
            guard !Task.isCancelled else { return }
            self.tick()
        }
    }

    private func tick() {
        deliver { $0.tick(now: $1) }
    }

    private func unlock(_ reason: UnlockReason) async {
        guard await askToUnlock(reason) else { return }
        do {
            handle(try engine.unlock(now: clock()))
        } catch {
            // The engine asks again (needUnlock) when something waits for the keys.
            log.error("the unlock failed: \(String(describing: error))")
        }
    }

    private func deliver(_ result: (Engine, Int64) -> [Effect]) {
        handle(result(engine, clock()))
    }
}

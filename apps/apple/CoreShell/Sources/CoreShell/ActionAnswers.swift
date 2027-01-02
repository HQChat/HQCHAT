import Foundation
import HQChatCore

/// The answers to the actions an app has under way.
///
/// The core numbers each command that takes up an action
/// (`Effect.actionStarted`) and the answer carries the number. Whoever ran
/// the command waits for that number, so two actions of one kind under way
/// at once each get their own answer, in whatever order the server replies,
/// and an answer that comes after its waiter gave up reaches nobody else.
@MainActor
public final class ActionAnswers {
    /// The server, or the core, refused an action.
    public struct Refusal: Error, Equatable {
        public let action: Action
        /// The HTTP status; 0 when the server was not reached.
        public let status: UInt16
        public let code: String
    }

    /// No answer came in the time allowed.
    public struct NoAnswer: Error, Equatable {}

    private struct Key: Hashable {
        let ask: UInt64
        let action: Action
    }

    private var waiting: [Key: CheckedContinuation<Void, Error>] = [:]
    /// Answers that came before anyone waited for them, oldest first.
    private var early: [(key: Key, answer: Result<Void, Error>)] = []
    private let patience: UInt64
    private static let earlyKept = 32

    /// - Parameter patience: how long an answer is waited for, in
    ///   nanoseconds: a link that is down and stays down must not leave a
    ///   screen waiting.
    public init(patience: UInt64 = 30_000_000_000) {
        self.patience = patience
    }

    /// The number the core gave the command that took up `action`, read
    /// from the effects the command returned.
    public nonisolated static func ask(of action: Action, in effects: [Effect]) -> UInt64? {
        for effect in effects {
            if case let .actionStarted(started, ask) = effect, started == action { return ask }
        }
        return nil
    }

    /// Takes an effect. An answer goes to whoever waits for it, or is kept
    /// for whoever will; anything else is not this type's.
    public func take(_ effect: Effect) {
        switch effect {
        case let .actionDone(action, ask):
            settle(Key(ask: ask, action: action), .success(()))
        case let .actionFailed(action, status, code, ask):
            settle(Key(ask: ask, action: action), .failure(Refusal(action: action, status: status, code: code)))
        default:
            break
        }
    }

    /// Waits for the answer to `action` under the number `ask`.
    public func answer(to action: Action, ask: UInt64) async throws {
        let key = Key(ask: ask, action: action)
        if let i = early.firstIndex(where: { $0.key == key }) {
            return try early.remove(at: i).answer.get()
        }
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            waiting[key] = continuation
            Task { [weak self, patience] in
                try? await Task.sleep(nanoseconds: patience)
                self?.waiting.removeValue(forKey: key)?.resume(throwing: NoAnswer())
            }
        }
    }

    private func settle(_ key: Key, _ answer: Result<Void, Error>) {
        if let waiter = waiting.removeValue(forKey: key) {
            return waiter.resume(with: answer)
        }
        // What the core did on its own is nobody's to wait for.
        guard key.ask != 0 else { return }
        early.append((key, answer))
        if early.count > Self.earlyKept { early.removeFirst() }
    }
}

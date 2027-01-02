// One user-facing error type, so raw transport strings stop reaching the UI.

import Foundation

/// A failure worth showing to the user. Every presentation path goes through
/// `userMessage`, never `localizedDescription`.
enum AppError: Error, Identifiable, Equatable {
    /// Transport failure. Carries the `URLError.Code` so the message can be
    /// specific without re-parsing localized text.
    case network(URLError.Code)
    /// The server rejected the request. `code` is the server's error code
    /// (e.g. `USERNAME_TAKEN`), `message` its human-readable text.
    case server(code: String?, message: String)
    /// Encryption, key exchange, or secure-channel failure.
    case crypto(String)
    /// Keychain / biometric access failure.
    case keychain(String)
    /// The user's input was rejected before it left the device.
    case validation(String)
    /// Anything not worth its own case.
    case unknown(String)

    var id: String { title + userMessage }

    /// Short headline for the alert.
    var title: String {
        switch self {
        case .network: return "Connection problem"
        case .server: return "Server refused"
        case .crypto: return "Encryption problem"
        case .keychain: return "Key access failed"
        case .validation: return "Check that again"
        case .unknown: return "Something went wrong"
        }
    }

    /// What the user actually reads. Written to say what happened and what,
    /// if anything, they can do about it.
    var userMessage: String {
        switch self {
        case .network(let code):
            switch code {
            case .notConnectedToInternet:
                return "You're offline. Check Wi-Fi or cellular and try again."
            case .networkConnectionLost:
                return "The connection dropped. Reconnecting automatically."
            // These two are the core's sentences (`words.rs`), said the same
            // on every app; a test holds them equal.
            case .timedOut:
                return "The server didn't answer. Try again."
            case .cannotConnectToHost, .cannotFindHost:
                return "Can't reach the server. Check your connection and try again."
            case .secureConnectionFailed, .serverCertificateUntrusted,
                 .serverCertificateHasBadDate, .serverCertificateNotYetValid,
                 .serverCertificateHasUnknownRoot:
                return "The server's certificate was rejected, so the connection was refused."
            default:
                return "The connection failed. Please try again."
            }
        case .server(_, let message):
            return message
        case .crypto(let message):
            return message
        case .keychain(let message):
            return message
        case .validation(let message):
            return message
        case .unknown(let message):
            return message
        }
    }

    /// True when retrying could plausibly succeed — drives whether the alert
    /// offers a "Try again" button.
    var isRetryable: Bool {
        switch self {
        case .network: return true
        case .server, .crypto, .keychain, .validation, .unknown: return false
        }
    }

    /// What is said of a failure that has no words of its own: never a
    /// code, a status or an error's own description.
    static let notDone = "That couldn't be done. Try again."

    /// Wrap an arbitrary `Error`, preserving transport detail where possible.
    /// An error this app did not write is shown as `notDone`: its own text
    /// is for a log, not for a person.
    static func from(_ error: Error) -> AppError {
        if let appError = error as? AppError { return appError }
        if let urlError = error as? URLError { return .network(urlError.code) }
        if let worded = error as? WordedError { return .keychain(worded.words) }
        return .unknown(notDone)
    }
}

/// An error of this app's that carries the sentence to show for it.
protocol WordedError: Error {
    var words: String { get }
}

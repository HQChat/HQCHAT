import Foundation

/// Where a profile's username stands with the server. A username is required:
/// a profile with none is asked for one before anything else shows.
enum UsernameClaim: Equatable {
    /// The server gave it.
    case confirmed
    /// Asked for; claimed at the next sign-in.
    case pending(String)
    /// None held and none waiting.
    case needed

    /// - Parameters:
    ///   - username: the name the profile shows.
    ///   - desired: a name waiting to be claimed.
    ///   - claimed: whether the server gave `username`. Nil on a profile from
    ///     before a username was required: its name is claimed once more, and
    ///     the server answers a name the account already holds with success.
    static func of(username: String, desired: String?, claimed: Bool?) -> UsernameClaim {
        if let desired, !desired.isEmpty { return .pending(desired) }
        if claimed == true { return .confirmed }
        if claimed == nil, !username.isEmpty { return .pending(username) }
        return .needed
    }

    /// The server will never give the name asked for (taken, reserved,
    /// malformed), so another has to be picked. Any other failure may pass.
    static func isRefusal(_ error: Error) -> Bool {
        guard case let AppError.server(code?, _) = error else { return false }
        return ["USERNAME_TAKEN", "USERNAME_RESERVED", "INVALID_USERNAME"].contains(code)
    }

    /// The server did nothing because this account holds no username.
    static func isRequired(_ error: Error) -> Bool {
        if case let AppError.server(code, _) = error { return code == "USERNAME_REQUIRED" }
        return false
    }
}

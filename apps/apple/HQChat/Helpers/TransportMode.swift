import Foundation

/// The mode a profile chose: speed, the lightest path, or hide, where its
/// traffic goes through ordinary web requests only. One choice per profile,
/// kept on this device; the server is never told.
enum TransportMode {
    /// How long hide mode stays without a link before the app says there is no
    /// private connection on this network. A pause between two attempts is not
    /// a verdict on the network.
    static let noPrivateLinkAfter: TimeInterval = 20

    static let keyPrefix = "transport.hide."

    static func key(_ profileID: UUID) -> String { keyPrefix + profileID.uuidString }

    /// The mode a profile's engine starts in. A build that does not offer the
    /// choice runs every profile in speed mode, whatever another build stored.
    static func hide(for profileID: UUID, offered: Bool, defaults: UserDefaults = .standard) -> Bool {
        offered && defaults.bool(forKey: key(profileID))
    }

    static func set(_ hide: Bool, for profileID: UUID, defaults: UserDefaults = .standard) {
        if hide {
            defaults.set(true, forKey: key(profileID))
        } else {
            defaults.removeObject(forKey: key(profileID))
        }
    }

    /// The profile is gone, and its choice with it.
    static func forget(_ profileID: UUID, defaults: UserDefaults = .standard) {
        defaults.removeObject(forKey: key(profileID))
    }

    /// Every profile's choice goes: the device is being erased.
    static func forgetAll(defaults: UserDefaults = .standard) {
        for key in defaults.dictionaryRepresentation().keys where key.hasPrefix(keyPrefix) {
            defaults.removeObject(forKey: key)
        }
    }

    /// The link, as far as the mode changes what the status says about it.
    enum Link { case up, connecting, down }

    /// The status chip's code in hide mode: it names the mode in every state.
    static func code(_ link: Link) -> String {
        switch link {
        case .up: return "HIDDEN"
        case .connecting: return "HIDE.."
        case .down: return "HIDE DOWN"
        }
    }

    /// The same, in words.
    static func label(_ link: Link) -> String {
        switch link {
        case .up: return "Connected in hide mode · end-to-end encrypted"
        case .connecting: return "Connecting in hide mode…"
        case .down: return "Hide mode, disconnected"
        }
    }

    /// What the switch says about the mode in force: each says what it costs.
    static func cost(hide: Bool) -> String {
        hide
            ? "hide mode: to a network this looks like someone scrolling a media app. it uses megabytes of data a minute while open, and texts leave and arrive some seconds later."
            : "speed mode: the lightest path, for weak networks. a network can tell which app this is and when messages pass, never what they say."
    }

    // The question asked once, before a profile is made. Yes is speed mode,
    // no is hide mode; each answer says what it costs.
    static let question = "Can your network be trusted?"
    static let questionWhy = "The Wi-Fi or mobile network you are on cannot read your messages. It can tell which app you use, and when messages pass."
    static let trusted = "yes, I trust it"
    static let trustedCost = "speed mode: the lightest path, for weak networks"
    static let untrusted = "no, hide what I do"
    static let untrustedCost = "hide mode: to the network this looks like someone scrolling a media app. It uses megabytes of data a minute while open, and texts leave and arrive some seconds later"
    static let questionLater = "You can change this in Settings at any time."

    /// The answer, as the form that follows the question shows it.
    static func answer(hide: Bool) -> String {
        hide ? "network not trusted · hide mode" : "network trusted · speed mode"
    }

    static let noPrivateLink = "No private connection on this network. Hide mode never uses a link the network could recognise."
}

import Foundation

/// Everything that ties this build to one deployment: the official app's
/// defaults. Each value can also be overridden per build through the Info.plist
/// key named beside it; a user reaches another server through a profile's home
/// server, not by rebuilding.
///
/// Nothing secret belongs here: it ships inside the app bundle.
enum Deployment {

    /// The default home server. Overridable per build with Info.plist `ServerHost`,
    /// and per profile in the app (a profile is an identity plus a home server).
    ///
    /// A profile with no `serverURL` follows this value, so changing it moves
    /// every such profile on update. A profile that names a host keeps it.
    static let serverHost = "api.hqchat.app"

    /// Several profiles on one device, and switching between them. Off until
    /// switching is stable: the code stays, and no screen offers it. One profile
    /// is created on first run; `ProfileSelectionView` still lists what exists,
    /// so a device that already holds several can always get back in.
    static let profileSwitching = false

    /// Whether this build shows the switch between speed and hide
    /// (`TransportMode`). Off: every profile runs in speed mode. It stays off
    /// while hide mode's traffic has not passed its shape tests; a debug build
    /// launched with `OFFER_HIDE=1` shows it, for the UI tests.
    static var offersHide: Bool {
        #if DEBUG
        if ProcessInfo.processInfo.environment["OFFER_HIDE"] == "1" { return true }
        #endif
        return false
    }

    /// The host of the site and legal pages, served by the Cloudflare Worker on
    /// a domain of its own. It is not `serverHost`, which stays on the address
    /// released apps name. A release that still asks hqchat.app for a page or
    /// for the announcement feed is forwarded here.
    static let siteHost = "frncaa.com"

    /// The published legal pages, under `siteHost`.
    ///
    /// Each path must be one the Worker serves, and be listed in `worker_paths`
    /// (`infra/terraform/cloudflare.tf`) so that the former address, which
    /// takes exact paths, forwards it too; a site test checks both.
    static var siteURL: URL { URL(string: "https://\(siteHost)")! }
    static var eulaURL: URL { siteURL.appendingPathComponent("eula") }
    static var privacyURL: URL { siteURL.appendingPathComponent("privacy") }
    static var termsURL: URL { siteURL.appendingPathComponent("terms") }
    static var supportURL: URL { siteURL.appendingPathComponent("support") }

    /// SHA-256 of the server's SubjectPublicKeyInfo, base64: the TLS pins.
    ///
    /// Empty means system trust only. An entry that is not a base64 SHA-256
    /// digest refuses every connection rather than pinning less: see
    /// `PinPolicy`. A wrong pin locks every installed copy out
    /// with no server-side fix, so before filling this in
    /// (`scripts/compute-spki-pins.sh` prints candidates):
    ///
    /// 1. **Pin the CA or intermediate, not the leaf.** Cloudflare rotates leaf
    ///    certificates on its own schedule.
    /// 2. **Ship at least two pins** from different issuers, so one revocation
    ///    does not strand every install.
    ///
    /// Overridable per build with the Info.plist array `ServerPinnedSPKIHashes`.
    static let pinnedSPKIHashes: [String] = []

    /// Fingerprints of the hqn/1 gateway keys this build trusts, as the
    /// gateway's key pair prints them (`GatewayKeyPair.fingerprint()`).
    /// Empty: the key `/auth/transport` serves is taken on TLS alone. With
    /// entries, a served key not listed is refused and the app keeps to WSS,
    /// so list the next key here before the gateway rotates to it.
    static let hqnKeyPins: [String] = []

    /// Where sealed media blobs are read: a domain of its own, never the API's.
    static let mediaURL = "https://privatemedia.hqchat.app"

    /// The operator's moderation key, which a reported file is sealed to: its
    /// id and its public key, base64. None until the operator makes the key
    /// pair on an offline machine: this build then reports text only, and a
    /// file is reported as the person, without the file.
    static let moderationKey: (id: UInt32, publicKey: String)? = nil

    /// The helper bot's peer ids: the contact the app marks "AI", since its
    /// replies come from Claude once the user sends it `/ai on`. Pinned in the
    /// app rather than told by the server, so a server can neither put the
    /// label on a person nor take it off the bot. Public values: `npm run bot
    /// -- --print-id` in services/bot prints one for a seed (Deploy's BOT_ID).
    static let helperIDs: [String] = [
        "5c7a183a2e7936f6ba0aceba907e05ef77af8982fed5e7610f51e90704f756be", // production
    ]

    /// Whether `peerID` is one of `helperIDs`. Peer ids are hex, so case does
    /// not distinguish them.
    static func isHelper(_ peerID: String, among ids: [String] = helperIDs) -> Bool {
        ids.contains { $0.caseInsensitiveCompare(peerID) == .orderedSame }
    }

    /// Sentry DSN for the app's project. Send-only, so it ships in the bundle
    /// ("" turns reporting off). Overridable per build with Info.plist
    /// `SENTRY_DSN`. The Deploy workflow warns when it is empty.
    static let sentryDSN = "https://38295ab9575bb93ce6bec38f8ed6b6d5@o4505907327926272.ingest.us.sentry.io/4511834382401536"
}

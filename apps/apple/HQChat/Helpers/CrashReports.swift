// HQChat (shared macOS + iOS)
//
// The user's crash-report choice and the folder unsent reports wait in. Kept
// apart from Observability.swift, which imports Sentry, so code that only needs
// the choice (the data reset, the test slices) compiles without the SDK.

import Foundation

enum CrashReports {
    /// The user's choice, stored on this device only. Absent means off.
    static let enabledKey = "crashReportsEnabled"

    /// Whether the user has turned crash reports on.
    static var isEnabled: Bool { UserDefaults.standard.bool(forKey: enabledKey) }

    /// The SDK's own folder: unsent envelopes and the crash recorder's files
    /// both live under it, so deleting it removes every report not yet sent.
    static var cacheURL: URL {
        let caches = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
        return caches.appendingPathComponent("crash-reports", isDirectory: true)
    }

    /// Stops a running reporter. Observability sets it when it starts the SDK.
    static var stopReporter: (() -> Void)?

    /// Back to off, as after a data reset: the reporter stops, the choice is
    /// forgotten and every unsent report is deleted.
    static func reset() {
        stopReporter?()
        UserDefaults.standard.removeObject(forKey: enabledKey)
        deleteUnsent()
    }

    /// Deletes every report not yet sent.
    static func deleteUnsent() {
        remove(cacheURL)
    }

    /// Before crash reports were opt-in, the SDK kept its files at the top of
    /// Caches. Anything left there was gathered without consent: delete it.
    static func removeLegacyCaches() {
        let caches = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
        for name in ["io.sentry", "SentryCrash"] {
            remove(caches.appendingPathComponent(name, isDirectory: true))
        }
    }

    private static func remove(_ url: URL) {
        guard FileManager.default.fileExists(atPath: url.path) else { return }
        do {
            try FileManager.default.removeItem(at: url)
        } catch {
            Log.storage.error("🛰️ could not delete \(url.lastPathComponent, privacy: .public): \(String(describing: error))")
        }
    }
}

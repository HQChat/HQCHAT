import SwiftUI
import SwiftData

/// Settings root: the profile header, the pushed screens (account, security,
/// diagnostics), the published pages, the crash-report switch and the version.
struct SettingsView: View {
    @EnvironmentObject var appState: AppState
    @Environment(\.dismiss) private var dismiss
    let profileManager: ProfileManager?
    /// True when hosted in the iOS tab bar, where a "Done" button would make no
    /// sense. macOS still presents this as a sheet.
    var isEmbedded = false

    /// Value-based navigation, so something outside this screen can push into
    /// it — the "username taken" banner sends people straight to Account.
    @State private var path = NavigationPath()

    @State private var crashReportsOn = CrashReports.isEnabled

    private enum Route: Hashable { case account, security, diagnostics }

    private struct Entry {
        let icon: String
        let title: String
        let subtitle: String
        let tint: Color
    }

    /// Who you are and how it is protected.
    private static let screens: [(Route, Entry)] = [
        (.account, Entry(icon: "person.crop.circle", title: "account",
                         subtitle: "username, key, delete account", tint: HQColor.green)),
        (.security, Entry(icon: "lock.shield", title: "security",
                          subtitle: "what's encrypted, flagged photos and videos", tint: HQColor.green)),
    ]

    /// For when something is not arriving.
    private static let advanced: [(Route, Entry)] = [
        (.diagnostics, Entry(icon: "waveform.path.ecg", title: "diagnostics",
                             subtitle: "key exchange, greetings, and what got dropped", tint: HQColor.warning)),
    ]

    /// The published pages, opened at the same URLs App Store Connect was given
    /// (Guideline 1.2 wants the terms and a contact point reachable).
    private static let pages: [(URL, Entry)] = [
        (Deployment.eulaURL, Entry(icon: "doc.text", title: "terms",
                                   subtitle: "what you agreed to · what gets you removed", tint: HQColor.textSecond)),
        (Deployment.privacyURL, Entry(icon: "hand.raised", title: "privacy",
                                      subtitle: "what this server holds, and what it cannot", tint: HQColor.textSecond)),
        (Deployment.supportURL, Entry(icon: "envelope", title: "support",
                                      subtitle: "report abuse, or ask a human", tint: HQColor.textSecond)),
    ]

    private var appVersion: String {
        let v = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "1.0"
        let b = Bundle.main.infoDictionary?["CFBundleVersion"] as? String ?? "1"
        return "\(v) (\(b))"
    }

    var body: some View {
        NavigationStack(path: $path) {
            VStack(spacing: 0) {
                #if os(iOS)
                HQScreenHeader(path: "settings", appState: appState, profileManager: profileManager)
                #endif

                ScrollView {
                VStack(spacing: 24) {
                    profileHeader

                    links("you", Self.screens, tint: HQColor.green)

                    privacyGroup

                    HQGroup(title: "help and legal") {
                        ForEach(Array(Self.pages.enumerated()), id: \.offset) { index, page in
                            if index > 0 { HQRowDivider() }
                            Link(destination: page.0) { row(page.1, trailing: .external) }
                                .buttonStyle(HQPressStyle())
                                .accessibilityHint("opens in your browser")
                        }
                    }

                    links("advanced", Self.advanced, tint: HQColor.warning)

                    Text("hqchat \(appVersion)")
                        .font(HQFont.mono(13))
                        .foregroundColor(HQColor.textSecond)
                        .padding(.top, 2)
                }
                .padding(HQMetric.gutter)
                }
            }
            .background(HQScreenBackground())
            #if os(iOS)
            // The prompt header names the screen (see HQPromptHeader).
            .toolbar(.hidden, for: .navigationBar)
            .hqTabSwipe()
            #else
            .navigationTitle("Settings")
            #endif
            .navigationDestination(for: Route.self) { route in
                switch route {
                case .account:
                    AccountSettingsView(profileManager: profileManager)
                case .security:
                    SecuritySettingsView()
                case .diagnostics:
                    ProtocolLogView()
                }
            }
            .toolbar {
                if !isEmbedded {
                    ToolbarItem(placement: .confirmationAction) {
                        Button("Done") { dismiss() }
                    }
                }
            }
        }
        // Something (usually a banner) asked for Account. On iOS this view is
        // alive in the tab bar when the flag flips; on macOS the flag is set
        // before the sheet exists, so both hooks are needed.
        .onAppear { consumeAccountRequest() }
        .onChange(of: appState.openAccountSettings) { _, wanted in
            guard wanted else { return }
            consumeAccountRequest()
        }
    }

    /// A group of pushed screens. Lowercase, like the rest of the app's own chrome.
    private func links(_ title: String, _ entries: [(Route, Entry)], tint: Color) -> some View {
        HQGroup(title: title, tint: tint) {
            ForEach(Array(entries.enumerated()), id: \.offset) { index, item in
                if index > 0 { HQRowDivider() }
                NavigationLink(value: item.0) { row(item.1) }
                    .buttonStyle(HQPressStyle())
            }
        }
    }

    private func row(_ entry: Entry, trailing: HQNavRow.Trailing = .chevron) -> some View {
        HQNavRow(icon: entry.icon, tint: entry.tint, title: entry.title,
                 subtitle: entry.subtitle, trailing: trailing)
    }

    /// Push Account if something asked for it, and clear the request so it is
    /// honoured once rather than on every appearance.
    private func consumeAccountRequest() {
        guard appState.openAccountSettings else { return }
        if !path.isEmpty { path = NavigationPath() }
        path.append(Route.account)
        appState.openAccountSettings = false
    }

    /// The handle in force right now: the server's answer if we have it, else
    /// the one this profile was created with. A handle the server *refused*
    /// counts as neither — showing it here would claim an identity this device
    /// does not own.
    private var handle: String? {
        if appState.usernameRejected != nil { return nil }
        return profileManager?.currentProfile?.username
    }

    /// Who you currently are, and, where `Deployment.profileSwitching` is on, a
    /// one-tap way to switch profile.
    private var profileHeader: some View {
        VStack(spacing: 14) {
            HQAvatar(name: handle ?? "?", size: 68, glow: HQColor.purple)

            VStack(spacing: 4) {
                Text(handle.map { "@\($0)" } ?? "no profile")
                    .font(HQFont.ui(21, weight: .bold))
                    .foregroundColor(HQColor.textPrimary)

                // Labelled, so the eight hex characters read as a fingerprint.
                if let id = profileManager?.currentProfile?.peerID, !id.isEmpty {
                    Text("key \(HQFingerprint.short(clientID: id))")
                        .font(HQFont.mono(13.5))
                        .foregroundColor(HQColor.textSecond)
                        .accessibilityLabel("key fingerprint \(HQFingerprint.short(clientID: id))")
                }
            }

            #if os(iOS)
            if Deployment.profileSwitching {
                Button {
                    appState.showingProfileSwitcher = true
                } label: {
                    HStack(spacing: 9) {
                        Image(systemName: "person.2.fill").accessibilityHidden(true)
                        Text("switch profile")
                    }
                }
                .buttonStyle(HQSecondaryButtonStyle())
                .accessibilityLabel("switch profile")
            }
            #endif
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 4)
        .hqCard(padding: 16, accent: HQColor.purple)
    }

    /// What this app deliberately does *not* do, and the one thing it sends
    /// only when asked. Read receipts and typing indicators are a product
    /// decision here, not an unfinished feature — but an absence that isn't
    /// stated reads as a gap, so it is stated.
    private var privacyGroup: some View {
        HQGroup(title: "privacy", tint: HQColor.purpleLight) {
            VStack(alignment: .leading, spacing: 10) {
                Text("what we don't send")
                    .font(HQFont.ui(16, weight: .semibold))
                    .foregroundColor(HQColor.textPrimary)
                ForEach(["no read receipts: nobody is told when you open a message",
                         "no typing indicators",
                         "no last-seen: presence is shown only to your contacts, only while you're connected"],
                        id: \.self) { line in
                    HStack(alignment: .top, spacing: 10) {
                        Image(systemName: "xmark")
                            .font(.system(size: 11, weight: .heavy))
                            .foregroundColor(HQColor.purpleLight)
                            .padding(.top, 4)
                            .accessibilityHidden(true)
                        Text(line)
                            .font(HQFont.ui(14))
                            .foregroundColor(HQColor.textOnCard)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(14)

            // Crash reports are off until the user turns them on here; turning
            // them off again deletes whatever was not sent (Observability.setEnabled).
            if Observability.isAvailable {
                HQRowDivider()
                HQSwitchRow(title: "send crash reports",
                            subtitle: "off unless you turn it on. after a crash, the next launch sends Sentry the crash, "
                                + "the app and OS version and the device model: never messages, contacts, usernames or ids. "
                                + "turning this off deletes any report not yet sent.",
                            tint: HQColor.purpleLight,
                            isOn: Binding(
                                get: { crashReportsOn },
                                set: { on in
                                    crashReportsOn = on
                                    Observability.setEnabled(on)
                                }
                            ))
            }
        }
    }
}

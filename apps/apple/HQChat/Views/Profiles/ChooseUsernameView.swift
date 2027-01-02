import SwiftUI

/// The active profile holds no username: the one asked for was not available,
/// or the profile is from before a username was required. One is claimed here
/// before anything else shows.
struct ChooseUsernameView: View {
    @EnvironmentObject var appState: AppState
    @State private var username = ""
    @State private var claiming = false
    /// What the server answered to the last claim, in words.
    @State private var failure: String?
    @State private var askingReset = false
    @Environment(\.modelContext) private var modelContext

    private var rejection: String? {
        username.isEmpty ? nil : UsernameRule.rejectionReason(username)
    }

    private var canClaim: Bool { !claiming && UsernameRule.isValid(username) }

    private var title: String {
        appState.usernameRejected.map { "@\($0) isn't available" } ?? "choose a username"
    }

    var body: some View {
        VStack(spacing: 0) {
            ConnectionBanner(appState: appState)

            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    HQLogoMark(size: 48).padding(.bottom, 18)
                    Text(title)
                        .font(HQFont.ui(22, weight: .bold))
                        .foregroundColor(HQColor.textPrimary)
                        .fixedSize(horizontal: false, vertical: true)
                    Text("Everyone on frncaa has a username: it's how people find and add you. Pick one to continue.")
                        .font(HQFont.ui(15))
                        .foregroundColor(HQColor.textSecond)
                        .fixedSize(horizontal: false, vertical: true)
                        .padding(.top, 8).padding(.bottom, 22)

                    HQFieldLabel(text: "username", tint: HQColor.textSecond).padding(.bottom, 9)
                    HQTextField(placeholder: "handle", text: $username, monospaced: true, prefix: "@", ascii: true)
                        .onChange(of: username) { _, newValue in
                            // The same alphabet the server accepts: nothing else can be typed or pasted in.
                            let clean = UsernameRule.sanitized(newValue)
                            if clean != newValue { username = clean }
                            failure = nil
                        }
                        .onSubmit { claim() }
                    Text(failure ?? rejection ?? UsernameRule.hint)
                        .font(HQFont.mono(13))
                        .foregroundColor(failure != nil ? HQColor.danger : rejection != nil ? HQColor.warning : HQColor.textMuted)
                        .fixedSize(horizontal: false, vertical: true)
                        .padding(.top, 9).padding(.horizontal, 2)
                    if appState.connectionStatus != .authenticated { wayOut }
                }
                .frame(maxWidth: 520, alignment: .leading)
                .frame(maxWidth: .infinity)
                .padding(.horizontal, HQMetric.gutter)
                .padding(.top, 28)
            }

            Button(claiming ? "claiming…" : "claim username") { claim() }
                .buttonStyle(HQPrimaryButtonStyle())
                .disabled(!canClaim)
                .accessibilityIdentifier("claim-username")
                .frame(maxWidth: 520)
                .padding(.horizontal, HQMetric.gutter)
                .padding(.top, 10)
                .padding(.bottom, 12)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .hqScreenBackground()
        .hqResetAlert($askingReset) {
            Task {
                await appState.disconnectSession()
                _ = DataResetService.resetAllData(modelContext: modelContext, profileManager: appState.profileManager)
                appState.hasActiveProfile = false
            }
        }
    }

    /// No name can be claimed without the server: what is waited for, and the
    /// way out for someone who would rather start again.
    private var wayOut: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("A username is given by the server, which can't be reached right now. This screen goes on by itself once it can.")
                .font(HQFont.ui(14))
                .foregroundColor(HQColor.textMuted)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityIdentifier("username-waits")
            if appState.connectionStatus.canReconnect {
                Button("reconnect") { Task { await appState.connectToServer(force: true) } }
                    .buttonStyle(HQSecondaryButtonStyle())
            }
            Button("reset all data on this device") { askingReset = true }
                .buttonStyle(HQDangerButtonStyle())
        }
        .padding(.top, 28)
    }

    private func claim() {
        guard canClaim else { return }
        let name = UsernameRule.normalized(username)
        claiming = true
        failure = nil
        Task {
            do {
                try await appState.chooseUsername(name)
            } catch {
                failure = AppError.from(error).userMessage
            }
            claiming = false
        }
    }
}

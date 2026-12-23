import SwiftUI
import SwiftData

/// The root: profile selection until a profile is active, then the app.
struct ContentView: View {
    @EnvironmentObject var appState: AppState
    /// `HQFont` scales through `UIFontMetrics`, which SwiftUI does not observe,
    /// so the root is keyed on the text size to rebuild when it changes.
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    var body: some View {
        Group {
            if !appState.hasActiveProfile {
                if let profileManager = appState.profileManager {
                    ProfileSelectionView(profileManager: profileManager)
                        .onChange(of: profileManager.currentProfile) { _, newProfile in
                            guard newProfile != nil else { return }
                            appState.hasActiveProfile = true
                            Task { await appState.initialize() }
                        }
                } else {
                    LoadingView(message: "Initializing profiles...")
                }
            } else if appState.updateRequired {
                UpdateRequiredView()
            } else if case .running = appState.migration {
                LoadingView(message: "making your new identity…")
            } else if case let .legacy(kind) = appState.migration {
                RenewIdentityView(keepsHistory: kind == .core)
            } else if appState.usernameNeeded, appState.chat != nil {
                // A username is required: nothing else shows until the server has given one.
                ChooseUsernameView()
            } else if let chat = appState.chat {
                // The app shows while signing in; banners carry the connection state.
                MainAppView(profileManager: appState.profileManager)
                    .environmentObject(chat)
            } else {
                LoadingView(message: "Initializing...")
                    .onAppear { Task { await appState.initialize() } }
            }
        }
        // Errors that arrive with no owning screen.
        .hqError($appState.lastError)
        .id(dynamicTypeSize)
        .onAppear { Task { await appState.initialize() } }
        // Dark-first: system surfaces (lists, sheets, bars) match the themed screens.
        .preferredColorScheme(.dark)
        .tint(HQColor.green)
    }
}

/// This profile's identity predates HQC v5.1, whose keys are incompatible
/// with every earlier one: it can never sign in again. Says what renewing it
/// does, and does it only when asked.
private struct RenewIdentityView: View {
    @EnvironmentObject var appState: AppState
    /// A core profile keeps its conversations, read-only; a 3.1.1 one cannot.
    let keepsHistory: Bool

    var body: some View {
        VStack(spacing: 18) {
            HQLogoMark(size: 48)
            Text("hqchat's encryption was upgraded")
                .font(HQFont.ui(19, weight: .semibold))
                .foregroundColor(HQColor.textPrimary)
                .multilineTextAlignment(.center)
            Text(explanation)
                .font(HQFont.ui(15))
                .foregroundColor(HQColor.textSecond)
                .multilineTextAlignment(.center)
                .padding(.horizontal, 32)
            Button("make my new identity") { Task { await appState.renewIdentity() } }
                .buttonStyle(HQPrimaryButtonStyle())
                .frame(maxWidth: 300)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .hqScreenBackground()
    }

    private var explanation: String {
        let history = keepsHistory
            ? "Your conversations stay on this device, read-only."
            : "Messages from before the upgrade cannot be opened and are deleted."
        return "This profile's keys come from the previous version of HQC, which the new one cannot use. "
            + "A new identity is made for it, and your username is claimed again. "
            + history + " Your friends need to add you again."
    }
}

/// The server speaks a newer HQC than this build: nothing works until the
/// app is updated.
private struct UpdateRequiredView: View {
    var body: some View {
        VStack(spacing: 18) {
            HQLogoMark(size: 48)
            Text("update hqchat")
                .font(HQFont.ui(19, weight: .semibold))
                .foregroundColor(HQColor.textPrimary)
            Text("The server uses a newer version of HQChat's encryption. Update the app to sign in again.")
                .font(HQFont.ui(15))
                .foregroundColor(HQColor.textSecond)
                .multilineTextAlignment(.center)
                .padding(.horizontal, 32)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .hqScreenBackground()
    }
}

#Preview {
    ContentView()
        .environmentObject(AppState())
}

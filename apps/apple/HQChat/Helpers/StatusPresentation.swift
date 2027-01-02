// Shared banner / empty-state / error presentation.
//
// Before this existed each view carried its own `@State errorMessage` plus a
// copy-pasted `.alert("Error", ...)`, the two payment banners were styled
// differently from each other, and the empty states were duplicated inline.
// Everything user-facing about status now comes from here.

import SwiftUI

// MARK: - Banner

/// A full-width status strip. Sits above content rather than covering it, so a
/// degraded connection is visible without blocking the app.
struct HQBanner: View {
    enum Kind {
        case offline
        case reconnecting
        case warning
        case error

        var tint: Color {
            switch self {
            case .offline: return HQColor.textSecond
            case .reconnecting: return HQColor.warning
            case .warning: return HQColor.warning
            case .error: return HQColor.danger
            }
        }

        var icon: String {
            switch self {
            case .offline: return "wifi.slash"
            case .reconnecting: return "arrow.triangle.2.circlepath"
            case .warning: return "exclamationmark.triangle.fill"
            case .error: return "exclamationmark.octagon.fill"
            }
        }

        /// Only the reconnecting state pulses — a static warning that blinks
        /// reads as an emergency.
        var pulses: Bool {
            if case .reconnecting = self { return true }
            return false
        }
    }

    let kind: Kind
    let text: String
    var actionTitle: String?
    var action: (() -> Void)?

    var body: some View {
        HStack(spacing: 10) {
            Image(systemName: kind.icon)
                .accessibilityHidden(true)
                .font(.system(size: 15, weight: .bold))
                .foregroundColor(kind.tint)
                .modifier(BlinkModifier(active: kind.pulses))

            Text(text)
                .font(HQFont.ui(14, weight: .medium))
                .foregroundColor(HQColor.textPrimary)
                .fixedSize(horizontal: false, vertical: true)

            Spacer(minLength: 8)

            // A key, not a coloured word: the banner's verb is the way out of
            // the condition it reports.
            if let actionTitle, let action {
                Button(actionTitle, action: action)
                    .buttonStyle(HQCompactButtonStyle(look: .accent(kind.tint)))
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, actionTitle == nil ? 11 : 5)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(kind.tint.opacity(0.14))
        .background(HQColor.surface)
        .overlay(alignment: .bottom) {
            Rectangle().fill(kind.tint.opacity(0.45)).frame(height: 1)
        }
        .transition(.move(edge: .top).combined(with: .opacity))
    }
}

// MARK: - Working

/// What a row shows in place of its actions while one of them waits for the
/// server's answer.
struct HQWorking: View {
    var text = "working…"

    var body: some View {
        Text(text)
            .font(HQFont.mono(12, weight: .medium))
            .foregroundColor(HQColor.textMuted)
            .frame(minHeight: HQMetric.compact)
            .accessibilityIdentifier("working")
    }
}

// MARK: - Empty state

/// The "nothing here yet" screen, anchored on the app mark. Replaces four
/// hand-rolled variants, two of which ignored the theme entirely.
struct HQEmptyState: View {
    var title: String
    var message: String
    /// Shown instead of `HQLogoMark` when set — for narrower contexts like
    /// "no search results", where the full mark is too heavy.
    var systemImage: String?
    var actionTitle: String?
    var action: (() -> Void)?

    var body: some View {
        VStack(spacing: 14) {
            if let systemImage {
                Image(systemName: systemImage)
                    .accessibilityHidden(true)
                    .font(.system(size: 32, weight: .light))
                    .foregroundColor(HQColor.textSecond)
            } else {
                HQLogoMark(size: 54)
                    .opacity(0.55)
            }

            VStack(spacing: 5) {
                Text(title)
                    .font(HQFont.ui(18, weight: .semibold))
                    .foregroundColor(HQColor.textPrimary)
                    .multilineTextAlignment(.center)

                Text(message)
                    .font(HQFont.ui(15))
                    .foregroundColor(HQColor.textSecond)
                    .multilineTextAlignment(.center)
                    .fixedSize(horizontal: false, vertical: true)
            }

            if let actionTitle, let action {
                Button(actionTitle, action: action)
                    .buttonStyle(HQPrimaryButtonStyle())
                    .padding(.top, 6)
                    .frame(maxWidth: 280)
            }
        }
        .padding(.horizontal, 32)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

// MARK: - Error alert

/// Presents an `AppError` as an alert, with a retry button when retrying could
/// plausibly help. Use instead of a per-view `.alert("Error", ...)`.
struct HQErrorAlert: ViewModifier {
    @Binding var error: AppError?
    var onRetry: (() -> Void)?

    func body(content: Content) -> some View {
        content.alert(
            error?.title ?? "Something went wrong",
            isPresented: Binding(
                get: { error != nil },
                set: { if !$0 { error = nil } }
            ),
            presenting: error
        ) { presented in
            if presented.isRetryable, let onRetry {
                Button("Try again") {
                    error = nil
                    onRetry()
                }
                Button("Dismiss", role: .cancel) { error = nil }
            } else {
                Button("OK", role: .cancel) { error = nil }
            }
        } message: { presented in
            Text(presented.userMessage)
        }
    }
}

extension View {
    /// Standard error presentation. `onRetry` is offered only for errors where
    /// retrying makes sense (see `AppError.isRetryable`).
    func hqError(_ error: Binding<AppError?>, onRetry: (() -> Void)? = nil) -> some View {
        modifier(HQErrorAlert(error: error, onRetry: onRetry))
    }
}

// MARK: - Reset

extension View {
    /// The question before every profile on this device goes, the same
    /// wherever it is asked.
    ///
    /// `alert`, not `confirmationDialog`: on iOS 26 the dialog's cancel action
    /// never reaches the view hierarchy, so the only way out of an
    /// irreversible prompt was tapping the dimmed area behind it. An alert
    /// renders both buttons, and backing out stays a deliberate choice.
    func hqResetAlert(_ asking: Binding<Bool>, reset: @escaping () -> Void) -> some View {
        alert("Reset all data on this device?", isPresented: asking) {
            Button("Cancel", role: .cancel) {}
            Button("Reset", role: .destructive, action: reset)
        } message: {
            Text("Every profile, key, contact and message on this device is deleted. Your accounts stay on the server, but without their keys they can't be used again. To remove an account, delete it instead.")
        }
    }
}

// MARK: - App-wide status banners

/// Status that is true of the whole session, wherever the user is. Rendered
/// once at the root beside `ConnectionBanner`, so both platform shells show it.
struct AppStatusBanners: View {
    @ObservedObject var appState: AppState

    var body: some View {
        if let announcement = appState.announcement {
            AnnouncementBanner(announcement: announcement, dismiss: { appState.dismissAnnouncement() })
        }
    }
}

/// The keys are locked and the unlock was refused or failed: says why the
/// lists are empty, with the way out.
struct LockedBanner: View {
    @ObservedObject var chat: ChatStore

    var body: some View {
        if chat.isLocked {
            HQBanner(kind: .warning,
                     text: chat.unlockFailed ? "locked: your keys couldn't be opened" : "locked: unlock to read your messages",
                     actionTitle: "unlock",
                     action: { Task { await chat.unlock(retry: true) } })
                .accessibilityIdentifier("locked-notice")
        }
    }
}

/// The team's announcement (the site's feed), in full, until dismissed. Plain
/// text only: nothing in it is a link or markup.
struct AnnouncementBanner: View {
    let announcement: Announcement
    let dismiss: () -> Void

    var body: some View {
        HStack(alignment: .top, spacing: 10) {
            Image(systemName: "megaphone.fill")
                .accessibilityHidden(true)
                .font(.system(size: 15, weight: .bold))
                .foregroundColor(HQColor.green)
                .padding(.top, 13)

            Text(verbatim: announcement.text)
                .font(HQFont.ui(14, weight: .medium))
                .foregroundColor(HQColor.textPrimary)
                .fixedSize(horizontal: false, vertical: true)
                .textSelection(.enabled)
                .padding(.vertical, 12)

            Spacer(minLength: 8)

            Button("ok", action: dismiss)
                .buttonStyle(HQCompactButtonStyle(look: .accent(HQColor.green)))
                .accessibilityLabel("dismiss the announcement")
        }
        .padding(.horizontal, 14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(HQColor.green.opacity(0.14))
        .background(HQColor.surface)
        .overlay(alignment: .bottom) {
            Rectangle().fill(HQColor.green.opacity(0.45)).frame(height: 1)
        }
        .transition(.move(edge: .top).combined(with: .opacity))
    }
}

// MARK: - Connection banner

/// Maps `AppState.connectionStatus` onto a banner, or nothing when the
/// connection is healthy. Added once, high in the view tree, so both platforms
/// get it — they previously surfaced connection state through entirely
/// different toolbar glyphs and no banner at all.
struct ConnectionBanner: View {
    @ObservedObject var appState: AppState

    var body: some View {
        Group {
            switch appState.connectionStatus {
            case .offline:
                HQBanner(
                    kind: .offline,
                    text: "You're offline. Messages will send when you're back."
                )
            case .connecting where appState.isReconnecting:
                HQBanner(kind: .reconnecting, text: "Reconnecting…")
            case .error(let message):
                HQBanner(
                    kind: .error,
                    text: message.components(separatedBy: "\n\n").first ?? message,
                    actionTitle: "retry",
                    action: {
                        Task { await appState.connectToServer(force: true) }
                    }
                )
            case .makingKeys, .disconnected, .connecting, .connected, .authenticated:
                EmptyView()
            }
        }
        .animation(.easeInOut(duration: 0.2), value: appState.isReconnecting)
    }
}

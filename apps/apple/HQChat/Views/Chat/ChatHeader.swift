import HQChatCore
import SwiftUI

/// The notices above a conversation: a clock off by more than an hour, an
/// unverified key, a vanished identity, a block.
struct ChatBanners: View {
    let friend: Contact
    let isEmpty: Bool
    let onVerify: () -> Void
    var resetRequested = false
    var onReviewReset: () -> Void = {}
    var clockSkew = false

    var body: some View {
        if clockSkew {
            HQBanner(
                kind: .warning,
                text: "check this device's clock — @\(friend.username)'s keys for this week don't match it, "
                    + "so nothing could be sent. Set it to automatic, then try again."
            )
        }
        if resetRequested {
            HQBanner(
                kind: .warning,
                text: "@\(friend.username) asks to reset your secure session",
                actionTitle: "review",
                action: onReviewReset
            )
        }
        // An empty conversation is the moment to compare safety numbers.
        if friend.hasSession, !friend.isKeyVerified, !friend.isVanished, isEmpty {
            HQBanner(
                kind: .warning,
                text: "verify \(friend.username)'s safety number to be sure it's them",
                actionTitle: "verify",
                action: onVerify
            )
        }
        if friend.isVanished {
            HQBanner(
                kind: .warning,
                text: "this identity is gone — @\(friend.username) now uses a different key",
                actionTitle: "what happened",
                action: onVerify
            )
        }
        if friend.isBlocked {
            HQBanner(kind: .warning, text: "you blocked @\(friend.username) — they can't reach you")
        }
    }
}

/// The conversation's top bar: back, the contact (which opens that contact's
/// screen, where verification, media and blocking live), search, and on macOS
/// the profile switcher.
struct ChatHeader: View {
    let friend: Contact
    let profileManager: ProfileManager?
    @Binding var isSearching: Bool
    /// Opens the contact's screen.
    let onContact: () -> Void
    let onError: (AppError) -> Void

    @Environment(\.dismiss) private var dismiss
    @EnvironmentObject private var appState: AppState
    @State private var showingProfileSelector = false

    var body: some View {
        // One smooth bar, no boxes: the bar is the surface, and its controls are
        // bright glyphs on it, each 44 pt to hit. Three caps in a row read as a
        // row of boxes.
        HStack(spacing: 2) {
            #if os(iOS)
            // The navigation and tab bars are hidden; this is the way back.
            HQIconButton(systemName: "chevron.left", label: "back to chats",
                         tint: HQColor.green, bare: true) { dismiss() }
            #endif

            // Name and status open this person's screen (verify, photos and
            // videos, block, report); the settings glyph after them says so,
            // and does the same.
            Button(action: onContact) {
                HStack(spacing: 10) {
                    HQAvatar(name: friend.username, size: 38, glow: HQColor.purple,
                             isOnline: friend.isOnline, flat: true)
                    VStack(alignment: .leading, spacing: 1) {
                        HStack(spacing: 6) {
                            Text(friend.username)
                                .font(HQFont.ui(17, weight: .semibold))
                                .foregroundColor(HQColor.textPrimary)
                                .lineLimit(1)
                                .minimumScaleFactor(0.8)
                            if Deployment.isHelper(friend.peerID) {
                                HelperAIMark()
                            }
                        }
                        // The avatar carries the presence dot here.
                        SessionStatus(friend: friend, showsDot: false)
                    }
                    Spacer(minLength: 0)
                }
                .frame(minHeight: HQMetric.tap)
                .contentShape(Rectangle())
            }
            .buttonStyle(HQPressStyle())
            .layoutPriority(1)
            .accessibilityIdentifier("contact-detail")
            .accessibilityLabel("\(friend.username), \(SessionStatus.spoken(friend))")
            .accessibilityHint("opens this contact: verification, photos and videos, block, report")

            // Green, like the way back: the two glyphs that lead somewhere. Search
            // stays white.
            HQIconButton(systemName: "slider.horizontal.3", label: "contact settings",
                         tint: HQColor.green, bare: true, action: onContact)

            HQIconButton(systemName: isSearching ? "xmark" : "magnifyingglass",
                         label: isSearching ? "close search" : "search this conversation",
                         bare: true) {
                withAnimation { isSearching.toggle() }
            }

            #if os(macOS)
            if Deployment.profileSwitching, let profileManager, !profileManager.profiles.isEmpty {
                ProfileSwitchMenu(profileManager: profileManager,
                                  onManage: { showingProfileSelector = true },
                                  onError: onError)
            }
            #endif
        }
        // A bare glyph is centred in its 44 pt, so the bar's own inset is small:
        // the glyphs' ink, not their hit areas, lands on the gutter.
        #if os(iOS)
        .padding(.horizontal, 3)
        #else
        .padding(.leading, HQMetric.gutter)
        .padding(.trailing, 3)
        #endif
        .padding(.vertical, 6)
        .background(HQColor.screen.opacity(0.7))
        .overlay(Rectangle().fill(HQColor.hairline).frame(height: 1), alignment: .bottom)
        .sheet(isPresented: $showingProfileSelector) {
            if let profileManager {
                ProfileSelectionView(profileManager: profileManager)
                    .environmentObject(appState)
            }
        }
    }
}

/// Online state and whether the contact's key is verified, as one line.
struct SessionStatus: View {
    let friend: Contact
    /// The lit presence dot before the words; off where an avatar already shows it.
    var showsDot = true

    /// The line, as words: `live · e2e · verified`.
    static func text(_ friend: Contact) -> String {
        if friend.isVanished { return "identity gone" }
        if friend.isBlocked { return "blocked" }
        guard friend.hasSession else {
            // Every message is encrypted; an unopened session opens on the first send.
            return friend.isReadyButUnopened ? "e2e · on first message" : "e2e · reconnecting"
        }
        return "\(friend.isOnline ? "live" : "offline") · e2e · \(friend.isKeyVerified ? "verified" : "not verified")"
    }

    /// The same, for VoiceOver.
    static func spoken(_ friend: Contact) -> String {
        if friend.isVanished { return "this identity no longer exists" }
        if friend.isBlocked { return "blocked" }
        guard friend.hasSession else {
            return friend.isReadyButUnopened
                ? "encryption starts with your first message"
                : "reconnecting the encrypted session"
        }
        return "\(friend.isOnline ? "online" : "offline"), encrypted, "
            + (friend.isKeyVerified ? "key verified" : "key not verified")
    }

    /// Never green when unverified: an unverified contact must not look reassuring.
    static func tint(_ friend: Contact) -> Color {
        if friend.isVanished || friend.isBlocked { return HQColor.warning }
        guard friend.hasSession else { return HQColor.textSecond }
        return friend.isKeyVerified ? HQColor.green : HQColor.warning
    }

    var body: some View {
        HStack(spacing: 5) {
            if showsDot {
                Circle()
                    .fill(friend.isOnline ? HQColor.green : HQColor.textDim)
                    .frame(width: 7, height: 7)
                    .shadow(color: (friend.isOnline ? HQColor.green : .clear).opacity(0.9), radius: 4)
            }
            Text(Self.text(friend))
                .font(HQFont.mono(12, weight: .medium))
                .lineLimit(1)
                .minimumScaleFactor(0.85)
                .foregroundColor(Self.tint(friend))
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Self.spoken(friend))
    }
}

#if os(macOS)
/// Switches the active profile from inside a conversation; ContentView reconnects on change.
private struct ProfileSwitchMenu: View {
    @ObservedObject var profileManager: ProfileManager
    let onManage: () -> Void
    let onError: (AppError) -> Void

    var body: some View {
        Menu {
            ForEach(profileManager.profiles) { profile in
                Button {
                    do {
                        try profileManager.switchToProfile(profile)
                    } catch {
                        onError(.from(error))
                    }
                } label: {
                    HStack {
                        Text("@\(profile.username)")
                        if profile.id == profileManager.currentProfile?.id {
                            Image(systemName: "checkmark")
                        }
                    }
                }
            }
            Divider()
            Button(action: onManage) {
                Label("Manage Profiles", systemImage: "person.2")
            }
        } label: {
            HStack(spacing: 6) {
                Image(systemName: "person.circle.fill").font(.title3)
                if let currentProfile = profileManager.currentProfile {
                    Text("@\(currentProfile.username)").font(.caption).fontWeight(.medium)
                }
                Image(systemName: "chevron.down").font(.caption2)
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 4)
            .background(Color.controlBackground.opacity(0.5))
            .clipShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
}
#endif

/// Filters the transcript as you type.
struct ChatSearchBar: View {
    @Binding var text: String

    var body: some View {
        HQSearchField(placeholder: "search this conversation…", text: $text)
            .padding(.horizontal)
            .padding(.vertical, 6)
            .transition(.move(edge: .top).combined(with: .opacity))
    }
}

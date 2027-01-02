// The technical detail, moved off the settings root: what's actually
// protected, and by what.

import SwiftUI

struct SecuritySettingsView: View {
    @EnvironmentObject var appState: AppState
    @Environment(\.dismiss) private var dismiss
    @AppStorage(MediaService.neverShowKey) private var neverShowSensitive = false

    /// Which gate the active profile's keys carry, read back from the tier marker.
    private var tier: KeyProtectionTier {
        guard let id = appState.profileManager?.currentProfile?.id else {
            return .biometryCurrentSet
        }
        return KeyProtectionTier.stored(for: id.uuidString)
    }

    var body: some View {
        VStack(spacing: 0) {
            #if os(iOS)
            HQSubScreenHeader(path: "settings/security") { dismiss() }
            #endif
            ScrollView {
                VStack(spacing: 24) {
                    protectionCard
                    mediaCard
                }
                .padding(HQMetric.gutter)
            }
        }
        .background(HQScreenBackground())
        #if os(iOS)
        .toolbar(.hidden, for: .navigationBar)
        .hqSwipeNavigation(onBack: { dismiss() })
        #else
        .navigationTitle("Security")
        .inlineNavTitle()
        #endif
    }

    private var protectionCard: some View {
        VStack(alignment: .leading, spacing: 16) {
            HQFieldLabel(text: "what's protected", tint: HQColor.green)

            protectionRow(icon: "key.fill",
                          title: "identity key",
                          detail: "Sealed to this device's Secure Enclave key · \(tier.detail). "
                            + "Opened once per session, forgotten when the app goes to the background.",
                          ok: !tier.isReduced)
            if tier.isReduced {
                protectionRow(icon: "exclamationmark.triangle.fill",
                              title: "Reduced protection",
                              detail: "This profile uses quick unlock: one authentication per launch, then its key is held in memory. Anyone who can unlock this device can open the identity and read its messages, and it is not bound to the current \(DeviceAuthCapability.biometryName) enrolment. Fixed at creation — enrolling it now does not upgrade this profile, only a new one.",
                              ok: false)
            }
            protectionRow(icon: "key.horizontal.fill",
                          title: "session keys",
                          detail: "Sealed on this device, never in a backup",
                          ok: true)
            protectionRow(icon: "lock.fill",
                          title: "messages in transit",
                          detail: "HQC + AES-256-GCM, end-to-end",
                          ok: true)
            protectionRow(icon: "externaldrive.fill",
                          title: "messages at rest",
                          detail: "Sealed with a per-profile key only the Secure Enclave opens",
                          ok: true)
        }
        .padding(16)
        .hqCard(accent: HQColor.green)
    }

    private var mediaCard: some View {
        HQGroup(title: "photos and videos", tint: HQColor.purpleLight) {
            HQSwitchRow(title: "never show flagged media",
                        subtitle: "a check on this device blurs photos and videos it rates sensitive. on, they stay blurred, with no \"show anyway\". the check tells no one.",
                        tint: HQColor.purpleLight,
                        isOn: $neverShowSensitive)
                .accessibilityIdentifier("never-show-sensitive")
            HQRowDivider()
            protectionRow(icon: "shippingbox.fill",
                          title: "files from others",
                          detail: "Opened only in a sandbox with its own memory and a time limit, after you allow photos or videos from that contact",
                          ok: true)
                .padding(14)
        }
    }

    private func protectionRow(icon: String, title: String, detail: String, ok: Bool) -> some View {
        HStack(alignment: .top, spacing: 12) {
            Image(systemName: icon)
                .font(.system(size: 17))
                .foregroundColor(ok ? HQColor.green : HQColor.warning)
                .frame(width: 26)
                .padding(.top, 2)
                .accessibilityHidden(true)

            VStack(alignment: .leading, spacing: 3) {
                Text(title)
                    .font(HQFont.ui(16, weight: .semibold))
                    .foregroundColor(HQColor.textPrimary)
                Text(detail)
                    .font(HQFont.ui(13.5))
                    .foregroundColor(HQColor.textMuted)
                    .fixedSize(horizontal: false, vertical: true)
            }

            Spacer(minLength: 4)

            Image(systemName: ok ? "checkmark.circle.fill" : "exclamationmark.triangle.fill")
                .font(.system(size: 17))
                .foregroundColor(ok ? HQColor.green : HQColor.warning)
                .padding(.top, 2)
                .accessibilityLabel(ok ? "protected" : "reduced")
        }
        .accessibilityElement(children: .combine)
    }
}

import SwiftUI

/// The first-run welcome shown when no profile exists yet.
struct WelcomeHero: View {
    var body: some View {
        VStack(spacing: 22) {
            HQLogoMark(size: 72)

            VStack(spacing: 8) {
                HQWordmark(size: 34)
                Text("private, post-quantum messaging")
                    .font(HQFont.mono(13, weight: .semibold))
                    .tracking(1.5)
                    .foregroundColor(HQColor.textSecond)
            }

            VStack(spacing: 16) {
                Feature(icon: "lock.fill", title: "end-to-end encrypted",
                        subtitle: "HQC + AES-256 on every message", tint: HQColor.green)
                Feature(icon: "key.fill", title: "keys stay on your device",
                        subtitle: "secured by the Secure Enclave & Keychain", tint: HQColor.purpleLight)
                if Deployment.profileSwitching {
                    Feature(icon: "person.2.fill", title: "multiple identities",
                            subtitle: "separate profiles, each with its own keys", tint: HQColor.green)
                }
            }
            .hqCard(padding: 16)
            .padding(.top, 6)

        }
        .padding(.top, 32)
        .padding(.horizontal, 4)
    }
}

private struct Feature: View {
    let icon: String
    let title: String
    let subtitle: String
    let tint: Color

    var body: some View {
        HStack(spacing: 14) {
            HQIconTile(systemName: icon, tint: tint, size: 42)
            VStack(alignment: .leading, spacing: 2) {
                Text(title).font(HQFont.ui(17, weight: .bold)).foregroundColor(HQColor.textPrimary)
                Text(subtitle).font(HQFont.ui(14)).foregroundColor(HQColor.textSecond)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 0)
        }
        .accessibilityElement(children: .combine)
    }
}

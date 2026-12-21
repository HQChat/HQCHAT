// Out-of-band key verification (the trust anchor for self-hosting).
//
// A contact's key arrives from the server, so the server could try to MITM the
// "E2E" by handing each side its own. Two things stop it, and they answer
// different questions:
//
//   * the CLIENT ID is a commitment to the key — `id = sha256(hex(pk))` — so a
//     key that does not hash to the id we hold is refused before it is ever
//     pinned. That closes substitution completely, but only relative to the id:
//     it proves "this is the key that id names", not "that id is your friend".
//   * the SAFETY NUMBER, here, answers the second question. It is a
//     deterministic fingerprint of both public keys, compared in person or over
//     another trusted channel (and over a QR for convenience).
//
// So this screen is what TOFU still rests on, and it is now the only thing that
// does — everything downstream of "trust the id you were first given" is
// arithmetic.
//
// ⚠️ It hashes the raw KEY BYTES, and must keep doing so. Switching it to ids
// would make it verify a name rather than key material, which is the one job it
// exists to do.

import SwiftUI
import CryptoKit
import CoreImage.CIFilterBuiltins
#if os(iOS)
import UIKit
#elseif os(macOS)
import AppKit
#endif

enum KeyVerification {
    /// A QR image of the safety number's raw digits (for quick visual compare).
    static func qrImage(for safetyNumber: String) -> Image? {
        let payload = safetyNumber.filter(\.isNumber)
        let filter = CIFilter.qrCodeGenerator()
        filter.message = Data(payload.utf8)
        filter.correctionLevel = "M"
        guard let output = filter.outputImage?.transformed(by: CGAffineTransform(scaleX: 8, y: 8)) else {
            return nil
        }
        let context = CIContext()
        guard let cg = context.createCGImage(output, from: output.extent) else { return nil }
        #if os(iOS)
        return Image(uiImage: UIImage(cgImage: cg))
        #elseif os(macOS)
        return Image(nsImage: NSImage(cgImage: cg, size: NSSize(width: 240, height: 240)))
        #else
        return nil
        #endif
    }
}

struct KeyVerificationView: View {
    let friend: Contact
    /// From the core: SHA-256 of the two identity keys, sorted, as 12 groups
    /// of 5 digits. Nil until their key is pinned.
    let safetyNumber: String?
    let onMarkVerified: () -> Void
    let onClearVerification: () -> Void
    @Environment(\.dismiss) private var dismiss

    private var safety: String? {
        friend.hasPinnedKey ? safetyNumber : nil
    }

    var body: some View {
        VStack(spacing: 0) {
            HQSubScreenHeader(path: "contacts/\(friend.username)/verify", closes: true) { dismiss() }
            ScrollView {
                VStack(spacing: 20) {
                    if friend.isVanished {
                        vanishedNotice
                    }

                    Text("Compare this safety number with **@\(friend.username)**, in person or over another channel you trust. If it is the same on both devices, nobody sits between you.")
                        .font(HQFont.ui(15))
                        .foregroundColor(HQColor.textSecond)
                        .multilineTextAlignment(.center)
                        .fixedSize(horizontal: false, vertical: true)

                    fingerprint
                    verificationControls
                }
                .padding(HQMetric.gutter)
                .padding(.bottom, 20)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .hqScreenBackground()
        .sheetSizing(minWidth: 420, minHeight: 620)
    }

    /// The safety number and its QR code, or why there is none yet; then the id.
    @ViewBuilder
    private var fingerprint: some View {
        if let safety {
            if let qr = KeyVerification.qrImage(for: safety) {
                // On white, with a quiet zone, so a camera reads it.
                qr.resizable().interpolation(.none)
                    .frame(width: 190, height: 190)
                    .padding(12)
                    .background(Color.white)
                    .accessibilityLabel("safety number as a QR code")
            }
            Text(safety)
                .font(HQFont.mono(19, weight: .medium))
                .foregroundColor(HQColor.textPrimary)
                .multilineTextAlignment(.center)
                .lineSpacing(5)
                .textSelection(.enabled)
                .frame(maxWidth: .infinity)
                .hqCard(padding: 16, accent: HQColor.green)
                .accessibilityIdentifier("safety-number")
        } else if !friend.hasPinnedKey {
            // The key is fetched after the id and verified against it before pinning.
            notice("Waiting for @\(friend.username)'s key. It arrives with the next sync, and is checked against their ID before it's used.")
        } else {
            notice("Safety number unavailable (no active identity).")
        }

        // The id is a hash of the key: safe to show, and no proof on its own.
        if !friend.peerID.isEmpty {
            HQGroup(title: "their id", footer: "the id names their key. it is safe to show, and no proof on its own.") {
                Text(friend.peerID)
                    .font(HQFont.mono(13))
                    .foregroundColor(HQColor.textOnCard)
                    .multilineTextAlignment(.leading)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(14)
            }
        }
    }

    private func notice(_ text: String) -> some View {
        Text(text)
            .font(HQFont.ui(15))
            .foregroundColor(HQColor.textOnCard)
            .multilineTextAlignment(.center)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity)
            .hqCard(padding: 16)
    }

    @ViewBuilder
    private var verificationControls: some View {
        if friend.isKeyVerified {
            HStack(spacing: 10) {
                Image(systemName: "checkmark.seal.fill").accessibilityHidden(true)
                Text("verified")
            }
            .font(HQFont.ui(17, weight: .bold))
            .foregroundColor(HQColor.green)
            .frame(maxWidth: .infinity, minHeight: HQMetric.tap)
            .hqCard(selected: true, padding: 6)

            Button("clear verification") {
                onClearVerification(); dismiss()
            }
            .buttonStyle(HQDangerButtonStyle())
        } else {
            Button {
                onMarkVerified(); dismiss()
            } label: {
                HStack(spacing: 9) {
                    Image(systemName: "checkmark.seal.fill").accessibilityHidden(true)
                    Text("the numbers match · mark as verified")
                }
            }
            .buttonStyle(HQPrimaryButtonStyle())
            .accessibilityLabel("mark as verified")
            // No number on screen means nothing was compared, so nothing can be confirmed.
            .disabled(safety == nil || friend.isVanished)
        }
    }

    /// Shown when the identity vanished. A contact's id is a hash of their key, so
    /// a new key is a new contact: this safety number says nothing about it, and
    /// the new identity must be verified on its own.
    private var vanishedNotice: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                Image(systemName: "exclamationmark.triangle.fill").accessibilityHidden(true)
                Text("this identity is gone")
            }
            .font(HQFont.ui(17, weight: .bold))
            .foregroundColor(HQColor.warning)
            Text("These messages were with an identity that no longer exists. @\(friend.username) now signs in with a different key, which makes them a separate contact — verify that one before writing to it.")
            Text("People re-key by reinstalling, resetting their account, or moving to a new device. If @\(friend.username) did none of those, someone may be using their name.")
        }
        .font(HQFont.ui(14))
        .foregroundColor(HQColor.textOnCard)
        .fixedSize(horizontal: false, vertical: true)
        .frame(maxWidth: .infinity, alignment: .leading)
        .hqCard(padding: 16, accent: HQColor.warning)
    }
}

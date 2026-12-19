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
    var onRotateKeys: () -> Void = {}
    var onResetSession: () -> Void = {}
    @Environment(\.dismiss) private var dismiss
    @State private var confirmingReset = false

    private var safety: String? {
        friend.hasPinnedKey ? safetyNumber : nil
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: 20) {
                    if friend.isVanished {
                        vanishedNotice
                    }

                    Text("Compare this safety number with **@\(friend.username)** in person or over another trusted channel. If it matches on both devices, your conversation is verified end-to-end.")
                        .font(.callout)
                        .foregroundColor(.secondary)
                        .multilineTextAlignment(.center)
                        .padding(.horizontal)

                    fingerprint
                    verificationControls
                    rotation
                    reset
                }
                .padding(.vertical)
            }
            .navigationTitle("Verify @\(friend.username)")
            .inlineNavTitle()
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Done") { dismiss() }
                }
            }
        }
        .sheetSizing()
    }

    /// The safety number and its QR code, or why there is none yet; then the id.
    @ViewBuilder
    private var fingerprint: some View {
        if let safety {
            if let qr = KeyVerification.qrImage(for: safety) {
                qr.resizable().interpolation(.none)
                    .frame(width: 200, height: 200)
            }
            Text(safety)
                .font(.system(.title3, design: .monospaced))
                .multilineTextAlignment(.center)
                .textSelection(.enabled)
                .padding()
                .frame(maxWidth: .infinity)
                .background(Color.gray.opacity(0.12))
                .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                .padding(.horizontal)
        } else if !friend.hasPinnedKey {
            // The key is fetched after the id and verified against it before pinning.
            Text("Waiting for @\(friend.username)'s key. It arrives with the next sync, and is checked against their ID before it's used.")
                .font(.callout)
                .foregroundColor(.secondary)
                .multilineTextAlignment(.center)
                .padding(.horizontal)
        } else {
            Text("Safety number unavailable (no active identity).")
                .foregroundColor(.secondary)
        }

        // The id is a hash of the key: safe to show, and no proof on its own.
        if !friend.peerID.isEmpty {
            VStack(spacing: 3) {
                Text("their ID")
                    .font(.caption2)
                    .foregroundColor(.secondary)
                Text(friend.peerID)
                    .font(.system(.caption, design: .monospaced))
                    .multilineTextAlignment(.center)
                    .textSelection(.enabled)
            }
            .padding(.horizontal)
        }
    }

    @ViewBuilder
    private var verificationControls: some View {
        if friend.isKeyVerified {
            Label("Verified", systemImage: "checkmark.seal.fill")
                .foregroundColor(.green)
            Button("Clear verification", role: .destructive) {
                onClearVerification(); dismiss()
            }
        } else {
            Button {
                onMarkVerified(); dismiss()
            } label: {
                Label("Mark as Verified", systemImage: "checkmark.seal")
                    .frame(maxWidth: .infinity)
            }
            .buttonStyle(.borderedProminent)
            .controlSize(.large)
            .padding(.horizontal)
            .disabled(!friend.hasPinnedKey || friend.isVanished)
        }
    }

    /// A live session ratchets from its first message; this asks for a step
    /// at the next turn (the core never steps twice in a row: two steps that
    /// cross would fork the session).
    @ViewBuilder
    private var rotation: some View {
        if friend.hasSession, !friend.isVanished {
            Divider().padding(.horizontal)
            Text("Forward secrecy active")
                .font(.footnote)
                .foregroundColor(.secondary)
            Button {
                onRotateKeys(); dismiss()
            } label: {
                Label("Rotate keys", systemImage: "arrow.triangle.2.circlepath")
                    .frame(maxWidth: .infinity)
            }
            .buttonStyle(.bordered)
            .controlSize(.large)
            .padding(.horizontal)
            Text("New keys with your next message, or with the one after their reply.")
                .font(.footnote)
                .foregroundColor(.secondary)
                .multilineTextAlignment(.center)
                .padding(.horizontal)
        }
    }

    /// For a conversation that stopped delivering: a new session, which the
    /// friend must accept on their side.
    @ViewBuilder
    private var reset: some View {
        if friend.hasSession, !friend.isVanished {
            Button(role: .destructive) {
                confirmingReset = true
            } label: {
                Label("Reset secure session", systemImage: "arrow.counterclockwise")
                    .frame(maxWidth: .infinity)
            }
            .buttonStyle(.bordered)
            .controlSize(.large)
            .padding(.horizontal)
            .confirmationDialog(
                "Reset the secure session with @\(friend.username)?",
                isPresented: $confirmingReset,
                titleVisibility: .visible
            ) {
                Button("Reset", role: .destructive) {
                    onResetSession(); dismiss()
                }
                Button("Cancel", role: .cancel) {}
            } message: {
                Text("Only if messages stopped arriving. @\(friend.username) is asked to accept, and your messages they never received go again on the new session.")
            }
            Text("If messages stopped arriving between you.")
                .font(.footnote)
                .foregroundColor(.secondary)
                .multilineTextAlignment(.center)
                .padding(.horizontal)
        }
    }

    /// Shown when the identity vanished. A contact's id is a hash of their key, so
    /// a new key is a new contact: this safety number says nothing about it, and
    /// the new identity must be verified on its own.
    private var vanishedNotice: some View {
        VStack(spacing: 10) {
            Label("this identity is gone", systemImage: "exclamationmark.triangle.fill")
                .font(.headline)
                .foregroundColor(.orange)
            Text("These messages were with an identity that no longer exists. @\(friend.username) now signs in with a different key, which makes them a separate contact — verify that one before writing to it.")
                .font(.caption)
                .foregroundColor(.secondary)
                .multilineTextAlignment(.center)
            Text("People re-key by reinstalling, resetting their account, or moving to a new device. If @\(friend.username) did none of those, someone may be using their name.")
                .font(.caption)
                .foregroundColor(.secondary)
                .multilineTextAlignment(.center)
        }
        .padding()
        .frame(maxWidth: .infinity)
        .background(Color.orange.opacity(0.12))
        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
        .padding(.horizontal)
    }
}

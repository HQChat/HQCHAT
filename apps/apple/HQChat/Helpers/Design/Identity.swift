// The logo, wordmark, avatars and the key fingerprint glyph.

import SwiftUI
import CryptoKit

// MARK: - Logo mark

/// The Frncaa mark: a dark rounded tile holding a ring of twelve square cells
/// around one green core, each with a flat shadow. It is the app icon's
/// drawing (`scripts/app-icon.mjs`), on the same grid of 60 units with the
/// cells centred on whole points of a circle of radius 17.
struct HQLogoMark: View {
    var size: CGFloat = 56

    static let grid: CGFloat = 60
    static let cell: CGFloat = 5
    static let core: CGFloat = 12
    static let shadow: CGFloat = 1.5
    /// Cell centres from the tile's centre, clockwise from the top.
    static let ring: [(Int, Int)] = [
        (0, -17), (8, -15), (15, -8), (17, 0), (15, 8), (8, 15),
        (0, 17), (-8, 15), (-15, 8), (-17, 0), (-15, -8), (-8, -15),
    ]

    var body: some View {
        let tile = RoundedRectangle(cornerRadius: size * 0.21, style: .continuous)
        Canvas { context, canvas in
            let unit = canvas.width / Self.grid
            let middle = Self.grid / 2
            let faces = Self.ring.map { (CGFloat($0.0), CGFloat($0.1), Self.cell, HQColor.textPrimary) }
                + [(0, 0, Self.core, HQColor.greenBright)]
            func square(_ x: CGFloat, _ y: CGFloat, _ side: CGFloat, shift: CGFloat) -> Path {
                Path(CGRect(x: (middle + x - side / 2 + shift) * unit, y: (middle + y - side / 2 + shift) * unit,
                            width: side * unit, height: side * unit))
            }
            for (x, y, side, _) in faces {
                context.fill(square(x, y, side, shift: Self.shadow), with: .color(HQColor.greenDeep))
            }
            for (x, y, side, color) in faces {
                context.fill(square(x, y, side, shift: 0), with: .color(color))
            }
        }
        .frame(width: size, height: size)
        .background(tile.fill(HQColor.screen))
        .overlay(tile.stroke(Color.white.opacity(0.06), lineWidth: 1))
    }
}

/// The "hq**chat**" wordmark (light "hq", bold "chat").
struct HQWordmark: View {
    var size: CGFloat = 34
    var body: some View {
        (Text("hq").fontWeight(.light) + Text("chat").fontWeight(.bold))
            .font(.system(size: size))
            .tracking(-1)
            .foregroundColor(.white)
    }
}

// MARK: - Avatar

/// A rounded-rect ("squircle") avatar showing a contact's initials over the
/// hqchat panel, with a brand glow and optional online dot. Used on the call
/// and chat screens.
struct HQAvatar: View {
    let name: String
    var size: CGFloat = 128
    var glow: Color = HQColor.purple
    var isOnline: Bool? = nil
    /// No halo: for rows and bars, where a glow spills over the row's edge and
    /// its neighbours. The halo stays on the large avatar of a profile card.
    var flat = false

    private var initials: String {
        let parts = name
            .replacingOccurrences(of: "_", with: " ")
            .replacingOccurrences(of: ".", with: " ")
            .split(separator: " ")
        let letters = parts.prefix(2).compactMap { $0.first }
        let s = String(letters).uppercased()
        return s.isEmpty ? "?" : s
    }

    var body: some View {
        let corner = size * 0.17
        ZStack(alignment: .bottomTrailing) {
            RoundedRectangle(cornerRadius: corner, style: .continuous)
                .fill(HQColor.panel)
                .overlay(
                    RoundedRectangle(cornerRadius: corner, style: .continuous)
                        .fill(RadialGradient(colors: [glow.opacity(0.5), .clear],
                                             center: .init(x: 0.5, y: 0.4),
                                             startRadius: 0, endRadius: size * 0.7))
                )
                .overlay(
                    RoundedRectangle(cornerRadius: corner, style: .continuous)
                        .stroke(flat ? glow.opacity(0.55) : Color.white.opacity(0.08), lineWidth: 1)
                )
                .overlay(
                    Text(initials)
                        .font(.system(size: size * 0.34, weight: .semibold))
                        .foregroundColor(.white)
                        // Initials repeat the name beside them.
                        .accessibilityHidden(true)
                )
                .frame(width: size, height: size)
                .shadow(color: glow.opacity(flat ? 0 : 0.6), radius: size * 0.35, y: 4)

            if let isOnline {
                Circle()
                    .fill(isOnline ? HQColor.green : Color.gray)
                    .frame(width: size * 0.18, height: size * 0.18)
                    .overlay(Circle().stroke(HQColor.screen, lineWidth: size * 0.03))
                    .shadow(color: (isOnline ? HQColor.green : .clear).opacity(0.8), radius: 6)
                    .offset(x: -size * 0.04, y: -size * 0.04)
            }
        }
        .frame(width: size, height: size)
    }
}

/// Short display fingerprint of an identity (e.g. "7f3a 9c21 ee04 b8d3").
enum HQFingerprint {
    /// The first 64 bits of a client id, which is itself SHA-256 of the key.
    static func short(clientID: String) -> String {
        let hex = String(clientID.lowercased().prefix(16))
        return stride(from: 0, to: hex.count, by: 4).map {
            let start = hex.index(hex.startIndex, offsetBy: $0)
            let end = hex.index(start, offsetBy: min(4, hex.count - $0))
            return String(hex[start..<end])
        }.joined(separator: " ")
    }

    static func short(_ publicKey: Data) -> String {
        let hash = Array(SHA256.hash(data: publicKey)).prefix(8)
        let hex = hash.map { String(format: "%02x", $0) }.joined()
        return stride(from: 0, to: hex.count, by: 4).map {
            let start = hex.index(hex.startIndex, offsetBy: $0)
            let end = hex.index(start, offsetBy: 4)
            return String(hex[start..<end])
        }.joined(separator: " ")
    }
}

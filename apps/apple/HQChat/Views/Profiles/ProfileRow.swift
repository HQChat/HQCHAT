import SwiftUI

/// One profile in the selector: handle, creation date, key prefix, select and delete.
struct ProfileRow: View {
    let profile: Profile
    let isActive: Bool
    let onSelect: () -> Void
    let onDelete: () -> Void
    
    @State private var showingDeleteConfirmation = false

    private static let createdFormat: DateFormatter = {
        let formatter = DateFormatter()
        formatter.dateStyle = .short
        formatter.timeStyle = .none
        formatter.locale = Locale(identifier: "en_US_POSIX")
        return formatter
    }()

    var body: some View {
        HStack(spacing: 10) {
            // The card is the way in: avatar, handle and dates are one button.
            Button(action: onSelect) {
                HStack(spacing: 13) {
                    HQAvatar(name: profile.username, size: 48, glow: isActive ? HQColor.green : HQColor.purple)

                    VStack(alignment: .leading, spacing: 4) {
                        Text("@\(profile.username)")
                            .font(HQFont.ui(18, weight: .semibold))
                            .foregroundColor(HQColor.textPrimary)
                            .lineLimit(1)
                            .minimumScaleFactor(0.7)

                        Text("created \(Self.createdFormat.string(from: profile.createdAt)) · id \(profile.peerID.prefix(5))…")
                            .font(HQFont.mono(12.5))
                            .foregroundColor(HQColor.textSecond)
                            .lineLimit(1)
                            .minimumScaleFactor(0.8)

                        if isActive {
                            HStack(spacing: 5) {
                                Image(systemName: "checkmark")
                                    .font(.system(size: 11, weight: .heavy))
                                    .accessibilityHidden(true)
                                Text("in use")
                                    .font(HQFont.mono(12.5, weight: .bold))
                            }
                            .foregroundColor(HQColor.green)
                        }
                    }
                    Spacer(minLength: 4)
                    if !isActive {
                        Image(systemName: "chevron.right")
                            .font(.system(size: 14, weight: .bold))
                            .foregroundColor(HQColor.green)
                            .accessibilityHidden(true)
                    }
                }
                .frame(minHeight: HQMetric.row)
                .contentShape(Rectangle())
            }
            .buttonStyle(HQPressStyle())
            .disabled(isActive)
            .accessibilityLabel(isActive ? "@\(profile.username), in use" : "use profile @\(profile.username)")

            HQIconButton(systemName: "trash", label: "delete profile @\(profile.username)",
                         tint: HQColor.dangerLight) {
                showingDeleteConfirmation = true
            }
        }
        .hqCard(selected: isActive, padding: 12)
        .hqCornerBrackets(HQColor.green, show: isActive)
        .alert("Delete this profile?", isPresented: $showingDeleteConfirmation) {
            Button("Cancel", role: .cancel) {}
            Button("Delete", role: .destructive) {
                onDelete()
            }
        } message: {
            Text("@\(profile.username)'s keys, contacts and messages are deleted from this device. The account stays on the server, but without its key it can't be used again.")
        }
    }
}

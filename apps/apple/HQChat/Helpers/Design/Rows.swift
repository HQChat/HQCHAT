// Grouped rows: the settings idiom, also used by a contact's screen.

import SwiftUI

/// A titled group of rows on one card, with an optional line of explanation
/// under it. Rows are separated with `HQRowDivider`.
struct HQGroup<Content: View>: View {
    var title: String?
    var tint: Color = HQColor.textSecond
    var footer: String?
    @ViewBuilder var content: () -> Content

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let title {
                HQFieldLabel(text: title, tint: tint)
                    .padding(.leading, 2)
            }
            VStack(spacing: 0) { content() }
                .frame(maxWidth: .infinity)
                .hqCard(padding: 0)
            if let footer {
                Text(footer)
                    .font(HQFont.ui(13))
                    .foregroundColor(HQColor.textMuted)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.horizontal, 2)
            }
        }
    }
}

/// The line between two rows of a group, inset to the text.
struct HQRowDivider: View {
    var body: some View {
        Rectangle()
            .fill(HQColor.hairline)
            .frame(height: 1)
            .padding(.leading, 14)
    }
}

/// The tinted square an icon sits on at the start of a row.
struct HQIconTile: View {
    let systemName: String
    var tint: Color = HQColor.green
    var size: CGFloat = 36

    var body: some View {
        Image(systemName: systemName)
            .font(.system(size: size * 0.46, weight: .semibold))
            .foregroundColor(tint)
            .frame(width: size, height: size)
            .background(tint.opacity(0.14))
            .overlay(Rectangle().stroke(tint.opacity(0.5), lineWidth: 1))
            .accessibilityHidden(true)
    }
}

/// A row that opens something: icon, title, one line saying what is behind
/// it, and a glyph for where it goes. The label of a `NavigationLink`, a
/// `Link` or a `Button`; the whole row is the target.
struct HQNavRow: View {
    enum Trailing {
        /// Pushes a screen.
        case chevron
        /// Leaves the app for a web page.
        case external
        /// Does something here.
        case none
    }

    let icon: String
    var tint: Color = HQColor.green
    let title: String
    var subtitle: String?
    var trailing: Trailing = .chevron
    /// The title's colour: red for a destructive row.
    var titleColor: Color = HQColor.textPrimary

    var body: some View {
        HStack(spacing: 14) {
            HQIconTile(systemName: icon, tint: tint)

            VStack(alignment: .leading, spacing: 2) {
                Text(title)
                    .font(HQFont.ui(16, weight: .semibold))
                    .foregroundColor(titleColor)
                if let subtitle {
                    Text(subtitle)
                        .font(HQFont.ui(13))
                        .foregroundColor(HQColor.textMuted)
                        .fixedSize(horizontal: false, vertical: true)
                        .multilineTextAlignment(.leading)
                }
            }

            Spacer(minLength: 8)

            switch trailing {
            case .chevron:
                glyph("chevron.right")
            case .external:
                glyph("arrow.up.right")
            case .none:
                EmptyView()
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 11)
        .frame(minHeight: HQMetric.row)
        .contentShape(Rectangle())
    }

    private func glyph(_ name: String) -> some View {
        Image(systemName: name)
            .font(.system(size: 14, weight: .bold))
            .foregroundColor(HQColor.textSecond)
            .accessibilityHidden(true)
    }
}

/// A fact in a group: a label and its value, selectable when it is a key or
/// an id someone may want to read out.
struct HQInfoRow: View {
    let label: String
    let value: String
    var valueColor: Color = HQColor.textPrimary
    var monospaced = true

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 12) {
            Text(label)
                .font(HQFont.ui(14))
                .foregroundColor(HQColor.textSecond)
            Spacer(minLength: 8)
            Text(value)
                .font(monospaced ? HQFont.mono(14, weight: .medium) : HQFont.ui(14, weight: .medium))
                .foregroundColor(valueColor)
                .multilineTextAlignment(.trailing)
                .textSelection(.enabled)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
        .frame(minHeight: HQMetric.tap)
    }
}

/// A row that does something when pressed: `HQNavRow` as a button, named by
/// its title for VoiceOver with the second line as the hint.
struct HQActionRow: View {
    let icon: String
    var tint: Color = HQColor.green
    let title: String
    var subtitle: String?
    var trailing: HQNavRow.Trailing = .none
    var titleColor: Color = HQColor.textPrimary
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HQNavRow(icon: icon, tint: tint, title: title, subtitle: subtitle,
                     trailing: trailing, titleColor: titleColor)
        }
        .buttonStyle(HQPressStyle())
        .accessibilityLabel(title)
        .accessibilityHint(subtitle ?? "")
    }
}

/// A switch in a group: a title, one line saying what it changes, and the
/// whole row as the control.
struct HQSwitchRow: View {
    let title: String
    var subtitle: String?
    var tint: Color = HQColor.green
    @Binding var isOn: Bool

    var body: some View {
        Toggle(isOn: $isOn) {
            VStack(alignment: .leading, spacing: 2) {
                Text(title)
                    .font(HQFont.ui(16, weight: .semibold))
                    .foregroundColor(HQColor.textPrimary)
                if let subtitle {
                    Text(subtitle)
                        .font(HQFont.ui(13))
                        .foregroundColor(HQColor.textMuted)
                        .fixedSize(horizontal: false, vertical: true)
                        .multilineTextAlignment(.leading)
                }
            }
        }
        .toggleStyle(HQSwitchStyle(tint: tint))
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
        .frame(minHeight: HQMetric.row)
    }
}

// MARK: - Lists

extension View {
    /// A row of a square list: a solid surface inset by the gutter, with its own hairline, so
    /// the system's rounded grouped look never shows.
    func hqListRow() -> some View {
        self
            .listRowBackground(
                Rectangle()
                    .fill(HQColor.surface)
                    .overlay(alignment: .bottom) {
                        Rectangle().fill(HQColor.hairline).frame(height: 1)
                    }
                    .padding(.horizontal, HQMetric.gutter)
            )
            .listRowSeparator(.hidden)
            .listRowInsets(EdgeInsets(top: 10, leading: HQMetric.gutter + 14,
                                      bottom: 10, trailing: HQMetric.gutter + 14))
    }

    /// The list that holds `hqListRow` rows.
    func hqList() -> some View {
        self
            .listStyle(.plain)
            .scrollContentBackground(.hidden)
    }
}

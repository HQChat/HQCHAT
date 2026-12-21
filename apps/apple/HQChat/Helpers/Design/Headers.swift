// Screen headers: the prompt line of a tab root, of a pushed screen and of a sheet.

import SwiftUI

// MARK: - Prompt header

/// A dashed ASCII rule — the separator this UI uses instead of `Divider`.
struct HQRule: View {
    var color: Color = HQColor.hairline
    var body: some View {
        Line()
            .stroke(style: StrokeStyle(lineWidth: 1, dash: [3, 3]))
            .foregroundColor(color)
            .frame(height: 1)
    }

    private struct Line: Shape {
        func path(in rect: CGRect) -> Path {
            var p = Path()
            p.move(to: CGPoint(x: 0, y: rect.midY))
            p.addLine(to: CGPoint(x: rect.maxX, y: rect.midY))
            return p
        }
    }
}

/// The shell prompt that names a screen: `hqchat:~/chats$`.
struct HQPromptPath: View {
    let path: String
    var size: CGFloat = 16

    var body: some View {
        HStack(spacing: 0) {
            Text("hqchat")
                .font(HQFont.mono(size, weight: .bold))
                .foregroundColor(HQColor.green)
            Text(":~/")
                .font(HQFont.mono(size))
                .foregroundColor(HQColor.textDim)
            Text(path)
                .font(HQFont.mono(size, weight: .semibold))
                .lineLimit(1)
                .minimumScaleFactor(0.7)
                .foregroundColor(HQColor.purpleLight)
                .accessibilityAddTraits(.isHeader)
            Text("$")
                .font(HQFont.mono(size))
                .foregroundColor(HQColor.textDim)
        }
    }
}

/// The top bar every tab root wears: a shell prompt naming the app and the
/// screen, a blinking cursor, and whatever status the caller hands it.
///
/// It replaces `.navigationTitle`, which put a system-styled sentence-case title
/// on screens that are otherwise a terminal — and, on Contacts, said the word
/// "contacts" twice because the list already has a section by that name.
struct HQPromptHeader<Trailing: View>: View {
    /// The screen, as a path segment: `chats`, `contacts`, `settings`. The only
    /// thing that differs between screens — everything else here is identical
    /// by construction, so the three tabs cannot drift apart.
    let path: String
    @ViewBuilder var trailing: () -> Trailing

    var body: some View {
        VStack(spacing: 6) {
            HStack(spacing: 0) {
                HQPromptPath(path: path)
                Text(" \u{2588}")
                    .font(HQFont.mono(16))
                    .foregroundColor(HQColor.green)
                    .modifier(BlinkModifier())
                    .accessibilityHidden(true)

                Spacer(minLength: 8)

                trailing()
            }
            .frame(minHeight: HQMetric.tap)
            .padding(.horizontal, HQMetric.gutter)

            HQRule()
        }
        .padding(.top, 4)
        .padding(.bottom, 2)
    }
}

extension HQPromptHeader where Trailing == EmptyView {
    init(path: String) {
        self.init(path: path) { EmptyView() }
    }
}

/// The header a pushed screen or a sheet wears: the same prompt, one path
/// segment deeper, behind a back key (or a close key, on a sheet), with room
/// for the screen's own controls at the end.
struct HQSubScreenHeader<Trailing: View>: View {
    /// Full path, e.g. `settings/account`.
    let path: String
    /// A sheet closes; a pushed screen goes back.
    var closes = false
    let onBack: () -> Void
    @ViewBuilder var trailing: () -> Trailing

    var body: some View {
        VStack(spacing: 6) {
            HStack(spacing: 12) {
                HQIconButton(systemName: closes ? "xmark" : "chevron.left",
                             label: closes ? "close" : "back",
                             tint: HQColor.green,
                             action: onBack)

                HQPromptPath(path: path, size: 15)

                Spacer(minLength: 0)

                trailing()
            }
            .padding(.horizontal, HQMetric.gutter)

            HQRule()
        }
        .padding(.top, 6)
        .padding(.bottom, 2)
    }
}

extension HQSubScreenHeader where Trailing == EmptyView {
    init(path: String, closes: Bool = false, onBack: @escaping () -> Void) {
        self.init(path: path, closes: closes, onBack: onBack) { EmptyView() }
    }
}

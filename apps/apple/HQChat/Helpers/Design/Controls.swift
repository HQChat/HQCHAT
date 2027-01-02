// Buttons, icon caps, switches, form fields and the day separator.
//
// One rule runs through this file: a control looks like a control. It has a
// fill and an outline that can be seen at arm's length, it is at least
// `HQMetric.tap` in both directions, and when it is disabled it says so with
// its own colours rather than by fading.

import SwiftUI

// MARK: - Button chrome

/// What a button is for, which decides its colours.
enum HQButtonLook {
    /// The main action: solid green, dark ink.
    case primary
    /// Any other action: a raised grey key.
    case neutral
    /// Destructive: dark red fill, red outline.
    case danger
    /// An action that belongs to a tinted section (violet for identity, amber
    /// for a warning): the tint as ink and outline, on a dark wash of itself.
    case accent(Color)
}

/// The drawn part of every text button. Reads `isEnabled` itself, which a
/// `ButtonStyle` cannot.
private struct HQButtonChrome: View {
    let label: ButtonStyleConfiguration.Label
    let look: HQButtonLook
    let pressed: Bool
    let height: CGFloat
    let font: Font
    /// Stretch to the width offered, or hug the label.
    let fills: Bool

    @Environment(\.isEnabled) private var isEnabled

    private var ink: Color {
        guard isEnabled else { return HQColor.textOff }
        switch look {
        case .primary: return HQColor.onGreen
        case .neutral: return HQColor.textPrimary
        case .danger: return HQColor.dangerLight
        case let .accent(tint): return tint
        }
    }

    private var fill: AnyShapeStyle {
        guard isEnabled else { return AnyShapeStyle(HQColor.controlOff) }
        switch look {
        case .primary:
            return AnyShapeStyle(LinearGradient(colors: [HQColor.greenBright, HQColor.green],
                                                startPoint: .top, endPoint: .bottom))
        case .neutral: return AnyShapeStyle(HQColor.control)
        case .danger: return AnyShapeStyle(HQColor.dangerFill)
        case let .accent(tint): return AnyShapeStyle(tint.opacity(0.16))
        }
    }

    private var outline: Color {
        guard isEnabled else { return Color.white.opacity(0.14) }
        switch look {
        case .primary: return HQColor.greenBright
        case .neutral: return HQColor.controlBorder
        case .danger: return HQColor.danger
        case let .accent(tint): return tint.opacity(0.75)
        }
    }

    private var glow: Color {
        if case .primary = look, isEnabled { return HQColor.green.opacity(0.45) }
        return .clear
    }

    var body: some View {
        label
            .font(font)
            .foregroundColor(ink)
            // A second line for large text or a narrow screen, where the button is as wide as it can be.
            .lineLimit(fills ? 2 : 1)
            .multilineTextAlignment(.center)
            .minimumScaleFactor(0.75)
            .padding(.horizontal, 14)
            .padding(.vertical, fills ? 6 : 0)
            .frame(maxWidth: fills ? .infinity : nil, minHeight: height)
            .background(fill)
            .overlay(Rectangle().stroke(outline, lineWidth: 1))
            .shadow(color: glow, radius: 10, y: 2)
            .opacity(pressed ? 0.7 : 1)
    }
}

// MARK: - Button styles

/// The one main action on a screen: full width, solid green, dark ink.
struct HQPrimaryButtonStyle: ButtonStyle {
    var height: CGFloat = HQMetric.primary
    func makeBody(configuration: Configuration) -> some View {
        HQButtonChrome(label: configuration.label, look: .primary, pressed: configuration.isPressed,
                       height: height, font: HQFont.ui(16, weight: .bold), fills: true)
            .contentShape(Rectangle())
    }
}

/// A full-width neutral button.
struct HQSecondaryButtonStyle: ButtonStyle {
    var height: CGFloat = HQMetric.control
    func makeBody(configuration: Configuration) -> some View {
        HQButtonChrome(label: configuration.label, look: .neutral, pressed: configuration.isPressed,
                       height: height, font: HQFont.ui(15, weight: .semibold), fills: true)
            .contentShape(Rectangle())
    }
}

/// A full-width destructive button. It has to be seen first and hesitated over
/// second, so it is a filled, outlined key like any other, in red.
struct HQDangerButtonStyle: ButtonStyle {
    var height: CGFloat = HQMetric.control
    func makeBody(configuration: Configuration) -> some View {
        HQButtonChrome(label: configuration.label, look: .danger, pressed: configuration.isPressed,
                       height: height, font: HQFont.ui(15, weight: .semibold), fills: true)
            .contentShape(Rectangle())
    }
}

/// A button that sits in a row, a card or a banner: `accept`, `decline`,
/// `change`, `retry`. It draws at `HQMetric.compact` and is hit at
/// `HQMetric.tap`, so a row of them stays light without any of them being
/// hard to press.
struct HQCompactButtonStyle: ButtonStyle {
    var look: HQButtonLook = .neutral
    /// Take the width offered, for two actions that share a line.
    var fills = false
    func makeBody(configuration: Configuration) -> some View {
        HQButtonChrome(label: configuration.label, look: look, pressed: configuration.isPressed,
                       height: HQMetric.compact, font: HQFont.ui(14, weight: .semibold), fills: fills)
            .frame(minWidth: HQMetric.tap, minHeight: HQMetric.tap)
            .contentShape(Rectangle())
    }
}

// MARK: - Icon cap

/// The square key an icon-only control is drawn on. A bare glyph on the
/// backdrop read as decoration; on a cap it reads as something to press.
/// Usable on its own as the label of a `Menu` or a `NavigationLink`.
struct HQIconCap: View {
    let systemName: String
    var tint: Color = HQColor.textPrimary
    /// A solid green cap, for the control that sends.
    var solid = false
    /// No cap: a larger, bright glyph alone, still 44 pt to hit. For a bar that
    /// is itself the surface (the conversation header), where three caps in a
    /// row read as a row of boxes.
    var bare = false

    @Environment(\.isEnabled) private var isEnabled

    var body: some View {
        Image(systemName: systemName)
            .font(.system(size: bare ? 20 : 17, weight: .semibold))
            .foregroundColor(isEnabled ? (solid ? HQColor.onGreen : tint) : HQColor.textOff)
            .frame(width: HQMetric.tap, height: HQMetric.tap)
            .background(bare ? AnyShapeStyle(Color.clear) : background)
            .overlay(Rectangle().stroke(bare ? Color.clear : border, lineWidth: 1))
            .contentShape(Rectangle())
            .accessibilityHidden(true)
    }

    private var background: AnyShapeStyle {
        guard isEnabled else { return AnyShapeStyle(HQColor.controlOff) }
        return solid
            ? AnyShapeStyle(LinearGradient(colors: [HQColor.greenBright, HQColor.green],
                                           startPoint: .top, endPoint: .bottom))
            : AnyShapeStyle(HQColor.control)
    }

    private var border: Color {
        guard isEnabled else { return Color.white.opacity(0.14) }
        return solid ? HQColor.greenBright : HQColor.controlBorder
    }
}

/// Dims its label while pressed and adds nothing else: for controls that draw
/// their own chrome (an icon cap, a whole row).
struct HQPressStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label.opacity(configuration.isPressed ? 0.6 : 1)
    }
}

/// An icon-only button on a cap, always named for VoiceOver.
struct HQIconButton: View {
    let systemName: String
    /// What it does, in words.
    let label: String
    var tint: Color = HQColor.textPrimary
    var solid = false
    var bare = false
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HQIconCap(systemName: systemName, tint: tint, solid: solid, bare: bare)
        }
        .buttonStyle(HQPressStyle())
        .accessibilityLabel(label)
    }
}

// MARK: - Switch

/// A switch whose whole row is the control: the system one is hit only on its
/// 31 pt track. Drawn square, like everything else; VoiceOver still meets a
/// switch.
struct HQSwitchStyle: ToggleStyle {
    var tint: Color = HQColor.green

    func makeBody(configuration: Configuration) -> some View {
        Button {
            configuration.isOn.toggle()
        } label: {
            HStack(alignment: .center, spacing: 14) {
                configuration.label
                    .frame(maxWidth: .infinity, alignment: .leading)
                track(on: configuration.isOn)
            }
            .frame(minHeight: HQMetric.tap)
            .contentShape(Rectangle())
        }
        .buttonStyle(HQPressStyle())
        .accessibilityRepresentation {
            Toggle(isOn: configuration.$isOn) { configuration.label }
        }
    }

    private func track(on: Bool) -> some View {
        ZStack(alignment: on ? .trailing : .leading) {
            Rectangle()
                .fill(on ? tint.opacity(0.28) : HQColor.control)
                .overlay(Rectangle().stroke(on ? tint : HQColor.controlBorder, lineWidth: 1))
            Rectangle()
                .fill(on ? tint : HQColor.textSecond)
                .frame(width: 22, height: 22)
                .padding(3)
                .shadow(color: on ? tint.opacity(0.7) : .clear, radius: 5)
        }
        .frame(width: 52, height: 28)
        .animation(.easeOut(duration: 0.14), value: on)
    }
}

// MARK: - Form field

/// A monospace section label (e.g. "PROFILE NAME") used above inputs. `tint`
/// carries the section's accent so a label and its card read as one unit.
struct HQFieldLabel: View {
    let text: String
    var tint: Color = HQColor.textDim
    var body: some View {
        Text(text.uppercased())
            .font(HQFont.mono(12, weight: .semibold))
            .tracking(1.4)
            .foregroundColor(tint)
            .accessibilityAddTraits(.isHeader)
    }
}

// MARK: - Private text entry

extension View {
    /// Text the system must not learn from or hand elsewhere: no
    /// autocorrection, spell-check or predictions (they teach the keyboard's
    /// dictionary the words typed), and no Writing Tools (which may send the
    /// text off the device to be rewritten). `ascii` asks for the ASCII
    /// keyboard, for handles and addresses.
    func hqPrivateTextEntry(capitalize: Bool = false, ascii: Bool = false) -> some View {
        #if os(iOS)
        self.autocorrectionDisabled()
            .textInputAutocapitalization(capitalize ? .sentences : .never)
            .keyboardType(ascii ? .asciiCapable : .default)
            .writingToolsBehavior(.disabled)
        #else
        self.autocorrectionDisabled()
            .writingToolsBehavior(.disabled)
        #endif
    }
}

extension View {
    /// The box every text input sits in: a raised fill and an outline that
    /// turns green, and glows, while it has the keyboard.
    func hqFieldBox(focused: Bool, minHeight: CGFloat = HQMetric.control) -> some View {
        self
            .padding(.horizontal, 14)
            .frame(minHeight: HQFont.scaled(minHeight))
            .background(HQColor.control.opacity(focused ? 1 : 0.7))
            .overlay(Rectangle().stroke(focused ? HQColor.green : HQColor.controlBorder,
                                        lineWidth: focused ? 1.5 : 1))
            .shadow(color: focused ? HQColor.green.opacity(0.35) : .clear, radius: 6)
            .animation(.easeOut(duration: 0.16), value: focused)
    }
}

/// A text field in the app's box, with a prompt caret and an optional "@"
/// prefix.
struct HQTextField: View {
    let placeholder: String
    @Binding var text: String
    var monospaced: Bool = false
    var prefix: String? = nil
    var accent: Bool = false
    /// The ASCII keyboard: for handles and server addresses.
    var ascii: Bool = false

    @FocusState private var focused: Bool

    var body: some View {
        HStack(spacing: 2) {
            // The caret marks the line you type on, and lights with the box.
            Text(focused ? "\u{25B8}" : "\u{25B9}")
                .font(HQFont.mono(14, weight: .bold))
                .foregroundColor(focused ? HQColor.greenBright : HQColor.textSecond)
                .padding(.trailing, 8)
                .accessibilityHidden(true)

            if let prefix {
                Text(prefix)
                    .font(monospaced ? HQFont.mono(16) : HQFont.ui(16))
                    .foregroundColor(HQColor.textSecond)
                    .accessibilityHidden(true)
            }
            TextField(placeholder, text: $text, prompt: Text(placeholder).foregroundColor(HQColor.textDim))
                .hqPrivateTextEntry(ascii: ascii)
                .font(monospaced ? HQFont.mono(16) : HQFont.ui(16))
                .foregroundColor(HQColor.textPrimary)
                .textFieldStyle(.plain)
                .focused($focused)
                // The whole box takes the tap, not only the line of text.
                .frame(maxWidth: .infinity, minHeight: HQMetric.tap, alignment: .leading)
        }
        .hqFieldBox(focused: focused)
        .contentShape(Rectangle())
        .onTapGesture { focused = true }
    }
}

// MARK: - Day separator

/// `──── today ────`, drawn between messages when the calendar day changes.
/// Reads as a mono rule rather than a pill, matching the app's own chrome.
struct DaySeparator: View {
    let text: String

    var body: some View {
        HStack(spacing: 10) {
            HQRule()
            Text(text)
                .font(HQFont.mono(12, weight: .semibold))
                .tracking(1.2)
                .foregroundColor(HQColor.textSecond)
                .fixedSize()
            HQRule()
        }
        .padding(.vertical, 10)
        .frame(maxWidth: .infinity)
        .accessibilityElement(children: .combine)
        .accessibilityLabel(text)
    }
}

// MARK: - Search field

/// A search box with a clear button.
struct HQSearchField: View {
    let placeholder: String
    @Binding var text: String
    /// The glyph at the start: a magnifier, or "@" for a username lookup.
    var systemImage = "magnifyingglass"
    /// The ASCII keyboard: for handles.
    var ascii = false

    @FocusState private var focused: Bool

    var body: some View {
        HStack(spacing: 10) {
            Image(systemName: systemImage)
                .font(.system(size: 16, weight: .semibold))
                .foregroundColor(focused ? HQColor.greenBright : HQColor.textSecond)
                .accessibilityHidden(true)
            TextField(placeholder, text: $text, prompt: Text(placeholder).foregroundColor(HQColor.textDim))
                .textFieldStyle(.plain)
                .font(HQFont.ui(16))
                .foregroundColor(HQColor.textPrimary)
                .hqPrivateTextEntry(ascii: ascii)
                .focused($focused)
                .frame(maxWidth: .infinity, minHeight: HQMetric.tap, alignment: .leading)
            if !text.isEmpty {
                Button {
                    text = ""
                } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: 13, weight: .bold))
                        .foregroundColor(HQColor.textPrimary)
                        .frame(width: 28, height: 28)
                        .background(HQColor.control)
                        .overlay(Rectangle().stroke(HQColor.controlBorder, lineWidth: 1))
                        .hqTapTarget()
                }
                .buttonStyle(HQPressStyle())
                .accessibilityLabel("clear search")
                // The cap is drawn inside the box's own padding.
                .padding(.trailing, -10)
            }
        }
        .hqFieldBox(focused: focused)
        .contentShape(Rectangle())
        .onTapGesture { focused = true }
    }
}

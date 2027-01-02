import SwiftUI

/// The new-profile form: handle, optional home server, protection tier and
/// agreement. Where the build offers hide mode, one question comes first:
/// whether the network can be trusted.
struct CreateProfileSheet: View {
    /// The answer to that question: nil until given, then whether the profile
    /// starts in hide mode. Asked before the username, so the profile's first
    /// connection is already in the mode the person chose.
    @Binding var hide: Bool?
    var offersHide: Bool = false
    @Binding var username: String
    @Binding var serverURL: String
    /// Which gate this profile's keys will carry. Nil until answered — there is
    /// no default, so nothing is chosen on the user's behalf.
    @Binding var tier: KeyProtectionTier?
    /// What the device can actually do — decides whether there is a choice here
    /// at all, and explains why when there isn't.
    let capability: DeviceAuthCapability
    /// Selection goes through the parent: picking "Secure" has to raise the
    /// biometric consent before it can be honoured, and that is async.
    let onSelectTier: (KeyProtectionTier) -> Void
    let onSave: () -> Void
    let onCancel: () -> Void

    /// The agreement version this person accepted, app-wide (see `EulaPrefs`).
    @AppStorage(EulaPrefs.acceptedVersionKey) private var acceptedEula: String = ""

    /// Why the handle is refused, once something has been typed.
    private var rejection: String? {
        username.isEmpty ? nil : UsernameRule.rejectionReason(username)
    }

    /// The home server field is for people who run their own; it stays folded
    /// away until asked for, or while it holds something.
    @State private var showingServer = false

    var body: some View {
        if offersHide, hide == nil {
            NetworkQuestion(onAnswer: { hide = $0 }, onCancel: onCancel)
        } else {
            form
        }
    }

    private var form: some View {
        VStack(spacing: 0) {
            HQSubScreenHeader(path: "profiles/new", closes: true) { onCancel() }

            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    if offersHide, let hide {
                        HStack(spacing: 8) {
                            Text(TransportMode.answer(hide: hide))
                                .font(HQFont.mono(13, weight: .semibold))
                                .foregroundColor(HQColor.textSecond)
                                .accessibilityIdentifier("network-answer")
                            Spacer(minLength: 0)
                            Button("change") { self.hide = nil }
                                .buttonStyle(HQCompactButtonStyle())
                                .accessibilityIdentifier("network-change")
                                .accessibilityHint("asks again whether the network can be trusted")
                        }
                        .padding(.bottom, 20)
                    }

                    // A profile has one name: its username.
                    step(1, "username", done: UsernameRule.isValid(username)).padding(.bottom, 9)
                    HQTextField(placeholder: "handle", text: $username, monospaced: true, prefix: "@", ascii: true)
                        .onChange(of: username) { _, newValue in
                            // Filter as typed, with the same alphabet the server
                            // accepts — nothing else can be typed or pasted in.
                            let clean = UsernameRule.sanitized(newValue)
                            if clean != newValue { username = clean }
                        }
                        .onSubmit { if canCreate { onSave() } }

                    if let rejection {
                        note(rejection, color: HQColor.warning, mono: true)
                    } else {
                        note("how people find and add you · \(UsernameRule.hint)")
                    }

                    protectionSection

                    agreementSection

                    serverSection

                    // Key generation note
                    HStack(alignment: .top, spacing: 12) {
                        HQIconTile(systemName: "lock.fill", tint: HQColor.purpleLight)
                        VStack(alignment: .leading, spacing: 2) {
                            Text("a fresh keypair is forged on-device")
                                .font(HQFont.ui(15, weight: .semibold))
                                .foregroundColor(HQColor.textOnCard)
                            Text("HQC-256 · keys never leave this phone")
                                .font(HQFont.mono(13))
                                .foregroundColor(HQColor.textSecond)
                        }
                        Spacer(minLength: 0)
                    }
                    .hqCard(padding: 14)
                    .padding(.top, 28)
                    .accessibilityElement(children: .combine)
                }
                .padding(.horizontal, HQMetric.gutter)
                .padding(.top, 20)
                .padding(.bottom, 24)
            }

            // The action sits at the bottom, under the thumb, as a button that
            // looks like one. What is still missing is said above it.
            VStack(spacing: 8) {
                if let missing {
                    Text(missing)
                        .font(HQFont.mono(13))
                        .foregroundColor(HQColor.textSecond)
                        .multilineTextAlignment(.center)
                        .fixedSize(horizontal: false, vertical: true)
                }
                Button("create profile") { onSave() }
                    .buttonStyle(HQPrimaryButtonStyle())
                    .disabled(!canCreate)
                    .accessibilityIdentifier("create")
            }
            .padding(.horizontal, HQMetric.gutter)
            .padding(.top, 10)
            .padding(.bottom, 12)
            .background(HQColor.screen.opacity(0.7))
            .overlay(Rectangle().fill(HQColor.hairline).frame(height: 1), alignment: .top)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .hqScreenBackground()
        .sheetSizing(minHeight: 560)
        .onAppear { showingServer = !serverURL.isEmpty }
    }

    /// A numbered section label that ticks itself once answered.
    private func step(_ number: Int, _ title: String, done: Bool, warns: Bool = false) -> some View {
        HStack(spacing: 8) {
            Text(done ? "\u{2713}" : "\(number)")
                .font(HQFont.mono(12, weight: .bold))
                .foregroundColor(done ? HQColor.onGreen : HQColor.textPrimary)
                .frame(width: 22, height: 22)
                .background(done ? (warns ? HQColor.warning : HQColor.green) : HQColor.control)
                .overlay(Rectangle().stroke(done ? Color.clear : HQColor.controlBorder, lineWidth: 1))
                .accessibilityHidden(true)
            HQFieldLabel(text: title,
                         tint: done ? (warns ? HQColor.warning : HQColor.green) : HQColor.textSecond)
        }
        .accessibilityElement(children: .combine)
        .accessibilityLabel("step \(number), \(title)\(done ? ", answered" : "")")
    }

    /// One line of explanation under a field.
    private func note(_ text: String, color: Color = HQColor.textMuted, mono: Bool = false) -> some View {
        Text(text)
            .font(mono ? HQFont.mono(13) : HQFont.ui(14))
            .foregroundColor(color)
            .fixedSize(horizontal: false, vertical: true)
            .padding(.top, 9).padding(.horizontal, 2)
    }

    /// What is still unanswered, in the order it appears; nil when ready.
    private var missing: String? {
        var parts: [String] = []
        if !UsernameRule.isValid(username) { parts.append("a username") }
        if tier == nil { parts.append("how it unlocks") }
        if acceptedEula != EulaPrefs.currentVersion { parts.append("the agreement") }
        return parts.isEmpty ? nil : "still needed: " + parts.joined(separator: " · ")
    }

    /// Optional, and for people who run their own server: a row that opens the field.
    @ViewBuilder
    private var serverSection: some View {
        if showingServer {
            HQFieldLabel(text: "home server (optional)", tint: HQColor.textSecond)
                .padding(.top, 28).padding(.bottom, 9)
            HQTextField(placeholder: "wss://… (leave blank for default)", text: $serverURL, monospaced: true, ascii: true)
            note("the server this profile connects to. your contacts must share it.")
        } else {
            Button { showingServer = true } label: {
                HQNavRow(icon: "server.rack", tint: HQColor.textSecond,
                         title: "use your own server",
                         subtitle: "optional · the default is frncaa's",
                         trailing: .none)
                    .hqCard(padding: 0)
            }
            .buttonStyle(HQPressStyle())
            .accessibilityLabel("use your own server")
            .padding(.top, 28)
        }
    }

    /// All three answers are required: a valid handle, a protection tier (nothing
    /// is preselected) and the agreement, which App Store Guideline 1.2 wants
    /// before the app is used.
    private var canCreate: Bool {
        UsernameRule.isValid(username) && tier != nil && acceptedEula == EulaPrefs.currentVersion
    }

    /// The agreement checkbox. Already checked for a second profile, since the
    /// acceptance is app-wide; it unchecks itself when `EulaPrefs.currentVersion`
    /// changes.
    @ViewBuilder
    private var agreementSection: some View {
        let agreed = acceptedEula == EulaPrefs.currentVersion
        step(3, "agreement", done: agreed)
            .padding(.top, 28).padding(.bottom, 9)

        Button {
            acceptedEula = agreed ? "" : EulaPrefs.currentVersion
        } label: {
            HStack(alignment: .center, spacing: 12) {
                checkbox(agreed, tint: HQColor.green)
                VStack(alignment: .leading, spacing: 2) {
                    Text("i agree to the terms")
                        .font(HQFont.ui(16, weight: .semibold))
                        .foregroundColor(HQColor.textPrimary)
                    Text("no abuse, no harassment, no illegal content. people who do that get removed.")
                        .font(HQFont.ui(13.5))
                        .foregroundColor(HQColor.textMuted)
                        .fixedSize(horizontal: false, vertical: true)
                        .multilineTextAlignment(.leading)
                }
                Spacer(minLength: 0)
            }
            .frame(maxWidth: .infinity, minHeight: HQMetric.row - 24, alignment: .leading)
            .hqCard(selected: agreed, padding: 12)
            .contentShape(Rectangle())
        }
        .buttonStyle(HQPressStyle())
        .accessibilityLabel("i agree to the terms")
        .accessibilityAddTraits(agreed ? [.isSelected] : [])

        Link(destination: Deployment.eulaURL) {
            HStack(spacing: 8) {
                Text("read the full agreement")
                Image(systemName: "arrow.up.right").font(.system(size: 12, weight: .bold)).accessibilityHidden(true)
            }
            .font(HQFont.ui(15, weight: .semibold))
            .foregroundColor(HQColor.purpleLight)
            .frame(minHeight: HQMetric.tap)
            .contentShape(Rectangle())
        }
        .padding(.top, 2).padding(.horizontal, 2)
    }

    /// A square tick box, drawn large enough to read its state at a glance.
    private func checkbox(_ on: Bool, tint: Color) -> some View {
        Image(systemName: "checkmark")
            .font(.system(size: 13, weight: .heavy))
            .foregroundColor(on ? HQColor.onGreen : .clear)
            .frame(width: 24, height: 24)
            .background(on ? tint : HQColor.control)
            .overlay(Rectangle().stroke(on ? tint : HQColor.controlBorder, lineWidth: 1))
            .accessibilityHidden(true)
    }

    /// What unlocks this profile's keys: fixed at creation, so chosen here, with
    /// the weaker option's warning on screen while deciding.
    @ViewBuilder
    private var protectionSection: some View {
        step(2, "protection", done: tier != nil, warns: tier?.isReduced == true)
            .padding(.top, 28).padding(.bottom, 9)

        if capability.offersWeakerAlternative {
            VStack(spacing: 10) {
                protectionOption(.biometryCurrentSet,
                                 icon: DeviceAuthCapability.biometrySymbol,
                                 title: "Secure",
                                 subtitle: "\(DeviceAuthCapability.biometryName) every time your keys are used")
                protectionOption(.userPresence,
                                 icon: "bolt.fill",
                                 title: "Quick unlock",
                                 subtitle: "weaker · one unlock per launch, then never again")
            }
        } else {
            // A single option is shown as information, not as a choice.
            protectionOption(.userPresence,
                             icon: "bolt.fill",
                             title: "Quick unlock",
                             subtitle: capability.headline,
                             selectable: false)
        }

        note(protectionFootnote, color: tier?.isReduced == true ? HQColor.warning : HQColor.textMuted)
    }

    private var protectionFootnote: String {
        switch tier {
        case .none:
            return "Choose how this profile unlocks. It is fixed when the profile is created and cannot be changed later."
        case .userPresence:
            return "One unlock — \(DeviceAuthCapability.biometryName) or your passcode, whichever this device has — then the key stays in memory until the app closes. Anyone who can unlock this device can open this identity and read its messages. Fixed when the profile is created; it cannot be changed later."
        case .biometryCurrentSet:
            return "Fixed when the profile is created — it cannot be changed later."
        }
    }

    private func protectionOption(_ option: KeyProtectionTier,
                                  icon: String,
                                  title: String,
                                  subtitle: String,
                                  selectable: Bool = true) -> some View {
        let isOn = tier == option
        let tint = option.isReduced ? HQColor.warning : HQColor.green
        return Button {
            onSelectTier(option)
        } label: {
            HStack(spacing: 12) {
                HQIconTile(systemName: icon, tint: tint)
                VStack(alignment: .leading, spacing: 2) {
                    Text(title)
                        .font(HQFont.ui(16, weight: .semibold))
                        .foregroundColor(HQColor.textPrimary)
                    Text(subtitle)
                        .font(HQFont.ui(13.5))
                        .foregroundColor(HQColor.textMuted)
                        .fixedSize(horizontal: false, vertical: true)
                        .multilineTextAlignment(.leading)
                }
                Spacer(minLength: 0)
                if selectable {
                    // A radio: one of two, drawn square like every other mark here.
                    Rectangle()
                        .fill(isOn ? tint : Color.clear)
                        .frame(width: 12, height: 12)
                        .frame(width: 24, height: 24)
                        .background(HQColor.control)
                        .overlay(Rectangle().stroke(isOn ? tint : HQColor.controlBorder, lineWidth: 1))
                        .accessibilityHidden(true)
                }
            }
            .frame(maxWidth: .infinity, minHeight: HQMetric.row - 24, alignment: .leading)
            // The weaker option selects in amber, its warning colour, never green.
            .hqCard(selected: isOn && selectable && !option.isReduced,
                    padding: 12,
                    accent: isOn && option.isReduced ? HQColor.warning : nil)
            .contentShape(Rectangle())
        }
        .buttonStyle(HQPressStyle())
        // Inert rather than disabled, so an informational row stays readable.
        .allowsHitTesting(selectable)
        .accessibilityAddTraits(isOn ? [.isSelected] : [])
        .accessibilityLabel("\(title). \(subtitle)")
    }
}

/// Asked once, before a profile exists: can the network be trusted? Yes is
/// speed mode, no is hide mode, and each answer says what it costs. Settings
/// changes it later.
struct NetworkQuestion: View {
    let onAnswer: (_ hide: Bool) -> Void
    let onCancel: () -> Void

    var body: some View {
        VStack(spacing: 0) {
            HQSubScreenHeader(path: "profiles/new", closes: true) { onCancel() }

            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    Text(TransportMode.question)
                        .font(HQFont.mono(20, weight: .semibold))
                        .foregroundColor(HQColor.textPrimary)
                        .fixedSize(horizontal: false, vertical: true)
                        .accessibilityAddTraits(.isHeader)
                        .accessibilityIdentifier("network-question")
                    Text(TransportMode.questionWhy)
                        .font(HQFont.ui(15))
                        .foregroundColor(HQColor.textSecond)
                        .fixedSize(horizontal: false, vertical: true)

                    HQGroup {
                        HQActionRow(icon: "bolt.fill", title: TransportMode.trusted,
                                    subtitle: TransportMode.trustedCost, trailing: .chevron) { onAnswer(false) }
                            .accessibilityIdentifier("network-trusted")
                        HQRowDivider()
                        HQActionRow(icon: "eye.slash.fill", tint: HQColor.purpleLight, title: TransportMode.untrusted,
                                    subtitle: TransportMode.untrustedCost, trailing: .chevron) { onAnswer(true) }
                            .accessibilityIdentifier("network-untrusted")
                    }

                    Text(TransportMode.questionLater)
                        .font(HQFont.ui(13))
                        .foregroundColor(HQColor.textMuted)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .padding(.horizontal, HQMetric.gutter)
                .padding(.top, 20)
                .padding(.bottom, 24)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .hqScreenBackground()
        .sheetSizing(minHeight: 560)
    }
}

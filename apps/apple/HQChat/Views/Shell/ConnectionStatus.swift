import SwiftUI

/// The header every tab root wears: its name, and the connection chip with
/// the sheet it opens.
struct HQScreenHeader: View {
    let path: String
    @ObservedObject var appState: AppState
    var profileManager: ProfileManager?

    @State private var showingServerInfo = false

    var body: some View {
        VStack(spacing: 0) {
            HQPromptHeader(path: path) {
                ConnectionStatusChip(appState: appState) { showingServerInfo = true }
            }
            NoPrivateLinkNotice(appState: appState)
        }
        .sheet(isPresented: $showingServerInfo) {
            ServerInfoView(
                appState: appState,
                serverURL: ServerConfig.apiBaseURL
            )
        }
    }
}

/// The connection as a terminal readout, and the one way into the connection
/// sheet: a lit dot, a short code and a chevron, on a key. One control that is
/// always a button, not a chip that is only sometimes one with an unlabelled
/// server glyph beside it.
struct ConnectionStatusChip: View {
    @ObservedObject var appState: AppState
    /// Opens the connection sheet: the server, the state in words, reconnect.
    let onOpen: () -> Void

    var body: some View {
        let status = appState.connectionStatus
        let label = status.label(hide: appState.hideMode)
        Button(action: onOpen) {
            HStack(spacing: 6) {
                Circle()
                    .fill(status.indicatorColor)
                    .frame(width: 7, height: 7)
                    .shadow(color: status.indicatorColor.opacity(0.9), radius: 4)
                Text(status.terminalCode(hide: appState.hideMode))
                    .font(HQFont.mono(12, weight: .bold))
                    .tracking(1)
                    .lineLimit(1)
                    .fixedSize()
                    .foregroundColor(status.indicatorColor)
                Image(systemName: "chevron.down")
                    .font(.system(size: 10, weight: .heavy))
                    .foregroundColor(HQColor.textSecond)
            }
            .padding(.horizontal, 10)
            .frame(minHeight: 32)
            .background(HQColor.control)
            .overlay(Rectangle().stroke(status.indicatorColor.opacity(0.6), lineWidth: 1))
            .frame(minHeight: HQMetric.tap)
            .contentShape(Rectangle())
        }
        .buttonStyle(HQPressStyle())
        .accessibilityLabel("connection: \(label)")
        .accessibilityHint("shows the server and lets you reconnect")
        .help(label)
        .hqGlitch(on: status)
    }
}

extension AppState.ConnectionStatus {
    /// Short machine code for the prompt header.
    var terminalCode: String {
        switch self {
        case .authenticated:   return "SECURE"
        case .makingKeys:      return "KEYS.."
        case .connecting:      return "LINK.."
        case .connected:       return "AUTH.."
        case .disconnected:    return "DOWN"
        case .offline:         return "NO NET"
        case .error:           return "ERROR"
        }
    }

    /// Shared status colour for the toolbar dot and the info sheet.
    var indicatorColor: Color {
        switch self {
        case .authenticated:          return HQColor.green
        case .makingKeys, .connecting, .connected: return HQColor.warning
        case .disconnected:           return HQColor.textMuted
        case .offline:                return HQColor.textSecond
        case .error:                  return HQColor.danger
        }
    }

    /// Human-readable connection state for the info sheet.
    var label: String {
        switch self {
        case .authenticated:   return "Connected · end-to-end encrypted"
        case .makingKeys:      return "Making your keys…"
        case .connecting:      return "Connecting…"
        case .connected:       return "Authenticating…"
        case .disconnected:    return "Disconnected"
        case .offline:         return "No network"
        case .error:           return "Connection error"
        }
    }

    /// The link as hide mode names it; nil where a state reads the same in
    /// both modes (making keys, no network at all, an error).
    private var hideLink: TransportMode.Link? {
        switch self {
        case .authenticated: return .up
        case .connecting, .connected: return .connecting
        case .disconnected: return .down
        case .makingKeys, .offline, .error: return nil
        }
    }

    /// The code for the prompt header: in hide mode it names the mode.
    func terminalCode(hide: Bool) -> String {
        hide ? hideLink.map(TransportMode.code) ?? terminalCode : terminalCode
    }

    /// The state in words: in hide mode it names the mode.
    func label(hide: Bool) -> String {
        hide ? hideLink.map(TransportMode.label) ?? label : label
    }

    /// Hide mode has no link on a network that is there: after a while the app
    /// says so (`NoPrivateLinkNotice`).
    var lacksPrivateLink: Bool {
        switch self {
        case .connecting, .connected, .disconnected, .error: return true
        case .authenticated, .makingKeys, .offline: return false
        }
    }

    /// Whether a manual reconnect makes sense from this state.
    var canReconnect: Bool {
        switch self {
        case .disconnected, .error: return true
        default:                    return false
        }
    }
}

/// Hide mode left without a link: said under every tab's header, with the way
/// to the switch. Hide never falls back to a link a network could recognise,
/// and the app never changes mode by itself.
struct NoPrivateLinkNotice: View {
    @ObservedObject var appState: AppState
    @State private var shown = false

    private var down: Bool { appState.hideMode && appState.connectionStatus.lacksPrivateLink }

    var body: some View {
        VStack(spacing: 0) {
            // Always there, so the wait below runs while the notice is not.
            Color.clear.frame(height: 0).accessibilityHidden(true)
            if shown {
                HStack(alignment: .center, spacing: 10) {
                    Text(TransportMode.noPrivateLink)
                        .font(HQFont.ui(13))
                        .foregroundColor(HQColor.warning)
                        .fixedSize(horizontal: false, vertical: true)
                        .accessibilityIdentifier("no-private-link")
                    Spacer(minLength: 0)
                    Button("mode") { appState.selectedTab = .settings }
                        .buttonStyle(HQCompactButtonStyle())
                        .accessibilityIdentifier("no-private-link-mode")
                        .accessibilityHint("opens settings, where the mode is chosen")
                }
                .padding(.horizontal, HQMetric.gutter)
                .padding(.top, 6)
            }
        }
        .task(id: down) {
            shown = false
            guard down else { return }
            try? await Task.sleep(nanoseconds: UInt64(TransportMode.noPrivateLinkAfter * 1_000_000_000))
            if !Task.isCancelled { shown = true }
        }
    }
}

/// The connection in words: which server, its state, what protects the link,
/// and reconnect when that can help.
struct ServerInfoView: View {
    @ObservedObject var appState: AppState
    let serverURL: URL
    @Environment(\.dismiss) private var dismiss

    private var host: String { serverURL.host ?? serverURL.absoluteString }
    private var isSecure: Bool { (serverURL.scheme ?? "").hasSuffix("s") }

    var body: some View {
        let status = appState.connectionStatus
        VStack(spacing: 0) {
            HQSubScreenHeader(path: "server", closes: true) { dismiss() }
            ScrollView {
                VStack(spacing: 22) {
                    HStack(spacing: 12) {
                        Circle()
                            .fill(status.indicatorColor)
                            .frame(width: 12, height: 12)
                            .shadow(color: status.indicatorColor.opacity(0.9), radius: 6)
                        Text(status.label(hide: appState.hideMode))
                            .font(HQFont.ui(17, weight: .semibold))
                            .foregroundColor(HQColor.textPrimary)
                            .fixedSize(horizontal: false, vertical: true)
                        Spacer(minLength: 0)
                    }
                    .hqCard(padding: 16, accent: status.indicatorColor)
                    .accessibilityElement(children: .combine)

                    if status.canReconnect {
                        Button {
                            Task { await appState.connectToServer(force: true) }
                            dismiss()
                        } label: {
                            HStack(spacing: 9) {
                                Image(systemName: "arrow.clockwise").accessibilityHidden(true)
                                Text("reconnect")
                            }
                        }
                        .buttonStyle(HQPrimaryButtonStyle())
                        .accessibilityLabel("reconnect")
                    }

                    HQGroup(title: "server",
                            footer: isSecure
                                ? "the link is TLS-encrypted; messages are end-to-end encrypted with post-quantum HQC keys, so the server cannot read them."
                                : "⚠︎ this server uses an unencrypted transport.") {
                        HQInfoRow(label: "host", value: host)
                        HQRowDivider()
                        HQInfoRow(label: "address", value: serverURL.absoluteString)
                    }
                }
                .padding(HQMetric.gutter)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .hqScreenBackground()
        .sheetSizing(minWidth: 420, minHeight: 420)
    }
}

/// The macOS toolbar's connection indicator: a spinner while connecting, a
/// glyph otherwise, tappable when a retry can help.
struct ConnectionStatusButton: View {
    @ObservedObject var appState: AppState

    private var symbol: (name: String, spinning: Bool) {
        switch appState.connectionStatus {
        case .authenticated: return ("lock.fill", false)
        case .makingKeys, .connecting, .connected: return ("", true)
        case .disconnected: return ("wifi.slash", false)
        case .offline: return ("airplane", false)
        case .error: return ("exclamationmark.triangle.fill", false)
        }
    }

    var body: some View {
        let status = appState.connectionStatus
        let label = status.label(hide: appState.hideMode)
        Button {
            if status.canReconnect { Task { await appState.connectToServer(force: true) } }
        } label: {
            ZStack {
                if symbol.spinning {
                    ProgressView().controlSize(.small)
                } else {
                    Image(systemName: symbol.name)
                        .font(.system(size: 15, weight: .semibold))
                        .foregroundColor(status.indicatorColor)
                }
            }
            .frame(width: 30, height: 30)
            .background(status.indicatorColor.opacity(0.12))
            .clipShape(Circle())
            .overlay(Circle().stroke(status.indicatorColor.opacity(0.4), lineWidth: 1))
        }
        .buttonStyle(.plain)
        .disabled(!status.canReconnect)
        .help(status.canReconnect ? "\(label) — click to reconnect" : label)
    }
}

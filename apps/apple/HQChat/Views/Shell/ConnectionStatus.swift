import SwiftUI

/// The header every tab root wears: its name, and the connection chip with
/// the sheet it opens.
struct HQScreenHeader: View {
    let path: String
    @ObservedObject var appState: AppState
    var profileManager: ProfileManager?

    @State private var showingServerInfo = false

    var body: some View {
        HQPromptHeader(path: path) {
            ConnectionStatusChip(appState: appState) { showingServerInfo = true }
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
/// sheet: a lit dot, a short code and a chevron, on a key. It used to be two
/// controls — a chip that was only sometimes a button, and an unlabelled
/// server glyph beside it — and neither looked pressable.
struct ConnectionStatusChip: View {
    @ObservedObject var appState: AppState
    /// Opens the connection sheet: the server, the state in words, reconnect.
    let onOpen: () -> Void

    var body: some View {
        let status = appState.connectionStatus
        Button(action: onOpen) {
            HStack(spacing: 6) {
                Circle()
                    .fill(status.indicatorColor)
                    .frame(width: 7, height: 7)
                    .shadow(color: status.indicatorColor.opacity(0.9), radius: 4)
                Text(status.terminalCode)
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
        .accessibilityLabel("connection: \(status.label)")
        .accessibilityHint("shows the server and lets you reconnect")
        .help(status.label)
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

    /// Whether a manual reconnect makes sense from this state.
    var canReconnect: Bool {
        switch self {
        case .disconnected, .error: return true
        default:                    return false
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
                        Text(status.label)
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
        .help(status.canReconnect ? "\(status.label) — click to reconnect" : status.label)
    }
}

import SwiftUI

/// The message field and send button, or a read-only notice for a vanished or
/// blocked contact. Always shown otherwise: sending is what opens a session.
struct ChatComposer: View {
    let friend: Contact
    @Binding var text: String
    let isSending: Bool
    var focused: FocusState<Bool>.Binding
    let onSend: () -> Void
    /// Opens the photo and video picker; nil while a pick is being prepared.
    var onAttach: (() -> Void)?

    var body: some View {
        // A vanished identity has no key and no topic; a blocked one's topic is refused.
        if friend.isVanished {
            ReadOnlyNotice(
                title: "you can't reply to this identity",
                detail: "@\(friend.username) signs in with a different key now, which makes them a separate contact. Open that one to keep talking."
            )
        } else if friend.isBlocked {
            ReadOnlyNotice(
                title: "you blocked this contact",
                detail: "nothing can be sent to @\(friend.username), and they can't add you again. unblock them from contacts to start over."
            )
        } else {
            HStack(alignment: .bottom, spacing: 8) {
                attachButton
                field
                sendButton
            }
        }
    }

    private var isFocused: Bool { focused.wrappedValue }
    private var hasText: Bool { !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }

    private var field: some View {
        HStack(alignment: .center, spacing: 8) {
            Text(">")
                .font(HQFont.mono(16, weight: .bold))
                .foregroundColor(isFocused ? HQColor.greenBright : HQColor.textSecond)
                .accessibilityHidden(true)

            TextField("type a message…", text: $text,
                      prompt: Text("type a message…").foregroundColor(HQColor.textDim), axis: .vertical)
                .textFieldStyle(.plain)
                .font(HQFont.ui(16))
                .foregroundColor(HQColor.textPrimary)
                .lineLimit(1...5)
                // What is typed here is the message: nothing learns from it.
                .hqPrivateTextEntry(capitalize: true)
                .focused(focused)
                .accessibilityLabel("message")
                .padding(.vertical, 10)
        }
        .frame(maxWidth: .infinity)
        .hqFieldBox(focused: isFocused, minHeight: HQMetric.tap)
        .contentShape(Rectangle())
        // Never disabled while a message goes: that would close the keyboard.
        .onTapGesture { focused.wrappedValue = true }
    }

    private var attachButton: some View {
        HQIconButton(systemName: "photo.on.rectangle.angled", label: "send a photo or video") { onAttach?() }
            .disabled(onAttach == nil || isSending)
            .accessibilityIdentifier("attach")
    }

    private var sendButton: some View {
        Button(action: onSend) {
            if isSending {
                ProgressView()
                    .controlSize(.small)
                    .frame(width: HQMetric.tap, height: HQMetric.tap)
                    .background(HQColor.control)
                    .overlay(Rectangle().stroke(HQColor.controlBorder, lineWidth: 1))
            } else {
                HQIconCap(systemName: "paperplane.fill", solid: true)
                    .shadow(color: hasText ? HQColor.green.opacity(0.5) : .clear, radius: 10)
            }
        }
        .buttonStyle(HQPressStyle())
        .disabled(isSending || !hasText)
        .accessibilityLabel("send")
    }
}

/// Why nothing can be sent here, in place of the composer.
struct ReadOnlyNotice: View {
    let title: String
    let detail: String

    var body: some View {
        VStack(spacing: 4) {
            Text(title)
                .font(HQFont.mono(13.5, weight: .semibold))
                .foregroundColor(HQColor.textPrimary)
            Text(detail)
                .font(HQFont.ui(13.5))
                .foregroundColor(HQColor.textSecond)
                .multilineTextAlignment(.center)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 6)
        .accessibilityElement(children: .combine)
    }
}

import SwiftUI
#if os(iOS)
import UIKit
#else
import AppKit
#endif

/// The system's clipboard.
enum Pasteboard {
    static func copy(_ text: String) {
        #if os(iOS)
        UIPasteboard.general.string = text
        #else
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
        #endif
    }
}

/// A message bubble's fill and stroke, in one place.
enum HQBubble {
    static func fill(outgoing: Bool) -> AnyShapeStyle {
        outgoing
        ? AnyShapeStyle(HQColor.green.opacity(0.20))
        : AnyShapeStyle(Color.white.opacity(0.05))
    }

    static func stroke(outgoing: Bool) -> Color {
        outgoing ? HQColor.green.opacity(0.55) : Color.white.opacity(0.18)
    }
}

struct MessageBubble: View {
    let message: ChatMessage
    /// Called when the user taps a failed message. Nil where retry doesn't
    /// apply (previews, read-only contexts).
    var onRetry: (() -> Void)?
    /// Reports this message; nil on outgoing messages and in previews.
    var onReport: (() -> Void)?
    /// The file the message carries, drawn above its text; nil in previews.
    var attachment: AnyView?
    /// Said after the time on an outgoing message, before the delivery glyph:
    /// in a group, how many members it reached.
    var status: String?
    
    /// The delivery state in words, beside its glyph: a small mark alone says nothing.
    private var deliveryDescription: String {
        switch message.deliveryStatus {
        case .sending:   return "sending"
        case .sent:      return "sent"
        case .delivered: return "delivered"
        case .queued:    return "queued"
        case .failed:    return "not sent"
        }
    }

    /// Delivery state glyph shown after the timestamp on outgoing messages.
    @ViewBuilder
    private var deliveryIcon: some View {
        switch message.deliveryStatus {
        case .sending:
            Image(systemName: "clock").font(.caption).foregroundColor(HQColor.textSecond)
        case .sent:
            Image(systemName: "checkmark").font(.caption).foregroundColor(HQColor.textSecond)
        case .delivered:
            Image(systemName: "checkmark.circle.fill").font(.caption).foregroundColor(HQColor.green)
        case .queued:
            Image(systemName: "clock.badge.questionmark")
                .font(.caption)
                .foregroundColor(HQColor.warning)
        case .failed:
            Image(systemName: "exclamationmark.circle.fill")
                .font(.caption)
                .foregroundColor(HQColor.danger)
        }
    }
    
    /// The bubble, with its pressable area grown to at least 44pt and aligned
    /// to its own side, so short messages can be long-pressed.
    @ViewBuilder
    private var bubble: some View {
        if let attachment {
            VStack(alignment: message.isOutgoing ? .trailing : .leading, spacing: 6) {
                attachment
                if !message.content.isEmpty { text }
            }
        } else if message.unsupportedAttachment {
            VStack(alignment: .leading, spacing: 6) {
                Text("something this version can't show")
                    .font(HQFont.mono(13))
                    .foregroundColor(HQColor.textSecond)
                if !message.content.isEmpty { text }
            }
        } else {
            text
        }
    }

    private var text: some View {
        Text(message.content)
            .font(HQFont.ui(16))
            .foregroundColor(message.isOutgoing ? HQColor.inkOnGreenBubble : HQColor.inkOnGreyBubble)
            .padding(.horizontal, 14)
            .padding(.vertical, 10)
            .background(HQBubble.fill(outgoing: message.isOutgoing))
            // Solid underneath, so the text is never read through the backdrop.
            .background(HQColor.surface)
            .clipShape(Rectangle())
            .overlay(
                Rectangle()
                    .stroke(HQBubble.stroke(outgoing: message.isOutgoing), lineWidth: 1)
            )
            .frame(minWidth: 44, minHeight: 44,
                   alignment: message.isOutgoing ? .trailing : .leading)
            .contentShape(Rectangle())
    }

    var body: some View {
        HStack {
            if message.isOutgoing {
                Spacer()
            }

            VStack(alignment: message.isOutgoing ? .trailing : .leading, spacing: 4) {
                // An empty `.contextMenu` still captures the long press, so a
                // bubble with nothing to offer has none.
                if onReport != nil || !message.content.isEmpty {
                    bubble.contextMenu {
                        if !message.content.isEmpty {
                            Button { Pasteboard.copy(message.content) } label: {
                                Label("copy", systemImage: "doc.on.doc")
                            }
                        }
                        if let onReport {
                            Button(role: .destructive, action: onReport) {
                                Label("report", systemImage: "flag")
                            }
                        }
                    }
                } else {
                    bubble
                }

                HStack(spacing: 4) {
                    Text(message.timestamp, style: .time)
                        .font(HQFont.mono(12))
                        .foregroundColor(HQColor.textSecond)
                    if message.isOutgoing {
                        Text("· \(status ?? deliveryDescription)")
                            .font(HQFont.mono(12))
                            .foregroundColor(HQColor.textSecond)
                    }
                    if message.isOutgoing {
                        deliveryIcon
                    }
                }
                .accessibilityElement(children: .combine)
                .accessibilityLabel(message.isOutgoing
                    ? "\(message.timestamp.formatted(date: .omitted, time: .shortened)), \(status ?? deliveryDescription)"
                    : message.timestamp.formatted(date: .omitted, time: .shortened))

                if message.isOutgoing, message.deliveryStatus == .failed, let onRetry {
                    // A key under the bubble: a failed message is the one thing
                    // in a transcript that needs a press.
                    Button(action: onRetry) {
                        HStack(spacing: 6) {
                            Image(systemName: "arrow.clockwise")
                            Text("retry")
                        }
                    }
                    .buttonStyle(HQCompactButtonStyle(look: .danger))
                    .accessibilityLabel("retry sending this message")
                }
            }
            .frame(maxWidth: 310, alignment: message.isOutgoing ? .trailing : .leading)
            
            if !message.isOutgoing {
                Spacer()
            }
        }
    }
}

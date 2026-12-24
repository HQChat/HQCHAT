import Foundation
import HQChatCore

/// One message as the screens show it. The core stores it sealed; this copy
/// lives in memory while a conversation or its preview is on screen.
struct ChatMessage: Identifiable, Hashable {
    enum DeliveryStatus: Hashable {
        case sending   // sealing, or waiting for the link
        case sent      // the broker took it
        case delivered // the recipient's receipt arrived
        case queued    // recipient offline; the broker holds it
        case failed    // never left this device; retryable

        /// It left this device: a secure session with the friend exists.
        var gotThrough: Bool { self == .sent || self == .delivered || self == .queued }
    }

    /// The message id, shared by both sides.
    var id: String
    /// The friend the conversation is with.
    var peer: String
    var isOutgoing: Bool
    var content: String
    var timestamp: Date
    /// Where an outgoing message has got to; `.sent` for received ones.
    var deliveryStatus: DeliveryStatus
    /// The file it carries: its kind, size and sender's preview, never its key.
    var attachment: MediaSummary? = nil
    /// It carries a file of a type this version can't show.
    var unsupportedAttachment = false
    /// The group it was written in; then `peer` is whoever wrote it.
    var group: String? = nil
    /// Messages of this sender in this group that never arrived before it.
    var missed = 0
    /// In a group: how many members confirmed an outgoing message, of how
    /// many it was sealed for.
    var delivered = 0
    var recipients = 0
}

extension ChatMessage {
    init(_ m: HQChatCore.Message) {
        var media: MediaSummary?
        var unsupported = false
        switch m.attachment {
        case let .media(summary): media = summary
        case .unsupported: unsupported = true
        case nil: break
        }
        self.init(id: m.msgId, peer: m.peer, isOutgoing: m.outgoing, content: m.text,
                  timestamp: Date(milliseconds: m.at),
                  deliveryStatus: m.delivery.map(DeliveryStatus.init) ?? .sent,
                  attachment: media, unsupportedAttachment: unsupported,
                  group: m.group, missed: Int(m.missed), delivered: Int(m.delivered), recipients: Int(m.recipients))
    }
}

extension ChatMessage.DeliveryStatus {
    init(_ d: Delivery) {
        switch d {
        case .sending: self = .sending
        case .queued: self = .queued
        case .sent: self = .sent
        case .delivered: self = .delivered
        case .failed: self = .failed
        }
    }
}

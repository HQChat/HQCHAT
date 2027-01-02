import Foundation

/// Events put from any thread, handed on one at a time in the order they
/// were put.
///
/// A task per event gives no order between the tasks: two chunks of one
/// connection, read back to back, could reach the engine the wrong way
/// round. Here one task reads one stream, so what was put first is taken
/// first, and the next is not taken until `take` has returned.
public final class Inbox<Event: Sendable>: Sendable {
    private let feed: AsyncStream<Event>.Continuation
    private let reader: Task<Void, Never>

    public init(_ take: @escaping @Sendable (Event) async -> Void) {
        let (stream, feed) = AsyncStream<Event>.makeStream()
        self.feed = feed
        reader = Task {
            for await event in stream {
                await take(event)
            }
        }
    }

    /// Adds an event behind those already put.
    public func put(_ event: Event) {
        feed.yield(event)
    }

    deinit {
        feed.finish()
    }
}

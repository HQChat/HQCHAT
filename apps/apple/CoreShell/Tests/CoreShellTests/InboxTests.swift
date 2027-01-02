import XCTest
@testable import CoreShell

/// What reached the reader, in the order it came.
private actor Taken {
    private(set) var all: [Int] = []
    func add(_ n: Int) { all.append(n) }
}

final class InboxTests: XCTestCase {
    private func eventually(_ what: String, _ done: () async -> Bool) async throws {
        for _ in 0..<500 {
            if await done() { return }
            try await Task.sleep(nanoseconds: 10_000_000)
        }
        XCTFail("timed out waiting for \(what)")
    }

    // A connection reads two chunks back to back and reports each from its
    // own queue. They must reach the engine in that order.
    func testNumberedChunksPutFromOneQueueAreTakenInOrder() async throws {
        let count = 50_000
        let taken = Taken()
        let inbox = Inbox<Int> { await taken.add($0) }
        let queue = DispatchQueue(label: "a connection")
        queue.async {
            for n in 0..<count { inbox.put(n) }
        }
        try await eventually("every chunk") { await taken.all.count == count }
        let all = await taken.all
        XCTAssertEqual(all.first, 0)
        XCTAssertEqual(all.last, count - 1)
        XCTAssertTrue(zip(all, all.dropFirst()).allSatisfy { $0 < $1 }, "out of order")
    }

    // The next event is not taken while the reader is still on this one.
    func testAnEventWaitsForTheOneBeforeItToBeDone() async throws {
        let taken = Taken()
        let inbox = Inbox<Int> { n in
            if n == 0 { try? await Task.sleep(nanoseconds: 50_000_000) }
            await taken.add(n)
        }
        inbox.put(0)
        inbox.put(1)
        try await eventually("both") { await taken.all.count == 2 }
        let all = await taken.all
        XCTAssertEqual(all, [0, 1])
    }

    // An inbox nobody holds stops reading: what it read for is let go.
    func testAnInboxNobodyHoldsLetsGoOfItsReader() async throws {
        final class Held: Sendable {}
        weak var held: Held?
        do {
            let strong = Held()
            held = strong
            let inbox = Inbox<Int> { _ in _ = strong }
            inbox.put(1)
        }
        try await eventually("the reader to end") { held == nil }
    }
}

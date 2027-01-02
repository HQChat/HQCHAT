import HQChatCore
import XCTest
@testable import CoreShell

@MainActor
final class ActionAnswersTests: XCTestCase {
    private func outcome(_ work: @escaping @MainActor () async throws -> Void) -> Task<String, Never> {
        Task { @MainActor in
            do {
                try await work()
                return "done"
            } catch let refusal as ActionAnswers.Refusal {
                return "refused \(refusal.status) \(refusal.code)"
            } catch is ActionAnswers.NoAnswer {
                return "no answer"
            } catch {
                return "\(error)"
            }
        }
    }

    func testACommandsNumberIsReadFromItsEffects() {
        let effects: [Effect] = [
            .friendsChanged,
            .actionStarted(action: .block, ask: 4),
            .actionStarted(action: .invite, ask: 5),
        ]
        XCTAssertEqual(ActionAnswers.ask(of: .invite, in: effects), 5)
        XCTAssertEqual(ActionAnswers.ask(of: .block, in: effects), 4)
        XCTAssertNil(ActionAnswers.ask(of: .remove, in: effects))
    }

    // Two blocks under way at once; the server answers the second first.
    func testTwoActionsOfOneKindEachGetTheirOwnAnswerWhenTheAnswersCross() async {
        let answers = ActionAnswers()
        let first = outcome { try await answers.answer(to: .block, ask: 1) }
        let second = outcome { try await answers.answer(to: .block, ask: 2) }
        await Task.yield()
        answers.take(.actionFailed(action: .block, status: 404, code: "USER_NOT_FOUND", ask: 2))
        answers.take(.actionDone(action: .block, ask: 1))
        let (a, b) = (await first.value, await second.value)
        XCTAssertEqual(a, "done")
        XCTAssertEqual(b, "refused 404 USER_NOT_FOUND")
    }

    // The answer can be in before the caller has read its number.
    func testAnAnswerThatCameFirstIsKeptForWhoeverWaitsForIt() async {
        let answers = ActionAnswers()
        answers.take(.actionDone(action: .invite, ask: 7))
        answers.take(.actionFailed(action: .invite, status: 0, code: "", ask: 8))
        let a = await outcome { try await answers.answer(to: .invite, ask: 7) }.value
        let b = await outcome { try await answers.answer(to: .invite, ask: 8) }.value
        XCTAssertEqual(a, "done")
        XCTAssertEqual(b, "refused 0 ")
    }

    // A report that blocks: both answers carry the report's number.
    func testOneNumberCanAnswerTwoActions() async {
        let answers = ActionAnswers()
        answers.take(.actionDone(action: .report, ask: 3))
        answers.take(.actionFailed(action: .block, status: 500, code: "", ask: 3))
        let report = await outcome { try await answers.answer(to: .report, ask: 3) }.value
        let block = await outcome { try await answers.answer(to: .block, ask: 3) }.value
        XCTAssertEqual(report, "done")
        XCTAssertEqual(block, "refused 500 ")
    }

    func testAnAnswerThatNeverComesEndsTheWait() async {
        let answers = ActionAnswers(patience: 20_000_000)
        let waited = await outcome { try await answers.answer(to: .accept, ask: 1) }.value
        XCTAssertEqual(waited, "no answer")
    }

    // The late answer of a waiter that gave up is not the next one's.
    func testAnAnswerThatComesAfterItsWaiterGaveUpReachesNobodyElse() async {
        let answers = ActionAnswers(patience: 20_000_000)
        _ = await outcome { try await answers.answer(to: .accept, ask: 1) }.value
        let next = outcome { try await answers.answer(to: .accept, ask: 2) }
        await Task.yield()
        answers.take(.actionFailed(action: .accept, status: 409, code: "GONE", ask: 1))
        answers.take(.actionDone(action: .accept, ask: 2))
        let second = await next.value
        XCTAssertEqual(second, "done")
    }

    // What the core did on its own is kept for nobody, and only the latest
    // answers with no waiter are kept at all.
    func testAnswersNobodyWaitsForDoNotPileUp() async {
        let answers = ActionAnswers(patience: 20_000_000)
        answers.take(.actionDone(action: .publishPrekeys, ask: 0))
        let own = await outcome { try await answers.answer(to: .publishPrekeys, ask: 0) }.value
        XCTAssertEqual(own, "no answer")

        for ask in 1...40 {
            answers.take(.actionDone(action: .registerPush, ask: UInt64(ask)))
        }
        let old = await outcome { try await answers.answer(to: .registerPush, ask: 1) }.value
        let recent = await outcome { try await answers.answer(to: .registerPush, ask: 40) }.value
        XCTAssertEqual(old, "no answer")
        XCTAssertEqual(recent, "done")
        // Anything that is not an answer is left alone.
        answers.take(.friendsChanged)
    }
}

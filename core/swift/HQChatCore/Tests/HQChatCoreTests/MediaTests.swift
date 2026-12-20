// The media path the Apple app takes, through the bindings: the sandbox as
// in-process WebAssembly, and the safety engine on the classifier this
// package ships.

import Foundation
import HQChatCore
import XCTest

final class MediaTests: XCTestCase {
    /// A width × height RGBA8 picture of one colour.
    private func flat(_ w: UInt32, _ h: UInt32, _ rgba: [UInt8]) -> Data {
        Data((0 ..< Int(w * h)).flatMap { _ in rgba })
    }

    func testTheSandboxRunsInThisProcess() throws {
        XCTAssertTrue(mediaWasmAvailable())
        let echo = try mediaRunWasm(job: .selfTest, input: Data("ping".utf8), limits: mediaDefaultLimits())
        XCTAssertEqual(echo, .bytes(bytes: Data("ping".utf8)))
    }

    func testAPhotoGoesThroughTheSandboxBothWays() throws {
        let input = try mediaImageInput(width: 64, height: 48, rgba: flat(64, 48, [200, 120, 40, 255]))
        guard case let .bytes(jpeg) = try mediaRunWasm(job: .encodeJpeg, input: input, limits: mediaDefaultLimits())
        else { return XCTFail("no JPEG") }
        XCTAssertEqual(Array(jpeg.prefix(2)), [0xFF, 0xD8])
        guard case let .image(w, h, pixels) = try mediaRunWasm(job: .decodeJpeg, input: jpeg, limits: mediaDefaultLimits())
        else { return XCTFail("no picture") }
        XCTAssertEqual([w, h], [64, 48])
        XCTAssertEqual(pixels.count, 64 * 48 * 4)
    }

    func testGarbageIsRefused() {
        XCTAssertThrowsError(try mediaRunWasm(job: .decodeJpeg, input: Data(repeating: 7, count: 512),
                                              limits: mediaDefaultLimits()))
    }

    func testTheShippedClassifierLoadsAndRates() throws {
        let engine = try SafetyEngine(model: try SafetyModel.bytes())
        let verdict = try engine.review(width: 224, height: 224, rgba: flat(224, 224, [90, 140, 200, 255]))
        XCTAssertEqual(verdict.tier, .clear)
        XCTAssertGreaterThan(verdict.views, 0)
        XCTAssertThrowsError(try SafetyEngine(model: Data("not the model".utf8)))
    }
}

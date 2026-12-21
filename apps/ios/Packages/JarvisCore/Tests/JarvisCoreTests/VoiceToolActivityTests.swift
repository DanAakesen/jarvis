import Foundation
import XCTest
@testable import JarvisCore

final class VoiceToolActivityTests: XCTestCase {
    func testToolEventsDecodeAndABadOneIsIgnoredLikeAnyUnknownEvent() {
        XCTAssertEqual(
            VoiceServerMessage.decode(#"{"type":"jarvis.voice.tool.started","toolCallId":"tool_ab","running":1}"#),
            .toolStarted(toolCallID: "tool_ab", running: 1)
        )
        XCTAssertEqual(
            VoiceServerMessage.decode(#"{"type":"jarvis.voice.tool.finished","toolCallId":"tool_ab","running":0}"#),
            .toolFinished(toolCallID: "tool_ab", running: 0)
        )
        let missingCount = #"{"type":"jarvis.voice.tool.started","toolCallId":"tool_ab"}"#
        XCTAssertEqual(VoiceServerMessage.decode(missingCount), .unknown(type: "jarvis.voice.tool.started", raw: missingCount))
    }

    func testActingSurvivesRepeatsAndReorderingAndALostFinishLapses() {
        let start = Date(timeIntervalSince1970: 1_000)
        var activity = VoiceToolActivity()
        XCTAssertFalse(activity.isRunning(at: start))

        // Two tools, the first start repeated; the first finish still leaves one running.
        activity.started("a", running: 1, at: start)
        activity.started("a", running: 1, at: start)
        activity.started("b", running: 2, at: start)
        activity.finished("a", running: 1, at: start)
        activity.finished("a", running: 1, at: start)
        XCTAssertTrue(activity.isRunning(at: start))
        activity.finished("b", running: 0, at: start)
        XCTAssertFalse(activity.isRunning(at: start))

        // A finish that overtakes its start: the late start does not turn acting back on.
        activity.finished("c", running: 0, at: start)
        activity.started("c", running: 1, at: start)
        XCTAssertFalse(activity.isRunning(at: start))

        // A finish that never comes lapses after the timeout; a reset clears it at once.
        activity.started("d", running: 1, at: start)
        XCTAssertTrue(activity.isRunning(at: start.addingTimeInterval(VoiceToolActivity.timeout - 1)))
        XCTAssertFalse(activity.isRunning(at: start.addingTimeInterval(VoiceToolActivity.timeout)))
        activity.started("e", running: 1, at: start)
        activity.reset()
        XCTAssertFalse(activity.isRunning(at: start))
    }
}

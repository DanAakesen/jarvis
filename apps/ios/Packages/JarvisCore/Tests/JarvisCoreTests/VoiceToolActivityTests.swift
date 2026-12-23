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

    func testAQuickToolIsShownAsWorkingForAMomentAndNothingThatDidNotStartIs() {
        // #2498 test 11: a 150 ms weather lookup is seen; a long workspace step shows until it finishes.
        let start = Date(timeIntervalSince1970: 1_000)
        let moment = start.addingTimeInterval(VoiceToolActivity.minimumShown)
        var activity = VoiceToolActivity()
        activity.started("weather", running: 1, at: start)
        activity.finished("weather", running: 0, at: start.addingTimeInterval(0.15))
        let after = start.addingTimeInterval(0.2)
        XCTAssertFalse(activity.isRunning(at: after))
        XCTAssertTrue(activity.isShown(at: after))
        XCTAssertEqual(activity.shownChangesAt(after), moment)
        XCTAssertFalse(activity.isShown(at: moment))
        XCTAssertNil(activity.shownChangesAt(moment))

        activity.started("workspace", running: 1, at: start.addingTimeInterval(5))
        XCTAssertTrue(activity.isShown(at: start.addingTimeInterval(9)))
        activity.finished("workspace", running: 0, at: start.addingTimeInterval(9.7))
        XCTAssertFalse(activity.isShown(at: start.addingTimeInterval(9.7)))

        // A start that arrives after its own finish shows nothing, and a reset clears a moment at once.
        activity.finished("late", running: 0, at: start.addingTimeInterval(10))
        activity.started("late", running: 1, at: start.addingTimeInterval(10))
        XCTAssertFalse(activity.isShown(at: start.addingTimeInterval(10)))
        activity.started("ended", running: 1, at: start.addingTimeInterval(11))
        activity.reset()
        XCTAssertFalse(activity.isShown(at: start.addingTimeInterval(11)))
    }

    func testALiveCallsRunningWorkShowsWorkingUntilNoneIsLeft() {
        let start = Date(timeIntervalSince1970: 1_000)
        var activity = VoiceToolActivity()
        activity.runs([], at: start)
        XCTAssertEqual(activity, VoiceToolActivity(), "nothing running changes nothing")

        activity.runs(["lookup"], at: start)
        activity.runs(["typed"], at: start.addingTimeInterval(2))
        XCTAssertTrue(activity.isRunning(at: start.addingTimeInterval(2)), "one ended, another still runs")
        activity.runs(["typed"], at: start.addingTimeInterval(60))
        XCTAssertFalse(activity.isRunning(at: start.addingTimeInterval(2 + VoiceToolActivity.timeout)),
                       "the same set again does not keep lost work alive")
        activity.runs([], at: start.addingTimeInterval(61))
        XCTAssertFalse(activity.isShown(at: start.addingTimeInterval(61)))

        // A reconnect resets; work still running is shown again when the call returns.
        activity.runs(["kept"], at: start.addingTimeInterval(70))
        activity.reset()
        activity.runs(["kept"], at: start.addingTimeInterval(80))
        XCTAssertTrue(activity.isRunning(at: start.addingTimeInterval(80)))
    }
}

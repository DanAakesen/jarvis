import Foundation
import XCTest
@testable import JarvisCore

final class JarvisProactiveWakesTests: XCTestCase {
    func testWakesDecodeWithUnknownCodesAsNeutralLinesAndABadRowLeftOut() throws {
        let body = #"{"wakes":["#
            + #"{"id":"w2","at":"2026-12-13T08:05:00.000Z","trigger":"calendar_change","eventCount":3,"outcomes":["#
            + #"{"code":"running","line":"Still working","count":1},"#
            + #"{"code":"quiet","line":"Nothing worth telling you","count":2,"reason":"duplicate"},"#
            + #"{"code":"teleported","line":"Moved a meeting to the moon","count":1},"#
            + #"{"code":"calendar","line":"","count":1}],"messages":[{"id":"m1","text":"Your 9:00 moved."}]},"#
            + #"{"id":"bad"},"#
            + #"{"id":"w1","at":"2026-12-13T07:00:00Z","trigger":"morning","eventCount":0,"outcomes":[],"messages":[]}"#
            + #"]}"#
        let envelope = try JSONDecoder().decode(WakesEnvelope.self, from: Data(body.utf8))
        let wakes = envelope.wakes.elements
        XCTAssertEqual(wakes.map(\.id), ["w2", "w1"])

        let wake = wakes[0]
        XCTAssertTrue(wake.isRunning)
        XCTAssertEqual(wake.triggerTitle, "Calendar change")
        XCTAssertEqual(wake.outcomes.map(\.kind), [.running, .quiet, .other, .done])
        XCTAssertEqual(wake.outcomes.map { JarvisProactiveWake.text(for: $0) },
                       ["Still working", "Nothing worth telling you ×2", "Moved a meeting to the moon", "calendar"])
        XCTAssertEqual(wake.outcomes[1].reason, "duplicate")
        XCTAssertEqual(wake.messages.first?.text, "Your 9:00 moved.")
        XCTAssertNotNil(wake.date)

        XCTAssertFalse(wakes[1].isRunning)
        XCTAssertEqual(wakes[1].triggerTitle, "Morning")
    }

    func testOpeningProactiveSettingsProducesNoAutomaticSaveWhenOffOrPaused() {
        let sources = JarvisProactiveSourceID.allCases.map {
            JarvisProactiveToggle(id: $0, enabled: $0 != .x && $0 != .location)
        }
        let config = JarvisProactiveConfig(
            paused: true,
            monthlyBudgetDkk: 50,
            backgroundTurnsPerDay: 12,
            sources: sources,
            newsFeeds: [],
            brainInstructions: nil
        )
        var editor = JarvisProactiveSettingsEditor(settings: config)
        XCTAssertFalse(editor.isDirty)
        XCTAssertFalse(editor.canConfirm)
        XCTAssertNil(editor.beginSave(), "Opening Proactive Settings must never produce an automatic PATCH")
        XCTAssertEqual(editor.state, .idle)

        // Reloading with newer server revision still emits no save when untouched.
        let reloaded = JarvisProactiveConfig(
            paused: true,
            monthlyBudgetDkk: 50,
            backgroundTurnsPerDay: 12,
            sources: sources,
            revision: String(repeating: "b", count: 64)
        )
        editor.rebase(onto: reloaded)
        XCTAssertFalse(editor.isDirty)
        XCTAssertNil(editor.beginSave())
    }
}

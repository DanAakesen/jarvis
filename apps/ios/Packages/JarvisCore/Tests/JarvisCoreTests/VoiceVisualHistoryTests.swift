import XCTest
@testable import JarvisCore

final class VoiceVisualHistoryTests: XCTestCase {
    func testNewArrivalTakesFocusWhileEarlierVisualsRemainInOrder() throws {
        var history = VoiceVisualHistory()
        let first = try visual("first")
        let second = try visual("second")
        let third = try visual("third")
        history.present(first)
        history.present(second)
        history.select(first.id)
        history.present(third)

        XCTAssertEqual(history.entries, [first, second, third])
        XCTAssertEqual(history.selectedID, third.id)
        history.select(second.id)
        XCTAssertEqual(history.selectedID, second.id)
    }

    func testUpdatesReplaceTheExistingPageAndDismissalFallsBackToANeighbour() throws {
        var history = VoiceVisualHistory()
        let first = try visual("first")
        let second = try visual("second")
        let update = try visual("first", text: "Updated")
        history.present(first)
        history.present(second)
        history.present(update)

        XCTAssertEqual(history.entries, [update, second])
        XCTAssertEqual(history.selectedID, first.id)
        history.dismiss(first.id)
        history.select(first.id)
        XCTAssertEqual(history.entries, [second])
        XCTAssertEqual(history.selectedID, second.id)
        history.dismiss(second.id)
        XCTAssertNil(history.selectedID)
    }

    func testRelativeCommandsFollowManualFocusAndCloseOnlyTheSelectedResult() throws {
        var history = VoiceVisualHistory()
        XCTAssertFalse(history.apply(.close))
        for id in ["forecast", "rain", "walk"] { history.present(try visual(id)) }
        XCTAssertFalse(history.apply(.next))
        history.select("forecast")
        XCTAssertFalse(history.apply(.previous))
        XCTAssertTrue(history.apply(.next))
        XCTAssertEqual(history.selected?.id, "rain")
        XCTAssertTrue(history.apply(.close))
        XCTAssertEqual(history.entries.map(\.id), ["forecast", "walk"])
        XCTAssertEqual(history.selected?.id, "walk")
        XCTAssertTrue(history.apply(.previous))
        XCTAssertEqual(history.selected?.id, "forecast")
        XCTAssertTrue(history.apply(.close))
        XCTAssertTrue(history.apply(.close))
        XCTAssertNil(history.selected)
        XCTAssertFalse(history.apply(.next))
    }

    func testClosedWindowsRemainAvailableOnlyInsideTheirCall() throws {
        var history = VoiceVisualHistory()
        let first = try visual("one"), second = try visual("two")
        history.present(first)
        history.present(second)
        history.dismissAll()
        XCTAssertNil(history.selected)
        XCTAssertEqual(history.windows, [first, second])
        history.present(second)
        history.present(first)
        XCTAssertEqual(history.entries, [first, second])
        XCTAssertEqual(history.selectedID, first.id)
        XCTAssertTrue(VoiceVisualHistory().windows.isEmpty)
    }

    func testResizeAndMinimizeSwipesRequireDominantVerticalTravel() {
        XCTAssertEqual(VoiceVerticalSwipe(translation: CGSize(width: 10, height: -45), minimumDistance: 32), .up)
        XCTAssertEqual(VoiceVerticalSwipe(translation: CGSize(width: -12, height: 32), minimumDistance: 32), .down)
        XCTAssertNil(VoiceVerticalSwipe(translation: CGSize(width: 0, height: 31), minimumDistance: 32))
        XCTAssertNil(VoiceVerticalSwipe(translation: CGSize(width: -60, height: -35), minimumDistance: 32))
        XCTAssertNil(VoiceVerticalSwipe(translation: CGSize(width: 50, height: 50), minimumDistance: 32))
    }

    func testFollowUpPreviousResultOnlyMarksPreExistingUnchangedWindows() throws {
        var history = VoiceVisualHistory()
        let first = try visual("weather", text: "Hourly forecast")
        let second = try visual("rain", text: "Rainfall")
        let running = try visual("live", text: "Updating", status: "running")

        // First presentation while tool work is already active is fresh, never a previous result.
        history.setToolWorkActive(true)
        history.present(first)
        XCTAssertFalse(history.isPreviousResult(first))

        // Work ends: still not a previous result.
        history.setToolWorkActive(false)
        XCTAssertFalse(history.isPreviousResult(first))

        // A running placeholder present before follow-up work starts is also not marked previous.
        history.present(running)
        history.setToolWorkActive(true)
        XCTAssertTrue(history.isPreviousResult(first))
        XCTAssertFalse(history.isPreviousResult(running))

        // A brand-new sibling presented during active work is fresh while the older sibling stays previous.
        history.present(second)
        XCTAssertFalse(history.isPreviousResult(second))
        XCTAssertTrue(history.isPreviousResult(first))

        // Updating the same ID with new content OR identical content clears its previous-result tag.
        let updatedFirst = try visual("weather", text: "Hourly forecast updated")
        history.present(updatedFirst)
        XCTAssertFalse(history.isPreviousResult(updatedFirst))

        // Back-to-back work runs (independent of Working's minimum-visible second): ending work clears all tags,
        // and immediately starting the next run snapshots all currently open complete windows.
        history.setToolWorkActive(false)
        XCTAssertFalse(history.isPreviousResult(updatedFirst))
        XCTAssertFalse(history.isPreviousResult(second))

        history.setToolWorkActive(true)
        XCTAssertTrue(history.isPreviousResult(updatedFirst))
        XCTAssertTrue(history.isPreviousResult(second))

        // Re-presenting the same ID with identical content still advances its generation and clears the tag.
        history.present(updatedFirst)
        XCTAssertFalse(history.isPreviousResult(updatedFirst))
        XCTAssertTrue(history.isPreviousResult(second))

        // Work ends again: every previous-result tag clears.
        history.setToolWorkActive(false)
        XCTAssertFalse(history.isPreviousResult(second))
    }

    func testWindowSizingMergesSiblingsWithoutOverwritingFit() throws {
        let chart = try visual("chart", text: "Forecast").view
        let htmlJSON = """
        {"version":1,"title":"Outlook","renderer":"html-app","source":{"id":"now","status":"complete"},"data":{"artifactId":"9a400b82-bb18-45a6-bb35-e6da757a3d27"}}
        """
        let html = try JSONDecoder().decode(GeneratedView.self, from: Data(htmlJSON.utf8))

        XCTAssertTrue(VoiceWindowSizing.fitsCompactSummary(for: chart))
        XCTAssertFalse(VoiceWindowSizing.fitsCompactSummary(for: html))

        var sizings: [String: VoiceWindowSizing] = [:]
        VoiceWindowSizing.merge(&sizings, with: ["chart": .fit(220)])
        VoiceWindowSizing.merge(&sizings, with: [:])
        VoiceWindowSizing.merge(&sizings, with: ["html": .fill])

        XCTAssertEqual(
            VoiceWindowSizing.resolvedNeededHeight(
                selectedID: "chart",
                isExpanded: false,
                sizings: sizings,
                pagerHeight: 40
            ),
            260
        )
        XCTAssertNil(
            VoiceWindowSizing.resolvedNeededHeight(
                selectedID: "html",
                isExpanded: false,
                sizings: sizings,
                pagerHeight: 40
            )
        )
        XCTAssertNil(
            VoiceWindowSizing.resolvedNeededHeight(
                selectedID: "chart",
                isExpanded: true,
                sizings: sizings,
                pagerHeight: 40
            )
        )

        // Expanding values grows the measured fit height for the selected window.
        VoiceWindowSizing.merge(&sizings, with: ["chart": .fit(390)])
        XCTAssertEqual(
            VoiceWindowSizing.resolvedNeededHeight(
                selectedID: "chart",
                isExpanded: false,
                sizings: sizings,
                pagerHeight: 40
            ),
            430
        )
    }

    private func visual(_ id: String, text: String = "Sample", status: String = "complete") throws -> PresentedWorkspaceView {
        let json = """
        {"version":1,"title":"\(text)","renderer":"text","source":{"id":"now","status":"\(status)"},"data":{"format":"plain","content":"\(text)"}}
        """
        return PresentedWorkspaceView(viewId: id, view: try JSONDecoder().decode(GeneratedView.self, from: Data(json.utf8)))
    }
}

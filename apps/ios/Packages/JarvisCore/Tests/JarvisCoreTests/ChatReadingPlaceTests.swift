import XCTest
@testable import JarvisCore

final class ChatReadingPlaceTests: XCTestCase {
    @MainActor
    func testKeepsTheRowCrossingTheTopEdgeAmongShownRows() async {
        let rows = ChatRowPositions()
        for (id, top) in [("1", -900.0), ("2", -340.0), ("3", 120.0), ("4", 400.0)] {
            rows.appeared(id)
            rows.moved(id, top: top)
        }
        rows.disappeared("1")

        XCTAssertEqual(rows.readingPlace, ChatReadingPlace(messageID: "2", top: -340))
        rows.disappeared("2")
        XCTAssertEqual(rows.readingPlace, ChatReadingPlace(messageID: "3", top: 120))
    }

    func testRestoreScrollsOnlyByTheRemainingDifferenceAndKeepsFollowingOff() {
        // After the row is scrolled to the top edge (top 0), the reader's earlier place was 340 points into it.
        XCTAssertEqual(ChatReadingPlace(messageID: "2", top: -340).correction(currentTop: 0), 340)

        var state = ChatFollowState()
        state.readingPlaceRestored()
        XCTAssertFalse(state.shouldFollow)
        XCTAssertFalse(state.messageArrived())
        XCTAssertTrue(state.shouldShowJumpToLatest)
    }
}

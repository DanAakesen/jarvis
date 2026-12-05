import JarvisCore
import XCTest

final class JarvisSwipeRevealTests: XCTestCase {
    func testShortDragsStayClosedAndFullSwipesOnlyReveal() {
        let closed = JarvisSwipeReveal.closed
        XCTAssertEqual(closed.settled(leadingWidth: 66, trailingWidth: 138, translation: -31), .closed)
        XCTAssertEqual(closed.settled(leadingWidth: 66, trailingWidth: 138, translation: -32), .trailing)
        XCTAssertEqual(closed.settled(leadingWidth: 66, trailingWidth: 138, translation: -1_000), .trailing)
        XCTAssertEqual(closed.settled(leadingWidth: 66, trailingWidth: 138, translation: 1_000), .leading)
    }

    func testOffsetStaysInsideAvailableActions() {
        let closed = JarvisSwipeReveal.closed
        XCTAssertEqual(closed.offset(leadingWidth: 0, trailingWidth: 66, translation: 100), 0)
        XCTAssertEqual(closed.settled(leadingWidth: 0, trailingWidth: 66, translation: 100), .closed)
        XCTAssertEqual(closed.offset(leadingWidth: 0, trailingWidth: 66, translation: -100), -66)
        XCTAssertEqual(closed.offset(leadingWidth: 66, trailingWidth: 0, translation: 100), 66)
    }

    func testReverseSwipeClosesOrRevealsOtherEdge() {
        XCTAssertEqual(JarvisSwipeReveal.trailing.settled(leadingWidth: 66, trailingWidth: 138, translation: 10), .trailing)
        XCTAssertEqual(JarvisSwipeReveal.trailing.settled(leadingWidth: 66, trailingWidth: 138, translation: 35), .closed)
        XCTAssertEqual(JarvisSwipeReveal.leading.settled(leadingWidth: 66, trailingWidth: 138, translation: -35), .closed)
        XCTAssertEqual(JarvisSwipeReveal.trailing.settled(leadingWidth: 66, trailingWidth: 138, translation: 200), .leading)
    }
}

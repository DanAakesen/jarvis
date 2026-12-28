import JarvisCore
import XCTest

final class JarvisWheelStartTests: XCTestCase {
    func testOpensOnTheMiddleEntryAndTheUpperOneOfAnEvenList() {
        XCTAssertEqual(JarvisWheelStart.middle(of: [1, 2, 3, 4, 5, 6, 7, 8, 9]) { _ in true }, 5)
        XCTAssertEqual(JarvisWheelStart.middle(of: [1, 2, 3, 4, 5, 6, 7, 8]) { _ in true }, 4)
        XCTAssertNil(JarvisWheelStart.middle(of: [Int]()) { _ in true })
    }

    func testADisabledMiddleGivesWayToTheNearestEnabledEntry() {
        XCTAssertEqual(JarvisWheelStart.middle(of: [1, 2, 3, 4, 5]) { $0 != 3 }, 2)
        XCTAssertEqual(JarvisWheelStart.middle(of: [1, 2, 3, 4, 5]) { $0 > 3 }, 4)
        XCTAssertNil(JarvisWheelStart.middle(of: [1, 2]) { _ in false })
    }

    func testTheMoreWheelStillOpensOnHealthWithMailAfterIt() {
        let order: [JarvisDestination] = [
            .status, .proactive, .calendar, .notes, .health, .mail, .softwareFactory, .usage, .banking, .settings,
        ]
        XCTAssertEqual(JarvisWheelStart.middle(of: order) { $0.isNavigable }, .health)
    }

    func testMailTakesTheOldestPinOnceAndStaysUnpinnedAfterDanRemovesIt() {
        XCTAssertEqual(JarvisMailPin.firstPins([.calendar, .notes], maximum: 2, isDone: false), [.notes, .mail])
        XCTAssertEqual(JarvisMailPin.firstPins([.calendar], maximum: 2, isDone: false), [.calendar, .mail])
        XCTAssertNil(JarvisMailPin.firstPins([.calendar, .notes], maximum: 2, isDone: true))
    }
}

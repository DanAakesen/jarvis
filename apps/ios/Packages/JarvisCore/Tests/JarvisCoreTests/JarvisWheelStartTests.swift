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
        func bar(_ raw: String) -> JarvisNavigationBar {
            JarvisNavigationBar(raw, pinnable: [.calendar, .notes, .mail])
        }
        XCTAssertEqual(JarvisMailPin.firstBar(bar("calendar,notes"), isDone: false)?.raw, "today,chat,notes,mail,more")
        XCTAssertEqual(JarvisMailPin.firstBar(bar("calendar"), isDone: false)?.raw, "today,chat,calendar,mail,more")
        // A Mail pin Dan already placed stays where he put it.
        XCTAssertEqual(JarvisMailPin.firstBar(bar("mail,today,calendar,chat,more"), isDone: false)?.raw,
                       "mail,today,calendar,chat,more")
        XCTAssertNil(JarvisMailPin.firstBar(bar("calendar,notes"), isDone: true))
    }
}

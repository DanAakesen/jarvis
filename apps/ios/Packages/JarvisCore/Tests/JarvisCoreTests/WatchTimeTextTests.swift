import XCTest
@testable import JarvisCore

final class WatchTimeTextTests: XCTestCase {
    func testTimeUntilAndDurationWords() {
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        XCTAssertEqual(WatchTimeText.until(from: now, to: now.addingTimeInterval(3.5 * 3600)), "in 3 h 30")
        XCTAssertEqual(WatchTimeText.until(from: now, to: now.addingTimeInterval(2 * 3600)), "in 2 h")
        XCTAssertEqual(WatchTimeText.until(from: now, to: now.addingTimeInterval(61)), "in 2 min")
        XCTAssertEqual(WatchTimeText.until(from: now, to: now.addingTimeInterval(-5)), "Now")
        let call = JarvisTodayCalendarEntry(id: "call", title: "Call", start: now, end: now.addingTimeInterval(5400))
        XCTAssertEqual(WatchTimeText.duration(of: call), "1 h 30")
        let trip = JarvisTodayCalendarEntry(id: "trip", title: "Trip", start: now, end: now.addingTimeInterval(10 * 86_400),
                                            allDay: true)
        XCTAssertNil(WatchTimeText.duration(of: trip))
    }

    func testWatchDayFollowsTheSnapshotTimeZone() {
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        let newYork = "America/New_York"
        let midnight = WatchDay.nextMidnight(after: now, timeZoneID: newYork)
        XCTAssertGreaterThan(midnight, now)
        XCTAssertLessThanOrEqual(midnight.timeIntervalSince(now), 90_000)
        XCTAssertFalse(WatchDay.isSameDay(now, midnight, timeZoneID: newYork))
        XCTAssertTrue(WatchDay.isSameDay(now, midnight.addingTimeInterval(-1), timeZoneID: newYork))
        XCTAssertNotEqual(midnight, WatchDay.nextMidnight(after: now, timeZoneID: "Asia/Tokyo"))
        XCTAssertEqual(WatchDay.nextMidnight(after: now, timeZoneID: "not a zone"), WatchDay.nextMidnight(after: now, timeZoneID: nil))
    }
}

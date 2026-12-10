import XCTest
@testable import JarvisCore

final class JarvisTaskQuickAddTests: XCTestCase {
    // 2026-11-05 is a Thursday.
    private let today = "2026-11-05"

    func testPicksDayTimeAndListOutOfPlainWords() {
        let parsed = JarvisTaskQuickAdd.parse("Renew insurance fri 9 #personal", today: today)
        XCTAssertEqual(parsed, JarvisTaskQuickAdd(title: "Renew insurance", due: "2026-11-06", time: "09:00", scope: .personal))

        let evening = JarvisTaskQuickAdd.parse("Call mum tomorrow at 6:30pm", today: today)
        XCTAssertEqual([evening.title, evening.due, evening.time], ["Call mum", "2026-11-06", "18:30"])
    }

    func testATimeWithoutADayIsToday() {
        let parsed = JarvisTaskQuickAdd.parse("Stand-up notes at 9", today: today)
        XCTAssertEqual([parsed.title, parsed.due, parsed.time], ["Stand-up notes", today, "09:00"])
    }

    func testNumbersInATitleStay() {
        let parsed = JarvisTaskQuickAdd.parse("Review PR 412 every year", today: today)
        XCTAssertEqual(parsed, JarvisTaskQuickAdd(title: "Review PR 412 every year", due: nil, time: nil, scope: nil))
    }

    func testDatedDaysRollToNextYearAndRejectImpossibleDates() {
        XCTAssertEqual(JarvisTaskQuickAdd.parse("Pay tax 3 nov", today: today).due, "2027-11-03")
        XCTAssertEqual(JarvisTaskQuickAdd.parse("Pay tax 5 nov", today: today).due, today)
        XCTAssertNil(JarvisTaskQuickAdd.parse("Pay tax 31 feb", today: today).due)
    }
}

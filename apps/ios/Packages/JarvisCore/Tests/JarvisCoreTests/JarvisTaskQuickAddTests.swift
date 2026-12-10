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

    func testABareNumberIsATimeOnlyAsTheLastWords() {
        for title in ["Look at 3 options", "Buy tomorrow 5 apples"] {
            let parsed = JarvisTaskQuickAdd.parse(title, today: today)
            XCTAssertNil(parsed.time, title)
        }
        XCTAssertEqual(JarvisTaskQuickAdd.parse("Look at 3 options", today: today).title, "Look at 3 options")
        XCTAssertEqual(JarvisTaskQuickAdd.parse("Buy tomorrow 5 apples", today: today).title, "Buy 5 apples")
        XCTAssertEqual(JarvisTaskQuickAdd.parse("Call tomorrow at 5pm", today: today).time, "17:00")
    }

    func testAConnectorIsCutOnlyWhenADayOrTimeFollows() {
        XCTAssertEqual(JarvisTaskQuickAdd.parse("Log on", today: today).title, "Log on")
        XCTAssertEqual(JarvisTaskQuickAdd.parse("Pay rent by tomorrow", today: today).title, "Pay rent")
        XCTAssertEqual(JarvisTaskQuickAdd.parse("Meet at 9:30", today: today).title, "Meet")
    }

    func testFriAndSatAreDaysOnlyInAClearShape() {
        for title in ["Tag fri", "Fix sat nav", "Tag fri i dag"] {
            let parsed = JarvisTaskQuickAdd.parse(title, today: today)
            XCTAssertNil(parsed.due, title)
            XCTAssertEqual(parsed.title, title)
        }
        XCTAssertEqual(JarvisTaskQuickAdd.parse("Report on fri", today: today).due, "2026-11-06")
        XCTAssertEqual(JarvisTaskQuickAdd.parse("Report on fri", today: today).title, "Report")
        let timed = JarvisTaskQuickAdd.parse("Report fri 14:00", today: today)
        XCTAssertEqual([timed.due, timed.time], ["2026-11-06", "14:00"])
        XCTAssertEqual(JarvisTaskQuickAdd.parse("Report friday", today: today).due, "2026-11-06")
    }

    func testAYearAfterTheDateBelongsToIt() {
        let parsed = JarvisTaskQuickAdd.parse("Pay tax 3 nov 2028", today: today)
        XCTAssertEqual([parsed.title, parsed.due], ["Pay tax", "2028-11-03"])
        XCTAssertEqual(JarvisTaskQuickAdd.parse("Plan 2027", today: today).title, "Plan 2027")
    }

    func testAPartTheOwnerSetByHandKeepsItsWordsInTheTitle() {
        let parsed = JarvisTaskQuickAdd.parse("Call mum tomorrow at 6pm #personal", today: today, extracting: [.time])
        XCTAssertEqual(parsed, JarvisTaskQuickAdd(title: "Call mum tomorrow #personal", due: today, time: "18:00", scope: nil))
        let none = JarvisTaskQuickAdd.parse("Call mum tomorrow", today: today, extracting: [])
        XCTAssertEqual([none.title, none.due ?? "-"], ["Call mum tomorrow", "-"])
    }

    func testDatedDaysRollToNextYearAndRejectImpossibleDates() {
        XCTAssertEqual(JarvisTaskQuickAdd.parse("Pay tax 3 nov", today: today).due, "2027-11-03")
        XCTAssertEqual(JarvisTaskQuickAdd.parse("Pay tax 5 nov", today: today).due, today)
        XCTAssertNil(JarvisTaskQuickAdd.parse("Pay tax 31 feb", today: today).due)
    }
}

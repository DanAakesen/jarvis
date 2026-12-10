import XCTest
@testable import JarvisCore

final class JarvisTaskQuickAddTests: XCTestCase {
    // 2026-11-05 is a Thursday.
    private let today = "2026-11-05"

    func testPicksDayTimeAndListOutOfPlainWords() {
        let parsed = JarvisTaskQuickAdd.parse("Renew insurance on fri 9:00 #personal", today: today)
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

    func testABareNumberIsATimeOnlyAfterAtAsTheLastWord() {
        for title in ["Look at 3 options", "Look at 3 #work", "Take fri 5", "5 may be enough"] {
            let parsed = JarvisTaskQuickAdd.parse(title, today: today)
            XCTAssertNil(parsed.time, title)
            XCTAssertNil(parsed.due, title)
        }
        XCTAssertEqual(JarvisTaskQuickAdd.parse("Buy tomorrow 5 apples", today: today).title, "Buy 5 apples")
        XCTAssertNil(JarvisTaskQuickAdd.parse("Buy tomorrow 5 apples", today: today).time)
        let call = JarvisTaskQuickAdd.parse("Call at 9", today: today)
        XCTAssertEqual([call.title, call.time], ["Call", "09:00"])
        XCTAssertEqual(JarvisTaskQuickAdd.parse("Call tomorrow at 5pm", today: today).time, "17:00")
    }

    func testAConnectorIsCutOnlyWhenADayOrTimeFollows() {
        XCTAssertEqual(JarvisTaskQuickAdd.parse("Log on", today: today).title, "Log on")
        XCTAssertEqual(JarvisTaskQuickAdd.parse("Fix this", today: today).title, "Fix this")
        XCTAssertEqual(JarvisTaskQuickAdd.parse("Pay rent by tomorrow", today: today).title, "Pay rent")
        XCTAssertEqual(JarvisTaskQuickAdd.parse("Meet at 9:30", today: today).title, "Meet")
    }

    func testAWeekdayOrMonthWordNeedsATriggerOrATime() {
        for title in ["Buy sun cream", "Tag fri", "Fix sat nav", "Report friday", "Pay tax 3 nov", "5 may be enough"] {
            let parsed = JarvisTaskQuickAdd.parse(title, today: today)
            XCTAssertNil(parsed.due, title)
            XCTAssertEqual(parsed.title, title)
        }
        let on = JarvisTaskQuickAdd.parse("Report on fri", today: today)
        XCTAssertEqual([on.title, on.due], ["Report", "2026-11-06"])
        let timed = JarvisTaskQuickAdd.parse("Report fri 14:00", today: today)
        XCTAssertEqual([timed.title, timed.due, timed.time], ["Report", "2026-11-06", "14:00"])
        let next = JarvisTaskQuickAdd.parse("Report next friday", today: today)
        XCTAssertEqual([next.title, next.due], ["Report", "2026-11-06"])
        let month = JarvisTaskQuickAdd.parse("Pay by 5 may", today: today)
        XCTAssertEqual([month.title, month.due], ["Pay", "2027-05-05"])
    }

    func testAYearAfterTheDateBelongsToIt() {
        let parsed = JarvisTaskQuickAdd.parse("Pay tax on 3 nov 2028", today: today)
        XCTAssertEqual([parsed.title, parsed.due], ["Pay tax", "2028-11-03"])
        XCTAssertEqual(JarvisTaskQuickAdd.parse("Plan 2027", today: today).title, "Plan 2027")
    }
    func testAPartTheOwnerSetByHandKeepsItsWordsInTheTitle() {
        let parsed = JarvisTaskQuickAdd.parse("Call mum tomorrow at 6pm #personal", today: today, extracting: [.time])
        XCTAssertEqual(parsed, JarvisTaskQuickAdd(title: "Call mum tomorrow #personal", due: today, time: "18:00", scope: nil))
        let none = JarvisTaskQuickAdd.parse("Call mum on fri", today: today, extracting: [])
        XCTAssertEqual([none.title, none.due ?? "-"], ["Call mum on fri", "-"])
    }

    func testDatedDaysRollToNextYearAndRejectImpossibleDates() {
        XCTAssertEqual(JarvisTaskQuickAdd.parse("Pay tax on 3 nov", today: today).due, "2027-11-03")
        XCTAssertEqual(JarvisTaskQuickAdd.parse("Pay tax on 5 nov", today: today).due, today)
        XCTAssertNil(JarvisTaskQuickAdd.parse("Pay tax on 31 feb", today: today).due)
    }
}

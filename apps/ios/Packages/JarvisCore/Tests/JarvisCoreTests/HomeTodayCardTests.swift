import Foundation
import XCTest
@testable import JarvisCore

final class HomeTodayCardTests: XCTestCase {
    private var calendar: Calendar = {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(secondsFromGMT: 0)!
        return calendar
    }()

    private func date(_ value: String) -> Date {
        ISO8601DateFormatter().date(from: value + ":00Z")!
    }

    private func event(_ id: String, _ start: String, _ end: String, allDay: Bool = false) -> JarvisTodayCalendarEntry {
        JarvisTodayCalendarEntry(id: id, title: id, start: date(start), end: date(end), allDay: allDay)
    }

    private func task(_ id: String, _ day: String?, _ time: String? = nil,
                      priority: VaultTask.Priority = .normal, done: Bool = false) -> VaultTask {
        VaultTask(id: id, text: id, done: done, dueDate: day, dueTime: time, dueAt: nil, priority: priority,
                  path: "Personal/Tasks.md", line: 1, heading: nil, version: "1")
    }

    func testNextUpSkipsAllDayShowsRunningEventAndCountsDown() {
        let entries = [
            event("Holiday", "2026-12-11T00:00", "2026-12-12T00:00", allDay: true),
            event("Standup", "2026-12-11T09:00", "2026-12-11T09:30"),
            event("Dentist", "2026-12-11T15:00", "2026-12-11T16:00"),
        ]
        let running = JarvisHomeTodayCard(entries: entries, tasks: [], now: date("2026-12-11T09:10"), calendar: calendar)
        XCTAssertEqual(running.nextUp?.entry.id, "Standup")
        XCTAssertEqual(running.nextUp?.isInProgress, true)
        XCTAssertEqual(running.nextUp?.minutesUntilStart, 0)

        let later = JarvisHomeTodayCard(entries: entries, tasks: [], now: date("2026-12-11T13:55"), calendar: calendar)
        XCTAssertEqual(later.nextUp?.entry.id, "Dentist")
        XCTAssertEqual(later.nextUp?.isInProgress, false)
        XCTAssertEqual(JarvisHomeTodayCard.countdownText(minutes: later.nextUp?.minutesUntilStart ?? 0), "1 h 05")
        XCTAssertEqual(JarvisHomeTodayCard.countdownText(minutes: 25), "25 min")
        // The all-day event is a dated row for today instead.
        XCTAssertEqual(later.rows.map(\.id), ["day.2026-12-11"])
        XCTAssertEqual(later.rows.first?.title, "Holiday")
    }

    func testEndOfDayMovesToTomorrowAndNothingLeftIsEmpty() {
        let entries = [
            event("Late call", "2026-12-11T23:00", "2026-12-11T23:45"),
            event("Gym", "2026-12-12T07:00", "2026-12-12T08:00"),
            event("Breakfast", "2026-12-12T00:00", "2026-12-13T00:00", allDay: true),
            event("Next week", "2026-12-18T10:00", "2026-12-18T11:00"),
        ]
        let evening = JarvisHomeTodayCard(entries: entries, tasks: [], now: date("2026-12-11T22:30"), calendar: calendar)
        XCTAssertEqual(evening.nextUp?.entry.id, "Late call")
        XCTAssertEqual(evening.nextUp?.isTomorrow, false)

        let night = JarvisHomeTodayCard(entries: entries, tasks: [], now: date("2026-12-11T23:50"), calendar: calendar)
        XCTAssertEqual(night.nextUp?.entry.id, "Gym")
        XCTAssertEqual(night.nextUp?.isTomorrow, true)

        let empty = JarvisHomeTodayCard(entries: [entries[3]], tasks: [], now: date("2026-12-11T23:50"), calendar: calendar)
        XCTAssertNil(empty.nextUp)
        XCTAssertTrue(empty.rows.isEmpty)
    }

    func testRowsPutOverdueFirstAndGroupItemsThatShareADate() {
        let tasks = [
            task("Pay invoice", "2026-12-14", "13:30"),
            task("Call the bank", "2026-12-14", "15:00", priority: .high),
            task("Sign form", "2026-12-14"),
            task("Return book", "2026-12-09"),
            task("Old and done", "2026-12-08", done: true),
            task("Undated", nil),
            task("Plan the move", "2026-12-15"),
        ]
        let card = JarvisHomeTodayCard(entries: [], tasks: tasks, now: date("2026-12-11T10:00"), calendar: calendar)
        XCTAssertEqual(card.rows.map(\.id), ["overdue", "day.2026-12-14", "day.2026-12-15"])
        XCTAssertEqual(card.rows.map(\.isNearest), [false, true, false])
        XCTAssertEqual(card.moreCount, 0)
        let grouped = card.rows[1]
        XCTAssertEqual(grouped.count, 3)
        XCTAssertEqual(grouped.title, "Call the bank")
        XCTAssertEqual(grouped.time, "13:30")
        XCTAssertTrue(grouped.isHighPriority)
        XCTAssertFalse(card.rows[2].isHighPriority)
    }

    func testMoreThanThreeDatesEndsWithMoreRow() {
        let tasks = (14...18).map { task("Task \($0)", "2026-12-\($0)") } + [task("Second", "2026-12-18")]
        let card = JarvisHomeTodayCard(entries: [], tasks: tasks, now: date("2026-12-11T10:00"), calendar: calendar)
        XCTAssertEqual(card.rows.map(\.id), ["day.2026-12-14", "day.2026-12-15"])
        XCTAssertEqual(card.moreCount, 4)
    }
}

import Foundation
import XCTest
@testable import JarvisCore

final class UpcomingWidgetTests: XCTestCase {
    func testDatedOpenTasksAndMidnightRollover() throws {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = try XCTUnwrap(TimeZone(secondsFromGMT: 0))
        let now = try XCTUnwrap(ISO8601DateFormatter().date(from: "2026-11-29T23:59:00Z"))
        func task(_ id: String, _ date: String?, _ time: String? = nil, done: Bool = false) -> VaultTask {
            VaultTask(id: id, text: id, done: done, dueDate: date, dueTime: time, dueAt: nil,
                      priority: .normal, path: "General/test.md", line: 1, heading: nil, version: "1")
        }
        let items = [task("anytime", "2026-11-29"), task("timed", "2026-11-29", "14:00"),
                     task("tomorrow", "2026-11-30"), task("later", "2027-03-05"),
                     task("past", "2026-11-28"), task("undated", nil), task("done", "2026-11-30", done: true)]
        let list = VaultTaskList(items: items, readAt: "", today: "2026-11-28", total: items.count, truncated: false)
        let data = JarvisWidgetBuilder.notes(now: now, calendar: calendar, tasks: list, notes: [])
        XCTAssertEqual(data.tasks.map(\.id), ["timed", "anytime"])
        XCTAssertEqual(data.futureTasks?.map(\.id), ["tomorrow", "later"])
        let snapshot = JarvisWidgetSnapshot(notes: .init(status: .ok, value: data))
        let plan = JarvisWidgetTimeline.plan(for: .snapshot(snapshot), topic: .notes, now: now, calendar: calendar)
        let midnight = try XCTUnwrap(calendar.dateInterval(of: .day, for: now)?.end)
        let entry = try XCTUnwrap(plan.entries.first { $0.date == midnight })
        guard case .content(let nextDay, _) = entry.notes else { return XCTFail("Expected the next day's tasks") }
        XCTAssertEqual(nextDay.tasks.map(\.id), ["tomorrow"])
        XCTAssertEqual(nextDay.futureTasks?.first?.id, "later")
        let clearDay = data.relative(to: midnight.addingTimeInterval(86400), calendar: calendar)
        XCTAssertTrue(clearDay.tasks.isEmpty)
        XCTAssertFalse(clearDay.isEmpty)
        XCTAssertEqual(clearDay.futureTasks?.first?.id, "later")
    }

    func testExistingWidgetSnapshotDecodesWithoutFutureTasks() throws {
        let json = Data(#"{"generatedAt":0,"tasksToday":0,"tasks":[],"notes":[]}"#.utf8)
        let data = try JSONDecoder().decode(JarvisNotesWidgetData.self, from: json)
        XCTAssertNil(data.futureTasks)
        XCTAssertTrue(data.isEmpty)
    }

    func testAgendaKeepsTodayAndTomorrowAndUpNextMovesOnWhenAnEntryEnds() throws {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = try XCTUnwrap(TimeZone(secondsFromGMT: 0))
        let formatter = ISO8601DateFormatter()
        func date(_ value: String) throws -> Date { try XCTUnwrap(formatter.date(from: value)) }
        func entry(_ id: String, _ start: String, _ end: String, allDay: Bool = false) throws -> JarvisTodayCalendarEntry {
            JarvisTodayCalendarEntry(id: id, title: id, start: try date(start), end: try date(end), allDay: allDay)
        }
        let now = try date("2026-11-29T09:30:00Z")
        let data = JarvisWidgetBuilder.agenda(now: now, calendar: calendar, entries: [
            try entry("later", "2026-11-29T13:00:00Z", "2026-11-29T14:00:00Z"),
            try entry("running", "2026-11-29T09:00:00Z", "2026-11-29T10:00:00Z"),
            try entry("done", "2026-11-29T07:00:00Z", "2026-11-29T08:00:00Z"),
            try entry("holiday", "2026-11-29T00:00:00Z", "2026-11-30T00:00:00Z", allDay: true),
            try entry("tomorrow", "2026-11-30T10:00:00Z", "2026-11-30T11:00:00Z"),
            try entry("far", "2026-12-05T10:00:00Z", "2026-12-05T11:00:00Z"),
        ])
        XCTAssertEqual(data.events.map(\.id), ["done", "running", "later", "tomorrow"])
        XCTAssertEqual(data.upcoming(at: now).map(\.id), ["running", "later", "tomorrow"])
        XCTAssertEqual(data.timed(on: now, calendar: calendar).map(\.id), ["done", "running", "later"])

        let snapshot = JarvisWidgetSnapshot(agenda: .init(status: .ok, value: data))
        let plan = JarvisWidgetTimeline.plan(for: .snapshot(snapshot), topic: .agenda, now: now, calendar: calendar)
        let tenOClock = try date("2026-11-29T10:00:00Z")
        let afterRunning = try XCTUnwrap(plan.entries.first { $0.date == tenOClock })
        guard case .content(let value, _) = afterRunning.agenda else { return XCTFail("Expected agenda content") }
        XCTAssertEqual(value.upcoming(at: afterRunning.date).first?.id, "later")
        let oneOClock = try date("2026-11-29T13:00:00Z")
        XCTAssertNotNil(plan.entries.first { $0.date == oneOClock }, "An entry that starts is a moment of its own")
    }

    func testBusyDayKeepsTheMeetingsThatAreStillAhead() throws {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = try XCTUnwrap(TimeZone(secondsFromGMT: 0))
        let formatter = ISO8601DateFormatter()
        func date(_ value: String) throws -> Date { try XCTUnwrap(formatter.date(from: value)) }
        let now = try date("2026-11-29T15:00:00Z")
        var entries = [
            JarvisTodayCalendarEntry(id: "holiday-1", title: "holiday-1", start: try date("2026-11-29T00:00:00Z"),
                                     end: try date("2026-11-30T00:00:00Z"), allDay: true),
            JarvisTodayCalendarEntry(id: "holiday-2", title: "holiday-2", start: try date("2026-11-29T00:00:00Z"),
                                     end: try date("2026-11-30T00:00:00Z"), allDay: true),
        ]
        for hour in 8..<14 {
            entries.append(JarvisTodayCalendarEntry(
                id: "early-\(hour)", title: "early-\(hour)",
                start: try date(String(format: "2026-11-29T%02d:00:00Z", hour)),
                end: try date(String(format: "2026-11-29T%02d:30:00Z", hour))))
        }
        entries.append(JarvisTodayCalendarEntry(id: "later", title: "later", start: try date("2026-11-29T17:00:00Z"),
                                                end: try date("2026-11-29T18:00:00Z")))
        let data = JarvisWidgetBuilder.agenda(now: now, calendar: calendar, entries: entries)
        XCTAssertEqual(data.upcoming(at: now).map(\.id), ["later"])
        XCTAssertEqual(data.events.map(\.id), ["early-13", "later"])
    }

    func testAgendaEventsCarryTheirCalendarColourAndNotesCountTheWeek() throws {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = try XCTUnwrap(TimeZone(secondsFromGMT: 0))
        let formatter = ISO8601DateFormatter()
        let now = try XCTUnwrap(formatter.date(from: "2026-11-29T09:30:00Z"))
        func entry(_ id: String, calendarId: String?) throws -> JarvisTodayCalendarEntry {
            JarvisTodayCalendarEntry(
                id: id, title: id, start: try XCTUnwrap(formatter.date(from: "2026-11-29T13:00:00Z")),
                end: try XCTUnwrap(formatter.date(from: "2026-11-29T14:00:00Z")), calendarId: calendarId)
        }
        let calendars = [JarvisCalendarInfo(id: "main", name: "Main", colour: "#34C759", primary: true),
                         JarvisCalendarInfo(id: "work", name: "Work", colour: "#AF52DE")]
        let data = JarvisWidgetBuilder.agenda(
            now: now, calendar: calendar,
            entries: [try entry("a", calendarId: "work"), try entry("b", calendarId: nil)], calendars: calendars)
        XCTAssertEqual(data.events.map(\.colourSlot), [1, 3])
        XCTAssertNil(JarvisWidgetBuilder.agenda(now: now, calendar: calendar, entries: [try entry("a", calendarId: nil)])
            .events.first?.colourSlot)

        let day = calendar.startOfDay(for: now)
        func task(_ id: String, _ days: Int) -> JarvisNotesWidgetData.Task {
            .init(id: id, title: id, dueDate: calendar.date(byAdding: .day, value: days, to: day))
        }
        let notes = JarvisNotesWidgetData(
            generatedAt: now, tasksToday: 4, tasks: [task("t1", 0), task("t2", 0)], notes: [],
            futureTasks: [task("soon", 3), task("far", 12)])
        XCTAssertEqual(notes.moreThisWeek(shown: 2, at: now, calendar: calendar), 3)
    }

    func testSnapshotWithoutAgendaStillDecodesAndCountdownReadsInPlainWords() throws {
        let snapshot = JarvisWidgetSnapshot()
        let encoder = JSONEncoder()
        var object = try XCTUnwrap(JSONSerialization.jsonObject(with: encoder.encode(snapshot)) as? [String: Any])
        object.removeValue(forKey: "agenda")
        let decoded = try JSONDecoder().decode(JarvisWidgetSnapshot.self, from: JSONSerialization.data(withJSONObject: object))
        XCTAssertNil(decoded.agenda.value)
        XCTAssertEqual(decoded.agenda.status, .loading)

        let now = Date(timeIntervalSince1970: 0)
        func text(_ seconds: TimeInterval) -> String {
            JarvisWidgetPhrase.countdown(from: now, to: now.addingTimeInterval(seconds), language: .en)
        }
        XCTAssertEqual(text(-60), "Now")
        XCTAssertEqual(text(25 * 60), "in 25 min")
        XCTAssertEqual(text(120 * 60), "in 2 h")
        XCTAssertEqual(text(65 * 60), "in 1 h 5 min")
    }

    /// #2455: a widget whose background the system removes draws the agreed surface itself, and a tinted or clear
    /// rendering is tinted whether or not the background shows; only full colour with the background is drawn as is.
    func testPresentationFollowsTheSystemRendering() {
        let standard = JarvisWidgetPresentation(fullColor: true, showsContainerBackground: true)
        let removed = JarvisWidgetPresentation(fullColor: true, showsContainerBackground: false)
        XCTAssertEqual(standard, .standard)
        XCTAssertEqual(removed, .backgroundRemoved)
        XCTAssertEqual(JarvisWidgetPresentation(fullColor: false, showsContainerBackground: false), .tinted)
        XCTAssertEqual(JarvisWidgetPresentation(fullColor: false, showsContainerBackground: true), .tinted)
        XCTAssertEqual(JarvisWidgetPresentation.allCases.filter(\.drawsOwnSurface), [.backgroundRemoved])
        XCTAssertEqual(JarvisWidgetPresentation.allCases.filter(\.isTinted), [.tinted])
    }
}

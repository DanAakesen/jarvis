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
}

import XCTest
@testable import JarvisCore

final class WatchHomeSummaryTests: XCTestCase {
    private var calendar: Calendar {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "UTC")!
        return calendar
    }

    private func task(_ id: String, due: String?, done: Bool = false) -> VaultTask {
        VaultTask(id: id, text: "Task \(id)", done: done, dueDate: due, dueTime: nil, dueAt: nil, priority: .normal,
                  path: "Work/Work tasks.md", line: 1, heading: nil, version: "v1")
    }

    func testHomeSummaryPicksTheNextEventAndCountsLateTasks() {
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        func event(_ id: String, start: TimeInterval, length: TimeInterval) -> JarvisTodayCalendarEntry {
            .init(id: id, title: id, start: now.addingTimeInterval(start), end: now.addingTimeInterval(start + length))
        }
        var dashboard = WatchDashboardSnapshot(now: now, calendar: calendar)
        dashboard.agenda = [event("later", start: 7200, length: 1800), event("past", start: -7200, length: 1800),
                            event("next", start: 600, length: 1800)]
        let today = JarvisTodayTaskLists.dayKey(now, calendar: calendar)
        dashboard.todayTasks = .init(tasks: [task("a", due: "2000-01-01"), task("b", due: today),
                                             task("c", due: "2000-01-01", done: true)], totalCount: 5)

        let summary = WatchHomeSummary(dashboard: dashboard, now: now, calendar: calendar)
        XCTAssertEqual(summary.next?.id, "next")
        XCTAssertEqual(summary.later.map(\.id), ["later"])
        XCTAssertEqual(summary.lateCount, 1)
        XCTAssertTrue(summary.lateCountIsLowerBound)
        XCTAssertEqual(WatchHomeSummary.lateText(count: 1, isLowerBound: true), "1+ tasks late")
        XCTAssertEqual(WatchHomeSummary.lateText(count: 1, isLowerBound: false), "1 task late")
        XCTAssertNil(WatchHomeSummary.lateText(count: 0, isLowerBound: false))

        let empty = WatchHomeSummary(dashboard: nil, now: now, calendar: calendar)
        XCTAssertNil(empty.next)
        XCTAssertEqual(empty.taskTotal, 0)
    }

    func testHomeSummaryWordsAndTrainingMinutes() {
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        XCTAssertEqual(WatchHomeSummary.untilText(from: now, to: now.addingTimeInterval(3.5 * 3600)), "in 3 h 30")
        XCTAssertEqual(WatchHomeSummary.untilText(from: now, to: now.addingTimeInterval(2 * 3600)), "in 2 h")
        XCTAssertEqual(WatchHomeSummary.untilText(from: now, to: now.addingTimeInterval(61)), "in 2 min")
        XCTAssertEqual(WatchHomeSummary.untilText(from: now, to: now.addingTimeInterval(-5)), "Now")
        XCTAssertEqual(WatchHomeSummary.durationText(from: now, to: now.addingTimeInterval(5400)), "1 h 30")

        let recent = ISO8601DateFormatter().string(from: now.addingTimeInterval(-2 * 24 * 3600))
        let old = ISO8601DateFormatter().string(from: now.addingTimeInterval(-9 * 24 * 3600))
        let rows: [[String: JSONValue]] = [
            ["workout_type": .string("traditional_strength_training"), "start_at": .string(recent), "duration_seconds": .number(3000)],
            ["workout_type": .string("treadmill_run"), "start_at": .string(recent), "duration_seconds": .number(1200)],
            ["workout_type": .string("treadmill"), "activity_identifier": .string("37"), "start_at": .string(recent), "duration_seconds": .number(600)],
            ["workout_type": .string("other"), "session": .string("cardio"), "title": .string("Morning run"), "manual_workout_id": .string("m-run"), "start_at": .string(recent), "duration_seconds": .number(900)],
            ["workout_type": .string("treadmill"), "start_at": .string(recent), "duration_seconds": .number(1800)],
            ["workout_type": .string("walking"), "activity_identifier": .string("running"), "start_at": .string(recent), "duration_seconds": .number(2400)],
            ["workout_type": .string("other"), "session": .string("cardio"), "title": .string("Treadmill walk"), "manual_workout_id": .string("m-walk"), "start_at": .string(recent), "duration_seconds": .number(1200)],
            ["workout_type": .string("high_intensity_interval_training"), "start_at": .string(recent), "duration_seconds": .number(1800)],
            ["workout_type": .string("running"), "start_at": .string(old), "duration_seconds": .number(3000)],
            ["workout_type": .string("running"), "start_at": .string(recent), "duration_seconds": .null]
        ]
        XCTAssertEqual(WatchHomeSummary.trainingMinutes(rows, now: now, calendar: calendar), 95)
        XCTAssertNil(WatchHomeSummary.trainingMinutes(Array(rows.dropFirst(4)), now: now, calendar: calendar))
    }

    func testUpNextTimelineRaisesTheCardBeforeTheEventAndMovesOnAtItsEnd() {
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        func event(_ id: String, start: TimeInterval, length: TimeInterval, allDay: Bool? = nil) -> JarvisTodayCalendarEntry {
            .init(id: id, title: id, start: now.addingTimeInterval(start), end: now.addingTimeInterval(start + length), allDay: allDay)
        }
        let agenda = [event("holiday", start: 0, length: 86_400, allDay: true), event("past", start: -7200, length: 1800),
                      event("first", start: 7200, length: 1800), event("second", start: 12_000, length: 600)]

        let steps = WatchUpNext.steps(agenda, now: now)
        XCTAssertEqual(steps.map { $0.date.timeIntervalSince(now) }, [0, 3600, 7200, 8400, 9000, 12_000, 12_600])
        XCTAssertEqual(steps.map { $0.event?.id }, ["first", "first", "first", "first", "second", "second", nil])
        XCTAssertEqual(steps.map(\.relevanceScore), [5, 60, 100, 100, 60, 100, 0])
        XCTAssertEqual(steps[1].relevanceDuration, 3600)
        XCTAssertEqual(steps[2].relevanceDuration, 1800)
        XCTAssertTrue(WatchUpNext.steps(nil, now: now).allSatisfy { $0.event == nil })
        XCTAssertEqual(WatchUpNext.steps(nil, now: now).count, 1)
        let bounded = WatchUpNext.steps(agenda, now: now, dayEnd: now.addingTimeInterval(9500))
        XCTAssertEqual(bounded.map { $0.date.timeIntervalSince(now) }, [0, 3600, 7200, 8400, 9000])

        XCTAssertEqual(WatchUpNext.leadFraction(now: now, event: event("soon", start: 600, length: 1800)), 0.25, accuracy: 0.0001)
        XCTAssertEqual(WatchUpNext.leadFraction(now: now, event: event("far", start: 6000, length: 600)), 0.8, accuracy: 0.0001)
        XCTAssertEqual(WatchUpNext.leadFraction(now: now, event: event("running", start: -60, length: 600)), 0)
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

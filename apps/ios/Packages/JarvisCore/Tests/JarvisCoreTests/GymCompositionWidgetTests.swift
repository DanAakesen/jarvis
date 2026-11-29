import Foundation
import XCTest
@testable import JarvisCore

final class GymCompositionWidgetTests: XCTestCase {
    func testClearingAWidgetSnapshotRemovesItsSavedData() throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let store = JarvisWidgetSnapshotStore(directory: directory)
        let snapshot = JarvisWidgetSnapshot()
        try store.save(snapshot)
        XCTAssertEqual(store.load(), .snapshot(snapshot))
        store.clear()
        store.clear()
        XCTAssertEqual(store.load(), .missing)
    }

    func testTrendPreservesDaySpacingAndNormalizesUnits() throws {
        let period = try XCTUnwrap(JarvisHealthPeriod(startDate: "2026-10-31", endDate: "2026-11-29"))
        func row(_ day: String, _ value: Double, _ unit: String) -> [String: JSONValue] {
            ["metric_date": .string(day), "value": .number(value), "unit": .string(unit)]
        }
        let weights = JarvisWidgetBuilder.bodyPoints([
            row("2026-11-29", 84, "kg"), row("2026-10-31", 200, "lb"),
            row("2026-11-19", 1, "unknown"), row("2026-10-30", 90, "kg"),
            row("2026-11-29", 85, "kg")
        ], period: period, metric: .weight)
        XCTAssertEqual(weights.map(\.day), [0, 29])
        XCTAssertEqual(try XCTUnwrap(weights.first).value, 90.718474, accuracy: 0.00001)
        XCTAssertEqual(weights.last?.value, 85)

        let percentages = JarvisWidgetBuilder.bodyPoints([
            row("2026-11-01", 0.25, "fraction"), row("2026-11-02", 19, "%"),
            row("2026-11-03", 101, "%")
        ], period: period, metric: .fatPercent)
        XCTAssertEqual(percentages.map(\.day), [1, 2])
        XCTAssertEqual(try XCTUnwrap(percentages.first).value, 25, accuracy: 0.00001)
    }

    func testDailyActivityIncludesOtherWorkoutKindsAndRollsOverAtMidnight() throws {
        let now = try XCTUnwrap(ISO8601DateFormatter().date(from: "2026-11-29T23:55:00Z"))
        var calendar = Calendar(identifier: .iso8601)
        calendar.timeZone = try XCTUnwrap(TimeZone(secondsFromGMT: 0))
        let today = calendar.startOfDay(for: now)
        func gym(_ workouts: [JarvisWidgetWorkout]) -> JarvisGymWidgetData {
            JarvisWidgetBuilder.gym(now: now, calendar: calendar, dailySteps: [today: 4200],
                                    workouts: workouts, stepGoal: 6000, liftTarget: 4, runTarget: 1)
        }
        let lift = JarvisWidgetWorkout(date: today, kind: .lift, calories: 180)
        let swimming = JarvisWidgetWorkout(date: now, kind: .other, calories: 75)
        let yesterday = JarvisWidgetWorkout(date: today.addingTimeInterval(-1), kind: .run, calories: 100)
        let data = gym([lift, swimming, yesterday])
        XCTAssertEqual(data.dayActivity, .init(steps: 4200, workouts: 2, workoutKcal: 255))
        XCTAssertEqual(data.liftsDone, 1)
        XCTAssertEqual(gym([]).dayActivity?.workoutKcal, 0)
        XCTAssertNil(gym([lift, .init(date: now, kind: .other)]).dayActivity?.workoutKcal)

        let snapshot = JarvisWidgetSnapshot(gym: .init(status: .ok, value: data))
        let plan = JarvisWidgetTimeline.plan(for: .snapshot(snapshot), topic: .gym, now: now, calendar: calendar)
        XCTAssertEqual(plan.entries.first?.dayActivity, data.dayActivity)
        let midnight = try XCTUnwrap(calendar.date(byAdding: .day, value: 1, to: today))
        let next = try XCTUnwrap(plan.entries.first { $0.date == midnight })
        XCTAssertNil(next.dayActivity)
        XCTAssertNil(next.staleDayActivityAt)
        var offline = snapshot
        offline.gym.status = .offline
        let cached = JarvisWidgetTimeline.plan(for: .snapshot(offline), topic: .gym, now: now, calendar: calendar)
        XCTAssertEqual(cached.entries.first?.staleDayActivityAt, data.generatedAt)
        XCTAssertEqual(cached.entries.first?.dayActivity, data.dayActivity)
    }
}

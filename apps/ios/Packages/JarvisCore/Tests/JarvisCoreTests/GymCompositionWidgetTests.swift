import Foundation
import XCTest
@testable import JarvisCore

final class GymCompositionWidgetTests: XCTestCase {
    func testRollingActivityUsesLocalCalendarDaysAndCountedWorkoutsOnly() throws {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = try XCTUnwrap(TimeZone(identifier: "Europe/Copenhagen"))
        let formatter = ISO8601DateFormatter()
        func date(_ string: String) throws -> Date { try XCTUnwrap(formatter.date(from: string)) }
        let now = try date("2026-10-30T06:00:00Z")
        let first = try date("2026-10-23T22:00:00Z") // 24 Oct midnight, before the DST change
        let today = calendar.startOfDay(for: now)
        let workouts: [JarvisWidgetWorkout] = [
            .init(date: first.addingTimeInterval(-1), kind: .run, calories: 900),
            .init(date: first, kind: .run, calories: 100.4),
            .init(date: first.addingTimeInterval(3600), kind: .other, calories: 220),
            .init(date: try date("2026-10-26T17:00:00Z"), kind: .lift, calories: 150.4),
            .init(date: now.addingTimeInterval(60), kind: .run, calories: 800)
        ]
        let data = JarvisWidgetBuilder.gym(now: now, calendar: calendar, dailySteps: [first: 500, today: 0],
                                          workouts: workouts, stepGoal: 6000, liftTarget: 4, runTarget: 1)
        let snapshot = JarvisWidgetSnapshot(gym: .init(status: .ok, value: data))
        let entries = JarvisWidgetTimeline.plan(for: .snapshot(snapshot), topic: .gym, now: now, calendar: calendar).entries
        let current = try XCTUnwrap(entries.first)
        XCTAssertEqual(current.rollingActivity, .init(dailySteps: [500, nil, nil, nil, nil, nil, 0],
                                                     workouts: 2, workoutKcal: 251))
        XCTAssertNil(current.staleRollingActivityAt)
        let midnight = try XCTUnwrap(entries.first { $0.date == calendar.dateInterval(of: .day, for: now)?.end })
        XCTAssertEqual(midnight.rollingActivity, .init(dailySteps: [nil, nil, nil, nil, nil, 0, nil],
                                                      workouts: 1, workoutKcal: 150))
        XCTAssertEqual(midnight.staleRollingActivityAt, now)
        XCTAssertNil(data.rollingActivity(at: try date("2026-11-06T06:00:00Z"), calendar: calendar))
    }

    func testWidgetTargetsFollowSettingsAndUnsetShowsNoGoal() {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(secondsFromGMT: 0)!
        func gym(steps: Int) -> JarvisGymWidgetData {
            JarvisWidgetBuilder.gym(now: Date(timeIntervalSince1970: 1_798_500_000), calendar: calendar,
                                    dailySteps: [:], workouts: [], stepGoal: steps, liftTarget: 0, runTarget: 0)
        }
        XCTAssertEqual(gym(steps: 6_000).stepTarget, 6_000)
        XCTAssertEqual(gym(steps: 11_500).stepTarget, 11_500)
        XCTAssertNil(gym(steps: 0).stepTarget)
        XCTAssertEqual(JarvisWidgetFormat.progress(3, of: 5), "3/5")
        XCTAssertEqual(JarvisWidgetFormat.progress(3, of: 0), "3")
    }

    func testRollingActivityKeepsMissingEnergyAndLegacyTotalsUnknown() throws {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = try XCTUnwrap(TimeZone(secondsFromGMT: 0))
        let now = Date(timeIntervalSince1970: 1_798_500_000)
        let today = calendar.startOfDay(for: now)
        let previous = try XCTUnwrap(calendar.date(byAdding: .day, value: -1, to: today))
        func gym(_ workouts: [JarvisWidgetWorkout]) -> JarvisGymWidgetData {
            JarvisWidgetBuilder.gym(now: now, calendar: calendar, dailySteps: [previous: 4000], workouts: workouts,
                                    stepGoal: 6000, liftTarget: 4, runTarget: 1)
        }
        let walkOnly = gym([.init(date: previous, kind: .other, calories: 120)])
        XCTAssertEqual(walkOnly.rollingActivity(at: now, calendar: calendar),
                       .init(dailySteps: [nil, nil, nil, nil, nil, 4000, nil], workouts: 0, workoutKcal: 0))
        let mixed = gym([.init(date: previous, kind: .lift), .init(date: previous, kind: .other), .init(date: today, kind: .run, calories: 150)])
        XCTAssertEqual(mixed.rollingActivity(at: now, calendar: calendar)?.workouts, 2)
        XCTAssertNil(mixed.rollingActivity(at: now, calendar: calendar)?.workoutKcal)
        XCTAssertEqual(gym([]).rollingActivity(at: now, calendar: calendar)?.workoutKcal, 0)

        var old = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(mixed)) as? [String: Any])
        old.removeValue(forKey: "activityDays")
        let decoded = try JSONDecoder().decode(JarvisGymWidgetData.self, from: JSONSerialization.data(withJSONObject: old))
        XCTAssertEqual(decoded.rollingActivity(at: now, calendar: calendar),
                       .init(dailySteps: [nil, nil, nil, nil, nil, 4000, nil], workouts: nil, workoutKcal: nil))
    }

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

    func testDailyActivityExcludesOtherWorkoutKindsAndRollsOverAtMidnight() throws {
        let now = try XCTUnwrap(ISO8601DateFormatter().date(from: "2026-11-29T23:55:00Z"))
        var calendar = Calendar(identifier: .iso8601)
        calendar.timeZone = try XCTUnwrap(TimeZone(secondsFromGMT: 0))
        let today = calendar.startOfDay(for: now)
        func gym(_ workouts: [JarvisWidgetWorkout]) -> JarvisGymWidgetData {
            JarvisWidgetBuilder.gym(now: now, calendar: calendar, dailySteps: [today: 4200],
                                    workouts: workouts, stepGoal: 6000, liftTarget: 4, runTarget: 1)
        }
        let lift = JarvisWidgetWorkout(date: today, kind: .lift, calories: 180)
        let walking = JarvisWidgetWorkout(date: now, kind: .other, calories: 75)
        let yesterday = JarvisWidgetWorkout(date: today.addingTimeInterval(-1), kind: .run, calories: 100)
        let data = gym([lift, walking, yesterday])
        XCTAssertEqual(data.dayActivity, .init(steps: 4200, workouts: 1, workoutKcal: 180))
        XCTAssertEqual(data.liftsDone, 1)
        XCTAssertEqual(gym([walking]).dayActivity, .init(steps: 4200, workouts: 0, workoutKcal: 0))
        XCTAssertEqual(gym([]).dayActivity?.workoutKcal, 0)
        XCTAssertNil(gym([lift, .init(date: now, kind: .run)]).dayActivity?.workoutKcal)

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

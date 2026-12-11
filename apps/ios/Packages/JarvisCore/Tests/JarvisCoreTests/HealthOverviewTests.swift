import XCTest
@testable import JarvisCore

final class HealthOverviewTests: XCTestCase {
    func testWeeklyPaceOwesNothingOnTheFirstDayAndNeedsATargetAndData() {
        // Monday: nothing is owed yet, even with no steps so far today.
        XCTAssertEqual(JarvisHealthWeek.dayNumber("2026-12-07"), 1)
        XCTAssertEqual(JarvisHealthPace.weekly(done: 0, target: 42_000, dayNumber: 1, hasData: true), .onPace)
        // Friday: four finished days owe 4/7 of the week.
        XCTAssertEqual(JarvisHealthPace.weekly(done: 20_000, target: 42_000, dayNumber: 5, hasData: true), .behind(4_000))
        XCTAssertEqual(JarvisHealthPace.weekly(done: 42_000, target: 42_000, dayNumber: 5, hasData: true), .reached)
        XCTAssertNil(JarvisHealthPace.weekly(done: 20_000, target: nil, dayNumber: 5, hasData: true), "no goal, no status")
        XCTAssertEqual(JarvisHealthPace.weekly(done: 0, target: 42_000, dayNumber: 5, hasData: false), .notLogged)
        XCTAssertEqual(JarvisHealthWeek.loggedDays(["2026-12-07", "2026-12-09", "2026-12-14"], today: "2026-12-11").logged, 2)
        XCTAssertEqual(JarvisHealthWeek.loggedDays([], today: "2026-12-11").of, 5)
    }

    func testGoalPaceNeedsReadingsAndAGoalAndSaysWhenTheReadingIsOld() throws {
        typealias Reading = JarvisGoalPace.Reading
        XCTAssertNil(JarvisGoalPace(readings: [], goal: 80, today: "2026-12-11"))
        let readings = [Reading(day: "2026-11-01", value: 90), Reading(day: "2026-11-15", value: 88),
                        Reading(day: "2026-11-29", value: 86)]
        let noGoal = try XCTUnwrap(JarvisGoalPace(readings: readings, goal: nil, today: "2026-12-01"))
        XCTAssertNil(noGoal.pace)
        XCTAssertNil(noGoal.weeksToGoal)
        XCTAssertEqual(try XCTUnwrap(noGoal.weeklyRate), -1, accuracy: 0.0001)
        XCTAssertFalse(noGoal.isStale)

        let toGoal = try XCTUnwrap(JarvisGoalPace(readings: readings, goal: 82, today: "2026-12-01"))
        XCTAssertEqual(try XCTUnwrap(toGoal.weeksToGoal), 4, accuracy: 0.0001)
        XCTAssertEqual(toGoal.pace, .onPace)

        let old = try XCTUnwrap(JarvisGoalPace(readings: readings, goal: 82, today: "2026-12-11"))
        XCTAssertEqual(old.daysSinceReading, 12)
        XCTAssertTrue(old.isStale)
        XCTAssertEqual(old.pace, .behind(4), "a stale reading cannot be on pace")

        let reached = try XCTUnwrap(JarvisGoalPace(readings: readings, goal: 87, today: "2026-12-01"))
        XCTAssertEqual(reached.pace, .reached)
        XCTAssertEqual(reached.weeksToGoal, 0)
    }

    func testTrackAndSleepWeekStayEmptyWithoutData() throws {
        XCTAssertEqual(try XCTUnwrap(JarvisTrackPosition.toGoal(start: 20, current: 17, goal: 14)).fraction, 0.5, accuracy: 0.0001)
        XCTAssertNil(JarvisTrackPosition.toGoal(start: 14, current: 14, goal: 14))
        XCTAssertNil(JarvisTrackPosition.range([16], current: 16))

        let empty = JarvisSleepWeek(hours: [:], today: "2026-12-11", target: nil)
        XCTAssertNil(empty.average)
        XCTAssertNil(empty.pace)
        XCTAssertEqual(JarvisSleepWeek(hours: [:], today: "2026-12-11", target: 7.5).pace, .notLogged)
        let week = JarvisSleepWeek(hours: ["2026-12-08": 7, "2026-12-10": 6, "2026-12-12": 9], today: "2026-12-11", target: 7)
        XCTAssertEqual(week.loggedNights, 2, "a night still to come is not counted")
        XCTAssertEqual(week.lastNightDay, "2026-12-10")
        XCTAssertEqual(week.pace, .behind(0.5))
    }

    func testBucketsClipToThePeriodAndLeaveGapsEmpty() {
        let months = JarvisHealthBuckets.make(from: "2026-01-15", to: "2026-03-10", grain: .month)
        XCTAssertEqual(months.map(\.start), ["2026-01-15", "2026-02-01", "2026-03-01"])
        XCTAssertEqual(months.map(\.end), ["2026-01-31", "2026-02-28", "2026-03-10"])
        let weeks = JarvisHealthBuckets.make(from: "2026-12-02", to: "2026-12-11", grain: .week)
        XCTAssertEqual(weeks.map(\.start), ["2026-12-02", "2026-12-07"])
        let values = ["2026-02-03": 4_000.0, "2026-02-05": 6_000.0]
        XCTAssertEqual(JarvisHealthBuckets.total(values, in: months[1]), 10_000)
        XCTAssertEqual(JarvisHealthBuckets.average(values, in: months[1]), 5_000)
        XCTAssertNil(JarvisHealthBuckets.total(values, in: months[2]), "a bucket without a reading is a gap, not zero")
    }
}

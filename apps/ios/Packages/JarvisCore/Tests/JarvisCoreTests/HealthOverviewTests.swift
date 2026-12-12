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

    func testWindowIsWholeWeeksEndingTodayAndTodayNeverPullsAverageDown() throws {
        // Friday 11 December 2026: the 4-week window starts on Saturday 14 November.
        let window = try XCTUnwrap(JarvisHealthWindow(weeks: 4, today: "2026-12-11"))
        XCTAssertEqual(window.start, "2026-11-14")
        XCTAssertEqual(window.dayCount, 28)
        let weeks = window.buckets(.week)
        XCTAssertEqual(weeks.map(\.start), ["2026-11-14", "2026-11-21", "2026-11-28", "2026-12-05"])
        XCTAssertTrue(weeks.allSatisfy { $0.dayCount == 7 }, "no partial week at either end")
        XCTAssertEqual(weeks.map(window.isInProgress), [false, false, false, true])

        // Today has only 500 steps so far: the average and the counted days leave it out until it has a full day.
        let values = ["2026-12-09": 8_000.0, "2026-12-10": 6_000.0, "2026-12-11": 500.0, "2026-11-01": 9_000.0]
        XCTAssertEqual(window.finishedAverage(values), 7_000)
        XCTAssertEqual(window.finishedAverage(values, in: weeks[3]), 7_000)
        XCTAssertNil(window.finishedAverage(values, in: weeks[0]), "a week without a reading is a gap, not zero")
        XCTAssertEqual(window.recorded(values).count, 3, "a reading before the window is not counted")
        XCTAssertEqual(window.countableDays(recorded: ["2026-12-10"]), 27)
        XCTAssertEqual(window.countableDays(recorded: ["2026-12-11"]), 28, "today counts once it has a reading")
        XCTAssertEqual(JarvisHealthBuckets.total(values, in: weeks[3]), 14_500)
    }

    func testRollingTrainingWeeksMatchTheWindow() throws {
        let window = try XCTUnwrap(JarvisHealthWindow(weeks: 2, today: "2026-12-11"))
        let weeks = JarvisTrainingWeeks.rolling(entries: [
            JarvisTrainingEntry(day: "2026-11-28", kind: .gym, minutes: 50),
            JarvisTrainingEntry(day: "2026-12-04", kind: .run, minutes: 30),
            JarvisTrainingEntry(day: "2026-12-05", kind: .gym, minutes: 45),
            JarvisTrainingEntry(day: "2026-11-27", kind: .gym, minutes: 60),
        ], window: window, gymTarget: 1, runTarget: 1)
        XCTAssertEqual(weeks.map(\.weekStart), ["2026-11-28", "2026-12-05"])
        XCTAssertEqual(weeks.map(\.gym), [1, 1])
        XCTAssertEqual(weeks.map(\.runs), [1, 0])
        XCTAssertEqual(weeks.map(\.isOnTarget), [true, false])
        XCTAssertEqual(weeks.map(\.isCurrent), [false, true])
    }
}

import XCTest
@testable import JarvisCore

final class HealthInsightsTests: XCTestCase {
    func testWeekStartsOnMondayAndCatchUpSpreadsWhatIsLeft() throws {
        XCTAssertEqual(JarvisHealthDays.weekStart(of: "2026-11-01"), "2026-10-26")
        // Wednesday 2026-10-28: Monday and Tuesday walked 3,000 each against a 21,000 week.
        let values = ["2026-10-26": 3_000.0, "2026-10-27": 3_000.0, "2026-10-28": 500.0, "2026-10-30": 9_999.0]
        let week = try XCTUnwrap(JarvisWeekCatchUp(values: values, today: "2026-10-28", weeklyTarget: 21_000))
        XCTAssertEqual(week.days.count, 7)
        XCTAssertEqual(week.total, 6_500)
        XCTAssertEqual(week.neededPerDay, 15_000.0 / 5.0)
        XCTAssertNil(week.days[4].value, "a day to come has no value even if one is stored")
        XCTAssertTrue(week.days[2].isToday)
    }

    func testEarlierWeeksSkipUnrecordedWeeksAndCompareWithTarget() {
        let values = ["2026-10-19": 5_000.0, "2026-10-20": 5_000.0, "2026-10-05": 100.0]
        let weeks = JarvisWeekTotal.earlierWeeks(values: values, today: "2026-10-28", count: 4, weeklyTarget: 10_000)
        XCTAssertEqual(weeks.map(\.weekStart), ["2026-10-19", "2026-10-05"])
        XCTAssertTrue(weeks[0].reached)
        XCTAssertEqual(weeks[1].difference, -9_900)
    }

    func testTrainingWeeksCountTargetsAndTheRunOfFinishedWeeks() throws {
        let entries = [
            JarvisTrainingEntry(day: "2026-10-12", kind: .gym, minutes: 50),
            JarvisTrainingEntry(day: "2026-10-13", kind: .run, minutes: 30),
            JarvisTrainingEntry(day: "2026-10-19", kind: .gym, minutes: 40),
            JarvisTrainingEntry(day: "2026-10-20", kind: .run, minutes: 30),
            JarvisTrainingEntry(day: "2026-10-27", kind: .gym, minutes: 45),
            JarvisTrainingEntry(day: "2026-10-27", kind: .other, minutes: 60),
        ]
        let weeks = JarvisTrainingWeeks.weeks(entries: entries, today: "2026-10-28", count: 3, gymTarget: 1, runTarget: 1)
        XCTAssertEqual(weeks.map(\.isOnTarget), [true, true, false])
        XCTAssertTrue(weeks[2].isCurrent)
        XCTAssertEqual(JarvisTrainingWeeks.currentRun(in: weeks), 2)
        XCTAssertEqual(weeks[2].minutes, 45, "walks and other activities never add to workout minutes")
        let window = try XCTUnwrap(JarvisHealthWindow(span: .week, today: "2026-10-28"))
        let selected = JarvisTrainingWeeks.weeks(entries: entries, window: window, gymTarget: 1, runTarget: 1)
        XCTAssertEqual(selected.first?.gym, 1)
        XCTAssertEqual(selected.first?.runs, 0)
        XCTAssertEqual(selected.first?.minutes, 45)
        let none = JarvisTrainingWeeks.weeks(entries: entries, today: "2026-10-28", count: 3, gymTarget: nil, runTarget: nil)
        XCTAssertFalse(none.contains { $0.isOnTarget })
    }

    func testWorkoutKindCountsOnlyGymStrengthAndRuns() {
        // Only Apple Health Traditional Strength Training (50) is a gym session.
        for gym in [
            "traditional_strength_training", "traditional_strenght_training", "50", "healthkit_50",
            "HKWorkoutActivityType(rawValue: 50)",
        ] {
            XCTAssertEqual(JarvisHealthLogic.workoutKind(gym), .gym, gym)
            XCTAssertTrue(JarvisHealthLogic.isCountedWorkout(gym), gym)
        }
        for run in [
            "run", "runs", "running", "outdoor_run", "outdoor_running",
            "indoor_run", "indoor_running", "trail_run", "trail_running",
            "track_run", "track_running", "treadmill_run", "treadmill_running",
            "37", "healthkit_37", "HKWorkoutActivityType(rawValue: 37)",
            "HKWorkoutActivityType.init(rawValue: 37)",
        ] {
            XCTAssertEqual(JarvisHealthLogic.workoutKind(run), .run, run)
            XCTAssertTrue(JarvisHealthLogic.isCountedWorkout(run), run)
            XCTAssertEqual(JarvisHealthLocalization.workoutName(run, language: .en), "Running", run)
        }
        for excluded in [
            "walking", "walk", "outdoor_walk", "treadmill_walk", "power_walk", "treadmill",
            "52", "healthkit_52", "HKWorkoutActivityType(rawValue: 52)",
            "cycling", "13", "swimming", "46", "hiking", "yoga", "cardio", "mixed_cardio",
            "high_intensity_interval_training", "hiit", "63", "healthkit_63", "HKWorkoutActivityType(rawValue: 63)",
            "cross_training", "11", "healthkit_11", "HKWorkoutActivityType(rawValue: 11)",
            "core_training", "59", "healthkit_59", "HKWorkoutActivityType(rawValue: 59)",
            "flexibility", "other", "",
            "functional_strength_training", "20", "healthkit_20", "HKWorkoutActivityType(rawValue: 20)",
            "HKWorkoutActivityType.init(rawValue: 20)", "gym", "strength", "strength_training", "weightlifting",
            "chest", "legs_core",
        ] {
            XCTAssertEqual(JarvisHealthLogic.workoutKind(excluded), .other, excluded)
            XCTAssertFalse(JarvisHealthLogic.isCountedWorkout(excluded), excluded)
        }
        // Ambiguous equipment falls back to activity_identifier; a known walk wins over a conflicting identifier.
        XCTAssertEqual(JarvisHealthLogic.workoutKind("treadmill", activityIdentifier: "37"), .run)
        XCTAssertEqual(JarvisHealthLogic.workoutKind("other", activityIdentifier: "running"), .run)
        XCTAssertEqual(JarvisHealthLogic.workoutKind("walking", activityIdentifier: "37"), .other)
        XCTAssertEqual(JarvisHealthLogic.workoutKind("treadmill_walk", activityIdentifier: "running"), .other)

        // A logged muscle entry is never a session; manual cardio/other counts as a run only with an explicit title.
        XCTAssertEqual(
            JarvisHealthLogic.workoutKind(type: "other", session: nil, muscleGroups: [.core], isManual: true),
            .other
        )
        XCTAssertEqual(
            JarvisHealthLogic.workoutKind(type: "gym", session: "chest", muscleGroups: [], isManual: true),
            .other
        )
        XCTAssertEqual(
            JarvisHealthLogic.workoutKind(type: "core_training", session: nil, muscleGroups: [], isManual: false),
            .other
        )
        XCTAssertEqual(
            JarvisHealthLogic.workoutKind(type: "other", session: "cardio", muscleGroups: [.cardio], title: "Morning run", isManual: true),
            .run
        )
        XCTAssertEqual(
            JarvisHealthLogic.workoutKind(type: "other", session: "cardio", muscleGroups: [.cardio], title: "Treadmill run", isManual: true),
            .run
        )
        XCTAssertEqual(
            JarvisHealthLogic.workoutKind(type: "other", session: "other", muscleGroups: [], title: "Løbetur", isManual: true),
            .run
        )
        for rejected in ["Treadmill", "Treadmill walk", "Walking to the gym", "Gåtur til gym"] {
            XCTAssertEqual(
                JarvisHealthLogic.workoutKind(type: "other", session: "cardio", muscleGroups: [.cardio], title: rejected, isManual: true),
                .other,
                rejected
            )
            XCTAssertEqual(JarvisHealthLogic.classifyManualTitle(rejected), .other, rejected)
        }
        XCTAssertEqual(
            JarvisHealthLogic.workoutKind(type: "other", session: "cardio", muscleGroups: [.cardio], isManual: true),
            .other
        )
        XCTAssertEqual(
            JarvisHealthLogic.workoutKind(row: [
                "workout_type": .string("other"),
                "session": .string("cardio"),
                "muscle_groups": .array([.string("Cardio")]),
                "title": .string("Morning run"),
                "manual_workout_id": .string("m1"),
            ]),
            .run
        )
    }

    func testAGenericStrengthLabelNeedsTraditionalStrengthEvidence() {
        let unknown = JarvisHealthLocalization.string(.workoutUnverifiedStrength, language: .en)
        for label in ["gym", "strength", "Strength_Training", "strenght_training", "weight_training",
                      "weightlifting", "gym_workout", "Gym Session"] {
            for identifier in [nil, "", "gym", "9999"] as [String?] {
                XCTAssertEqual(JarvisHealthLogic.workoutKind(label, activityIdentifier: identifier), .other, label)
                XCTAssertTrue(JarvisHealthLogic.isUnverifiedStrength(label, activityIdentifier: identifier), label)
            }
            for identifier in ["traditional_strength_training", "Traditional Strength Training", "50",
                               "HKWorkoutActivityType(rawValue: 50)"] {
                XCTAssertEqual(JarvisHealthLogic.workoutKind(label, activityIdentifier: identifier), .gym, label)
                XCTAssertFalse(JarvisHealthLogic.isUnverifiedStrength(label, activityIdentifier: identifier), label)
            }
            // Another known Apple activity settles it: not a gym session, a run or an open question.
            for identifier in ["20", "functional_strength_training", "walking", "37"] {
                XCTAssertEqual(JarvisHealthLogic.workoutKind(label, activityIdentifier: identifier), .other, label)
                XCTAssertFalse(JarvisHealthLogic.isUnverifiedStrength(label, activityIdentifier: identifier), label)
            }
        }
        XCTAssertTrue(JarvisHealthLogic.isUnverifiedStrength("other", activityIdentifier: "weightlifting"))
        for type in ["walking", "other", "running", "functional_strength_training", "traditional_strength_training", ""] {
            XCTAssertFalse(JarvisHealthLogic.isUnverifiedStrength(type), type)
        }
        // A title is a guess, so it neither counts a synced row nor changes what is unknown about it.
        let titled: [String: JSONValue] = [
            "workout_type": .string("other"), "title": .string("Traditional Strength Training"),
        ]
        XCTAssertEqual(JarvisHealthLogic.workoutKind(row: titled), .other)
        XCTAssertEqual(WatchTraining.name(["workout_type": .string("gym"), "healthkit_id": .string("hk")]), unknown)
    }

    func testLiftRecordsMarkGainOverEarlierBestAndStrengthComparesNinetyDaysBack() throws {
        func lift(_ id: String, _ day: String, _ kg: Double, _ reps: Int) -> JarvisLiftEntry {
            JarvisLiftEntry(id: id, exercise: "Bench press", day: day, weightKg: kg, reps: reps, sets: 3)
        }
        let entries = [lift("a", "2026-06-01", 80, 6), lift("b", "2026-10-01", 90, 6), lift("c", "2026-10-20", 85, 6)]
        XCTAssertEqual(JarvisLiftStrength.estimate(weightKg: 90, reps: 6), 108, accuracy: 0.0001)
        let records = JarvisLiftStrength.records(entries)
        XCTAssertEqual(records.map(\.id), ["c", "b", "a"])
        XCTAssertEqual(try XCTUnwrap(records[1].gain), 12, accuracy: 0.0001)
        XCTAssertTrue(records[1].isPersonalRecord)
        XCTAssertFalse(records[0].isPersonalRecord)
        XCTAssertNil(records[2].gain)
        let rows = JarvisLiftStrength.strength(entries: entries, today: "2026-10-28", bodyWeightKg: 90)
        XCTAssertEqual(rows.count, 1)
        XCTAssertEqual(rows[0].estimate, 108, accuracy: 0.0001)
        XCTAssertEqual(try XCTUnwrap(rows[0].multipleOfBodyWeight), 1.2, accuracy: 0.0001)
        XCTAssertEqual(try XCTUnwrap(rows[0].change90Days), 12, accuracy: 0.0001)
    }

    func testSameDayLiftsOrderByTimeNotByIdText() throws {
        let day = "2026-10-20"
        func lift(_ id: String, hour: Double, kg: Double) -> JarvisLiftEntry {
            JarvisLiftEntry(id: id, exercise: "Squat", day: day, performedAt: Date(timeIntervalSince1970: 1_760_000_000 + hour * 3_600),
                            weightKg: kg, reps: 5, sets: 3)
        }
        // Ids "10" and "2" sort the wrong way as text; the later lift is the heavier one and must be the record.
        let records = JarvisLiftStrength.records([lift("2", hour: 1, kg: 100), lift("10", hour: 3, kg: 110)])
        XCTAssertEqual(records.map(\.id), ["10", "2"])
        XCTAssertTrue(records[0].isPersonalRecord)
        XCTAssertNil(records[1].gain)
        // Without times, the list order (newest first) decides.
        let flat = ["10", "2"].map { JarvisLiftEntry(id: $0, exercise: "Squat", day: day, weightKg: 100, reps: 5, sets: 3) }
        XCTAssertEqual(JarvisLiftStrength.records(flat).map(\.id), ["10", "2"])
    }

    func testCatchUpNeedsNothingOnceTheWeekIsReached() throws {
        let values = ["2026-10-26": 12_000.0, "2026-10-27": 12_000.0]
        let week = try XCTUnwrap(JarvisWeekCatchUp(values: values, today: "2026-10-27", weeklyTarget: 21_000))
        XCTAssertTrue(week.isReached)
        XCTAssertEqual(week.neededPerDay, 0)
    }

    func testLoggedDaysStretches() {
        let logged: Set<String> = ["2026-10-20", "2026-10-21", "2026-10-22", "2026-10-26", "2026-10-27"]
        let running = JarvisLoggedDays(logged: logged, today: "2026-10-28", windowDays: 14)
        XCTAssertEqual(running.loggedCount, 5)
        XCTAssertEqual(running.longestStretch, 3)
        XCTAssertEqual(running.currentStretch, 2, "yesterday still counts while today has no meal")
        XCTAssertEqual(running.previousStretch, 3)
        let broken = JarvisLoggedDays(logged: logged, today: "2026-10-30", windowDays: 14)
        XCTAssertEqual(broken.currentStretch, 0)
        XCTAssertEqual(broken.previousStretch, 2)
    }
}

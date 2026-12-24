import Foundation
import XCTest
@testable import JarvisCore

final class WatchTrainingTests: XCTestCase {
    private let now = Date(timeIntervalSince1970: 1_800_000_000)

    private struct Store: JarvisGymLogStore {
        var items: [JarvisGymLogEntry] = []
        func entries(since: Date) async throws -> [JarvisGymLogEntry] { items }
    }

    private func ago(_ hours: Double) -> Date { now.addingTimeInterval(-hours * 3_600) }

    private func log(_ id: String, hoursAgo: Double,
                     _ groups: [JarvisMuscleGroup] = [.chest, .triceps]) -> JarvisGymLogEntry {
        .init(performedAt: ago(hoursAgo), session: groups == [.cardio] ? .cardio : .chest, muscleGroups: groups,
              manualWorkoutID: id, manualDurationMinutes: 45)
    }

    private func runLog(_ id: String, hoursAgo: Double) -> JarvisGymLogEntry {
        .init(performedAt: ago(hoursAgo), session: .cardio, muscleGroups: [.cardio], durationMinutes: 45,
              manualWorkoutID: id, manualDurationMinutes: 45, title: "Morning run")
    }

    private func apple(_ id: String, _ activity: String, hoursAgo: Double, distance: Double? = nil) -> JarvisGymLogEntry {
        .init(performedAt: ago(hoursAgo), session: activity == "running" ? .cardio : .strength, durationMinutes: 50,
              healthKitID: id, healthActivity: activity, distance: distance, distanceUnit: distance.map { _ in "km" })
    }

    private func reading(
        saved: [JarvisGymLogEntry], device: any JarvisGymLogStore = Store(), synced: any JarvisGymLogStore = Store()
    ) async throws -> WatchTraining.Reading {
        try await WatchTraining(saved: Store(items: saved), device: device, synced: synced).read(since: ago(168))
    }

    private func read(
        saved: [JarvisGymLogEntry], device: [JarvisGymLogEntry] = [], synced: [JarvisGymLogEntry] = []
    ) async throws -> [JarvisGymLogEntry] {
        try await reading(saved: saved, device: Store(items: device), synced: Store(items: synced)).entries
    }

    private func counts(_ entries: [JarvisGymLogEntry]) -> [Int] {
        let value = WatchTraining.counts(entries, since: ago(72), now: now)
        return [value.gym, value.runs]
    }

    func testADaysMusclesDescribeEachTraditionalStrengthWorkoutWithoutAddingOne() async throws {
        // The logs are this morning (07:00 and 08:00) and the workouts at night, more than two hours away.
        let logs = [log("m1", hoursAgo: 1), log("m2", hoursAgo: 2, [.chest, .back])]
        let union: JSONValue = .array([.string("Chest"), .string("Back"), .string("Triceps")])

        let none = try await read(saved: logs)
        XCTAssertEqual(counts(none), [0, 0])
        let muscleRows = WatchTraining.rows(none)
        XCTAssertEqual(muscleRows.map { $0["id"] }, [.string("m1")])
        XCTAssertTrue(muscleRows.allSatisfy { WatchTraining.isMuscleRow($0) })
        XCTAssertEqual(muscleRows.first?["muscle_groups"], union)
        XCTAssertNil(muscleRows.first?["duration_seconds"])

        let gym = apple("hk-gym", "traditional_strength_training", hoursAgo: 8)
        let one = try await read(saved: logs, device: [gym], synced: [gym])
        XCTAssertEqual(counts(one), [1, 0])
        let oneRows = WatchTraining.rows(one)
        XCTAssertEqual(oneRows.map { $0["id"] }, [.string("hk-gym")])
        XCTAssertEqual(oneRows.first?["muscle_groups"], union)
        XCTAssertEqual(oneRows.first?["duration_seconds"], .number(3_000))
        XCTAssertEqual(WatchTraining.name(oneRows[0]), "Chest, Back, Triceps")

        let second = apple("hk-second", "traditional_strength_training", hoursAgo: 6)
        let two = try await read(saved: logs, device: [gym, second])
        XCTAssertEqual(counts(two), [2, 0])
        let twoRows = WatchTraining.rows(two)
        XCTAssertEqual(twoRows.map { $0["id"] }, [.string("hk-second"), .string("hk-gym")])
        XCTAssertEqual(twoRows.map { $0["muscle_groups"] }, [union, union])
        XCTAssertEqual(JarvisMuscleDays(two).dayCounts(), [.chest: 1, .back: 1, .triceps: 1])
    }

    func testALateSyncedWorkoutAndAMovedLogAreReflectedAtOnce() async throws {
        let gym = apple("hk-gym", "traditional_strength_training", hoursAgo: 8)
        let synced = try await read(saved: [log("m1", hoursAgo: 1)], synced: [gym])
        XCTAssertEqual(WatchTraining.rows(synced).map { $0["id"] }, [.string("hk-gym")])
        XCTAssertNotNil(WatchTraining.rows(synced).first?["muscle_groups"])

        // The log's date is edited to yesterday.
        let moved = try await read(saved: [log("m1", hoursAgo: 30)], synced: [gym])
        let rows = WatchTraining.rows(moved)
        XCTAssertEqual(rows.map { $0["id"] }, [.string("hk-gym"), .string("m1")])
        XCTAssertNil(rows.first?["muscle_groups"])
        XCTAssertEqual(counts(moved), [1, 0])
    }

    func testOnlyTraditionalStrengthTrainingIsAGymSession() async throws {
        let functional = apple("hk-functional", "functional_strength_training", hoursAgo: 2)
        let entries = try await read(saved: [log("m1", hoursAgo: 1)], device: [functional])
        XCTAssertEqual(counts(entries), [0, 0])
        let rows = WatchTraining.rows(entries)
        XCTAssertEqual(rows.map { $0["id"] }, [.string("m1"), .string("hk-functional")])
        XCTAssertNil(rows.last?["muscle_groups"])
    }

    func testALateAppleHealthReadingReplacesAKeptGenericStrengthRow() async throws {
        let generic = apple("hk-gym", "gym", hoursAgo: 8)
        let muscles = log("m1", hoursAgo: 1)
        let before = try await reading(saved: [muscles], synced: Store(items: [generic]))
        XCTAssertEqual(counts(before.entries), [0, 0])
        let kept = WatchTraining.rows(before.entries)
        XCTAssertEqual(kept.map { $0["id"] }, [.string("m1"), .string("hk-gym")])

        let strength = apple("hk-gym", "traditional_strength_training", hoursAgo: 8)
        let late = try await reading(saved: [muscles], device: Store(items: [strength]),
                                     synced: JarvisUnavailableGymLogStore())
        let shown = WatchTraining.keeping(kept, adding: WatchTraining.rows(late.entries), since: ago(168))
        XCTAssertEqual(shown.map { $0["id"] }, [.string("hk-gym")])
        XCTAssertEqual(shown.first?["workout_type"], .string("traditional_strength_training"))
        XCTAssertNotNil(shown.first?["muscle_groups"])

        // Once confirmed, the generic label does not take the workout back, and it counts once.
        let both = try await read(saved: [muscles], device: [strength], synced: [generic])
        XCTAssertEqual(counts(both), [1, 0])
        let stale = try await reading(saved: [muscles], device: JarvisUnavailableGymLogStore(),
                                      synced: Store(items: [generic]))
        XCTAssertEqual(WatchTraining.keeping(shown, adding: WatchTraining.rows(stale.entries), since: ago(168)), shown)
    }

    func testTheDayIsCopenhagensAcrossMidnight() async throws {
        // Log at 00:30 on 15 January, workout at 23:30 on 14 January: an hour apart but not the same day.
        let apart = try await read(saved: [log("m1", hoursAgo: 8.5)],
                                   device: [apple("hk-gym", "traditional_strength_training", hoursAgo: 9.5)])
        XCTAssertEqual(WatchTraining.rows(apart).map { $0["id"] }, [.string("m1"), .string("hk-gym")])
        XCTAssertNil(WatchTraining.rows(apart).last?["muscle_groups"])

        // A 00:30 workout is still the day before in UTC, but the same local day as the 08:00 log.
        let same = try await read(saved: [log("m1", hoursAgo: 1)],
                                  device: [apple("hk-gym", "traditional_strength_training", hoursAgo: 8.5)])
        XCTAssertEqual(WatchTraining.rows(same).map { $0["id"] }, [.string("hk-gym")])
        XCTAssertNotNil(WatchTraining.rows(same).first?["muscle_groups"])
    }

    func testCardioAloneIsAMuscleRecordAndOnlyARunLogJoinsARun() async throws {
        var draft = WatchSessionLogDraft()
        draft.toggle(.cardio)
        XCTAssertEqual(draft.iPhonePlace, "Health > Training")

        let run = apple("hk-run", "running", hoursAgo: 1.2)
        let entries = try await read(saved: [log("m1", hoursAgo: 1, [.cardio])], device: [run])
        XCTAssertEqual(counts(entries), [0, 1])
        let rows = WatchTraining.rows(entries)
        XCTAssertEqual(rows.count, 2)
        XCTAssertEqual(WatchTraining.name(rows[0]), "Cardio")
        XCTAssertEqual(JarvisHealthLogic.workoutKind(row: rows[0]), .other)

        let logged = try await read(saved: [runLog("r1", hoursAgo: 1)], device: [run])
        XCTAssertEqual(counts(logged), [0, 1])
        XCTAssertEqual(WatchTraining.rows(logged).map { $0["id"] }, [.string("r1")])
    }

    func testLastWeeksSessionStaysInTheListButNotInThisWeeksCounts() async throws {
        let entries = try await read(saved: [], device: [apple("hk-gym", "traditional_strength_training", hoursAgo: 100)])
        XCTAssertEqual(counts(entries), [0, 0])
        XCTAssertEqual(WatchTraining.rows(entries).count, 1)
    }

    func testUnreadableLogsFailButAnUnreadableAppleHealthSourceMarksTheReadingIncomplete() async throws {
        let strength = apple("hk-gym", "traditional_strength_training", hoursAgo: 20)
        let locked = try await reading(saved: [log("m1", hoursAgo: 1)], device: JarvisUnavailableGymLogStore(),
                                       synced: Store(items: [strength]))
        XCTAssertFalse(locked.complete)
        XCTAssertEqual(counts(locked.entries), [1, 0])

        let neither = try await reading(saved: [log("m1", hoursAgo: 1)], device: JarvisUnavailableGymLogStore(),
                                        synced: JarvisUnavailableGymLogStore())
        XCTAssertFalse(neither.complete)
        XCTAssertEqual(neither.entries.map(\.manualWorkoutID), ["m1"])
        XCTAssertEqual(WatchTraining.keeping([], adding: WatchTraining.rows(neither.entries), since: ago(168)),
                       WatchTraining.rows(neither.entries))

        let empty = try await reading(saved: [log("m1", hoursAgo: 1)])
        XCTAssertTrue(empty.complete)

        do {
            _ = try await WatchTraining(saved: JarvisUnavailableGymLogStore(), device: Store(items: [strength]),
                                        synced: Store()).read(since: ago(168))
            XCTFail("A saved session must not silently disappear")
        } catch {
            XCTAssertEqual(error as? JarvisGymLogError, .unavailable)
        }
    }

    func testARunNotYetUploadedSurvivesALockedIPhoneAndCountsOnceAfterUnlock() async throws {
        let run = apple("hk-run", "running", hoursAgo: 20, distance: 5.2)
        let logged = log("m1", hoursAgo: 1)
        let kept = WatchTraining.rows(try await reading(saved: [logged], device: Store(items: [run])).entries)

        let locked = try await reading(saved: [logged], device: JarvisUnavailableGymLogStore())
        let partial = WatchTraining.rows(locked.entries)
        XCTAssertEqual(partial.map { $0["id"] }, [.string("m1")])
        let shown = WatchTraining.keeping(kept, adding: partial, since: ago(168))
        XCTAssertEqual(shown, kept)
        XCTAssertEqual(WatchTraining.keeping(shown, adding: partial, since: ago(168)), kept)

        let unlocked = try await reading(saved: [logged], device: Store(items: [run]), synced: Store(items: [run]))
        XCTAssertTrue(unlocked.complete)
        XCTAssertEqual(counts(unlocked.entries), [0, 1])
        XCTAssertEqual(WatchTraining.rows(unlocked.entries), kept)
    }

    func testAFailedUploadedRowReadShowsNewMusclesAtOnceAndCountsTheirWorkoutAfterACompleteRead() async throws {
        let run = apple("hk-run", "running", hoursAgo: 20, distance: 5.2)
        let uploadedOnly = apple("hk-uploaded", "running", hoursAgo: 40)
        let strength = apple("hk-gym", "traditional_strength_training", hoursAgo: 2)
        let before = try await reading(saved: [], device: Store(items: [run]),
                                       synced: Store(items: [run, uploadedOnly]))

        let failed = try await reading(saved: [log("m1", hoursAgo: 1)], device: Store(items: [run, strength]),
                                       synced: JarvisUnavailableGymLogStore())
        XCTAssertFalse(failed.complete)
        let shown = WatchTraining.keeping(WatchTraining.rows(before.entries),
                                          adding: WatchTraining.rows(failed.entries), since: ago(168))
        XCTAssertEqual(shown.map { $0["id"] }, [.string("hk-gym"), .string("hk-run"), .string("hk-uploaded")])
        XCTAssertNotNil(shown.first?["muscle_groups"])

        var good = WatchHealthSnapshot(now: now)
        (good.gym, good.runs) = (counts(before.entries)[0], counts(before.entries)[1])
        var waiting = WatchHealthSnapshot(now: now.addingTimeInterval(60))
        waiting.trainingIncomplete = true
        let held = waiting.retaining(good)
        XCTAssertEqual([held.gym, held.runs], [0, 2])

        let complete = try await reading(saved: [log("m1", hoursAgo: 1)], device: Store(items: [run, strength]),
                                         synced: Store(items: [run, uploadedOnly, strength]))
        XCTAssertTrue(complete.complete)
        XCTAssertEqual(counts(complete.entries), [1, 2])
        XCTAssertEqual(WatchTraining.rows(complete.entries).map { $0["id"] }, shown.map { $0["id"] })
        var fresh = WatchHealthSnapshot(now: now.addingTimeInterval(120))
        (fresh.gym, fresh.runs) = (counts(complete.entries)[0], counts(complete.entries)[1])
        let recovered = fresh.retaining(held)
        XCTAssertEqual([recovered.gym, recovered.runs], [1, 2])
        XCTAssertNil(recovered.trainingIncomplete)
    }

    func testMusclesLoggedWhileLockedShowOnTheKeptAppleHealthWorkout() async throws {
        let strength = apple("hk-gym", "traditional_strength_training", hoursAgo: 4)
        let kept = WatchTraining.rows([strength])
        let partial = WatchTraining.rows([log("m1", hoursAgo: 1)])

        let joined = WatchTraining.keeping(kept, adding: partial, since: ago(168))
        let complete = try await read(saved: [log("m1", hoursAgo: 1)], device: [strength])
        XCTAssertEqual(joined, WatchTraining.rows(complete))
        XCTAssertEqual(WatchTraining.keeping(joined, adding: partial, since: ago(168)), joined)
    }

    func testMusclesEditedMovedOrDeletedWhileLockedUpdateTheKeptWorkout() async throws {
        let complete = try await read(saved: [log("m1", hoursAgo: 21)],
                                      device: [apple("hk-gym", "traditional_strength_training", hoursAgo: 20)])
        let kept = WatchTraining.rows(complete)
        XCTAssertEqual(kept.map { $0["id"] }, [.string("hk-gym")])

        let edited = WatchTraining.keeping(kept, adding: WatchTraining.rows([log("m1", hoursAgo: 21, [.back])]),
                                           since: ago(168))
        XCTAssertEqual(edited.map { $0["id"] }, [.string("hk-gym")])
        XCTAssertEqual(edited.first?["muscle_groups"], .array([.string("Back")]))

        let moved = WatchTraining.keeping(kept, adding: WatchTraining.rows([log("m1", hoursAgo: 1)]), since: ago(168))
        XCTAssertEqual(moved.map { $0["id"] }, [.string("m1"), .string("hk-gym")])
        XCTAssertNil(moved.last?["muscle_groups"])

        let deleted = WatchTraining.keeping(kept, adding: [], since: ago(168))
        XCTAssertEqual(deleted.map { $0["id"] }, [.string("hk-gym")])
        XCTAssertNil(deleted.first?["muscle_groups"])
        XCTAssertTrue(WatchTraining.keeping(kept, adding: [], since: ago(10)).isEmpty)
    }

    func testARunLoggedWhileLockedJoinsTheKeptRunAndDeletingItLeavesTheRun() async throws {
        let run = apple("hk-run", "running", hoursAgo: 4)
        let kept = WatchTraining.rows([run])
        let partial = WatchTraining.rows([runLog("r1", hoursAgo: 2.5)])

        let joined = WatchTraining.keeping(kept, adding: partial, since: ago(168))
        let complete = try await read(saved: [runLog("r1", hoursAgo: 2.5)], device: [run])
        XCTAssertEqual(joined, WatchTraining.rows(complete))
        XCTAssertEqual(WatchTraining.keeping(joined, adding: partial, since: ago(168)), joined)

        let deleted = WatchTraining.keeping(joined, adding: [], since: ago(168))
        XCTAssertEqual(deleted.map { $0["id"] }, [.string("hk-run")])
        XCTAssertNil(deleted.first?["manual_workout_id"])
    }

    func testAFailedReadKeepsThisWeeksCountsUntilAGoodRead() {
        var good = WatchHealthSnapshot(now: now)
        good.gym = 2
        good.runs = 1
        var locked = WatchHealthSnapshot(now: now.addingTimeInterval(60))
        locked.trainingIncomplete = true

        let kept = locked.retaining(good)
        XCTAssertEqual([kept.gym, kept.runs], [2, 1])
        XCTAssertEqual(kept.trainingIncomplete, true)
        XCTAssertEqual(kept.generatedAt, good.generatedAt)
        // A push that says nothing about training does not clear the mark.
        XCTAssertEqual(WatchHealthSnapshot(now: now.addingTimeInterval(120)).retaining(kept).trainingIncomplete, true)

        var unlocked = WatchHealthSnapshot(now: now.addingTimeInterval(180))
        unlocked.gym = 3
        unlocked.runs = 1
        let recovered = unlocked.retaining(kept)
        XCTAssertEqual(recovered.gym, 3)
        XCTAssertNil(recovered.trainingIncomplete)
    }

    func testLastWeeksCountsAreNotShownAsThisWeeksWhenTheFirstReadFails() {
        var good = WatchHealthSnapshot(now: now)
        good.gym = 2
        good.runs = 1
        good.weeklyKcal = 900
        var locked = WatchHealthSnapshot(now: now.addingTimeInterval(7 * 86_400))
        locked.trainingIncomplete = true

        let value = locked.retaining(good)
        XCTAssertNil(value.gym)
        XCTAssertNil(value.runs)
        XCTAssertNil(value.weeklyKcal)
        XCTAssertEqual(value.weekStart, locked.weekStart)
        XCTAssertEqual(value.trainingIncomplete, true)
    }
}

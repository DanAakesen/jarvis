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

    private func log(_ id: String, hoursAgo: Double, _ groups: [JarvisMuscleGroup] = [.chest, .triceps],
                     link: String? = nil) -> JarvisGymLogEntry {
        .init(performedAt: ago(hoursAgo), session: groups == [.cardio] ? .cardio : .chest, muscleGroups: groups,
              durationMinutes: 45, manualWorkoutID: id, manualDurationMinutes: 45, healthKitID: link)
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

    func testASessionSavedOnTheWatchCountsOnceWithOrWithoutItsAppleHealthCopies() async throws {
        let logged = try await read(saved: [log("m1", hoursAgo: 1)])
        XCTAssertEqual(counts(logged), [1, 0])

        let strength = apple("hk-gym", "traditional_strength_training", hoursAgo: 2)
        let run = apple("hk-run", "running", hoursAgo: 20, distance: 5.2)
        let all = try await read(saved: [log("m1", hoursAgo: 1, link: "hk-gym")], device: [strength, run], synced: [strength, run])
        XCTAssertEqual(counts(all), [1, 1])

        let rows = WatchTraining.rows(all)
        XCTAssertEqual(rows.map { $0["id"] }, [.string("m1"), .string("hk-run")])
        XCTAssertEqual(rows.map(JarvisHealthLogic.workoutKind(row:)), [.gym, .run])
        XCTAssertEqual(WatchTraining.name(rows[0]), "Chest, Triceps")
        XCTAssertEqual(WatchTraining.name(rows[1]), JarvisHealthLocalization.workoutName("running", language: .en))
        XCTAssertEqual(rows[1]["distance_value"], .number(5.2))
        XCTAssertEqual(rows[1]["distance_unit"], .string("km"))
    }

    func testOnlyALinkedLogJoinsItsWorkoutAndKeepsItsOwnTime() async throws {
        let strength = apple("hk-gym", "traditional_strength_training", hoursAgo: 4)
        let unlinked = try await read(saved: [log("m1", hoursAgo: 4)], device: [strength])
        XCTAssertEqual(counts(unlinked), [2, 0])

        let linked = try await read(saved: [log("m1", hoursAgo: 2.5, link: "HK-GYM")], device: [strength])
        XCTAssertEqual(counts(linked), [1, 0])
        XCTAssertEqual(linked.map(\.performedAt), [ago(2.5)])
        XCTAssertEqual(linked.first?.durationMinutes, 50)
    }

    func testCardioAloneIsListedButNeverCountedOrJoinedToARun() async throws {
        var draft = WatchSessionLogDraft()
        draft.toggle(.cardio)
        XCTAssertTrue(draft.isCardioOnly)
        XCTAssertEqual(draft.iPhonePlace, "Health > Training > Activities")

        let entries = try await read(saved: [log("m1", hoursAgo: 1, [.cardio])],
                                     device: [apple("hk-run", "running", hoursAgo: 1.2)])
        XCTAssertEqual(counts(entries), [0, 1])
        let rows = WatchTraining.rows(entries)
        XCTAssertEqual(rows.count, 2)
        XCTAssertEqual(WatchTraining.name(rows[0]), "Cardio")
        XCTAssertEqual(JarvisHealthLogic.workoutKind(row: rows[0]), .other)
    }

    func testLastWeeksSessionStaysInTheListButNotInThisWeeksCounts() async throws {
        let entries = try await read(saved: [log("m1", hoursAgo: 100)])
        XCTAssertEqual(counts(entries), [0, 0])
        XCTAssertEqual(WatchTraining.rows(entries).count, 1)
    }

    func testUnreadableLogsFailButAnUnreadableAppleHealthSourceMarksTheReadingIncomplete() async throws {
        let strength = apple("hk-gym", "traditional_strength_training", hoursAgo: 20)
        let locked = try await reading(saved: [log("m1", hoursAgo: 1)], device: JarvisUnavailableGymLogStore(),
                                       synced: Store(items: [strength]))
        XCTAssertFalse(locked.complete)
        XCTAssertEqual(counts(locked.entries), [2, 0])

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
        XCTAssertEqual(counts(unlocked.entries), [1, 1])
        XCTAssertEqual(WatchTraining.rows(unlocked.entries), kept)
    }

    func testAFailedUploadedRowReadListsANewLogAtOnceAndCountsItOnceAfterACompleteRead() async throws {
        let run = apple("hk-run", "running", hoursAgo: 20, distance: 5.2)
        let uploadedOnly = apple("hk-uploaded", "running", hoursAgo: 40)
        let strength = apple("hk-gym", "traditional_strength_training", hoursAgo: 2)
        let before = try await reading(saved: [], device: Store(items: [run]),
                                       synced: Store(items: [run, uploadedOnly]))

        let failed = try await reading(saved: [log("m1", hoursAgo: 1, link: "hk-gym")], device: Store(items: [run, strength]),
                                       synced: JarvisUnavailableGymLogStore())
        XCTAssertFalse(failed.complete)
        let shown = WatchTraining.keeping(WatchTraining.rows(before.entries),
                                          adding: WatchTraining.rows(failed.entries), since: ago(168))
        XCTAssertEqual(shown.map { $0["id"] }, [.string("m1"), .string("hk-run"), .string("hk-uploaded")])

        var good = WatchHealthSnapshot(now: now)
        (good.gym, good.runs) = (counts(before.entries)[0], counts(before.entries)[1])
        var waiting = WatchHealthSnapshot(now: now.addingTimeInterval(60))
        waiting.trainingIncomplete = true
        let held = waiting.retaining(good)
        XCTAssertEqual([held.gym, held.runs], [0, 2])

        let complete = try await reading(saved: [log("m1", hoursAgo: 1, link: "hk-gym")], device: Store(items: [run, strength]),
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

    func testALogLinkedWhileLockedJoinsTheKeptAppleHealthWorkoutAndUnlinkingSplitsIt() async throws {
        let strength = apple("hk-gym", "traditional_strength_training", hoursAgo: 4)
        let kept = WatchTraining.rows([strength])
        let partial = WatchTraining.rows([log("m1", hoursAgo: 2.5, link: "hk-gym")])

        let joined = WatchTraining.keeping(kept, adding: partial, since: ago(168))
        let complete = try await read(saved: [log("m1", hoursAgo: 2.5, link: "hk-gym")], device: [strength])
        XCTAssertEqual(joined, WatchTraining.rows(complete))
        XCTAssertEqual(WatchTraining.keeping(joined, adding: partial, since: ago(168)), joined)

        let split = WatchTraining.keeping(joined, adding: WatchTraining.rows([log("m1", hoursAgo: 2.5)]), since: ago(168))
        XCTAssertEqual(split.count, 2)
        XCTAssertTrue(split.contains { $0["id"] == .string("hk-gym") && $0["manual_workout_id"] == nil })
        XCTAssertTrue(split.contains { $0["id"] == .string("m1") && $0["apple_workout_id"] == nil })

        let apart = WatchTraining.keeping(kept, adding: WatchTraining.rows([log("m2", hoursAgo: 4)]), since: ago(168))
        XCTAssertEqual(apart.count, 2)
    }

    func testALogDeletedWhileLockedLeavesItsAppleHealthWorkoutAndOldRowsDropOut() async throws {
        let complete = try await read(saved: [log("m1", hoursAgo: 20, link: "hk-gym"), log("m2", hoursAgo: 30)],
                                      device: [apple("hk-gym", "traditional_strength_training", hoursAgo: 20.5)])
        let kept = WatchTraining.rows(complete)

        let shown = WatchTraining.keeping(kept, adding: [], since: ago(168))
        XCTAssertEqual(shown.map { $0["id"] }, [.string("hk-gym")])
        XCTAssertNil(shown.first?["manual_workout_id"])
        XCTAssertNil(shown.first?["muscle_groups"])
        XCTAssertTrue(WatchTraining.keeping(kept, adding: [], since: ago(10)).isEmpty)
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

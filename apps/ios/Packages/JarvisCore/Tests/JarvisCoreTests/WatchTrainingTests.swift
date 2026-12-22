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

    private func log(_ id: String, hoursAgo: Double, _ groups: [JarvisMuscleGroup] = [.chest, .triceps]) -> JarvisGymLogEntry {
        .init(performedAt: ago(hoursAgo), session: groups == [.cardio] ? .cardio : .chest, muscleGroups: groups,
              durationMinutes: 45, manualWorkoutID: id, manualDurationMinutes: 45)
    }

    private func apple(_ id: String, _ activity: String, hoursAgo: Double, distance: Double? = nil) -> JarvisGymLogEntry {
        .init(performedAt: ago(hoursAgo), session: activity == "running" ? .cardio : .strength, durationMinutes: 50,
              healthKitID: id, healthActivity: activity, distance: distance, distanceUnit: distance.map { _ in "km" })
    }

    private func read(
        saved: [JarvisGymLogEntry], device: [JarvisGymLogEntry] = [], synced: [JarvisGymLogEntry] = []
    ) async throws -> [JarvisGymLogEntry] {
        try await WatchTraining(saved: Store(items: saved), device: Store(items: device), synced: Store(items: synced))
            .entries(since: ago(168))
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
        let all = try await read(saved: [log("m1", hoursAgo: 1)], device: [strength, run], synced: [strength, run])
        XCTAssertEqual(counts(all), [1, 1])

        let rows = WatchTraining.rows(all)
        XCTAssertEqual(rows.map { $0["id"] }, [.string("m1"), .string("hk-run")])
        XCTAssertEqual(rows.map(JarvisHealthLogic.workoutKind(row:)), [.gym, .run])
        XCTAssertEqual(WatchTraining.name(rows[0]), "Chest, Triceps")
        XCTAssertEqual(WatchTraining.name(rows[1]), JarvisHealthLocalization.workoutName("running", language: .en))
        XCTAssertEqual(rows[1]["distance_value"], .number(5.2))
        XCTAssertEqual(rows[1]["distance_unit"], .string("km"))
    }

    func testALateLogMergesOnlyInsideTheTwoHourRuleAndKeepsItsOwnTime() async throws {
        let strength = apple("hk-gym", "traditional_strength_training", hoursAgo: 4)
        let inside = try await read(saved: [log("m1", hoursAgo: 2.5)], device: [strength])
        XCTAssertEqual(counts(inside), [1, 0])

        let outside = try await read(saved: [log("m2", hoursAgo: 1)], device: [strength])
        XCTAssertEqual(counts(outside), [2, 0])
        XCTAssertEqual(outside.map(\.performedAt).sorted(), [ago(4), ago(1)])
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

    func testUnreadableLogsFailButAnUnreadableAppleHealthSourceDoesNot() async throws {
        let strength = apple("hk-gym", "traditional_strength_training", hoursAgo: 20)
        let locked = try await WatchTraining(saved: Store(items: [log("m1", hoursAgo: 1)]),
                                             device: JarvisUnavailableGymLogStore(), synced: Store(items: [strength]))
            .entries(since: ago(168))
        XCTAssertEqual(counts(locked), [2, 0])

        do {
            _ = try await WatchTraining(saved: JarvisUnavailableGymLogStore(), device: Store(items: [strength]),
                                        synced: Store()).entries(since: ago(168))
            XCTFail("A saved session must not silently disappear")
        } catch {
            XCTAssertEqual(error as? JarvisGymLogError, .unavailable)
        }
    }
}

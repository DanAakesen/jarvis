import XCTest
@testable import JarvisCore

final class TrainingLogTests: XCTestCase {
    func testNumbersAcceptCommaAndDotAndRefuseGuesses() {
        XCTAssertEqual(JarvisNumberInput.decimal("82,5"), 82.5)
        XCTAssertEqual(JarvisNumberInput.decimal(" 82.5 "), 82.5)
        XCTAssertEqual(JarvisNumberInput.decimal("80"), 80)
        XCTAssertEqual(JarvisNumberInput.decimal(",5"), 0.5)
        XCTAssertNil(JarvisNumberInput.decimal("1,000.5"))
        XCTAssertNil(JarvisNumberInput.decimal("-5"))
        XCTAssertNil(JarvisNumberInput.decimal("8 2"))
        XCTAssertNil(JarvisNumberInput.decimal("kg"))
        XCTAssertNil(JarvisNumberInput.decimal(""))
        XCTAssertEqual(JarvisNumberInput.integer("5"), 5)
        XCTAssertNil(JarvisNumberInput.integer("5.5"))
        XCTAssertNil(JarvisNumberInput.integer("-1"))
    }

    func testExercisesListMostRecentFirstOnceEachAndPrefill() {
        func item(_ name: String, _ stamp: String, kg: Double = 50) -> JarvisExerciseSuggestion {
            JarvisExerciseSuggestion(exerciseName: name, exerciseKey: name.lowercased(), weightKg: kg, reps: 5, sets: 3, performedAt: stamp)
        }
        let list = JarvisExerciseList.ordered([
            item("Squat", "2026-03-01T10:00:00.000Z", kg: 100),
            item("Row", "2026-03-05T10:00:00.000Z"),
            item("squat ", "2026-02-01T10:00:00.000Z", kg: 60),
            item("Bench press", "2026-03-03T10:00:00Z"),
        ])
        XCTAssertEqual(list.map(\.exerciseName), ["Row", "Bench press", "Squat"])
        XCTAssertEqual(JarvisExerciseList.prefill(for: "SQUAT", in: list)?.weightKg, 100)
        XCTAssertNil(JarvisExerciseList.prefill(for: "Squa", in: list))
        XCTAssertEqual(JarvisExerciseList.matching("sq", in: list).map(\.exerciseName), ["Squat"])
        XCTAssertEqual(JarvisExerciseList.matching("s", in: list).map(\.exerciseName), ["Squat", "Bench press"])
        XCTAssertEqual(JarvisExerciseList.matching("", in: list).map(\.exerciseName), ["Row", "Bench press", "Squat"])
    }

    func testWorkoutDecodesLegacyRowWithoutMuscleGroups() throws {
        let json = #"{"id":"6f4a1c64-1111-4222-8333-444455556666","sessionType":"legs_core","muscleGroups":[],"title":null,"startedAt":"2026-03-01T10:00:00.000Z","durationMinutes":45,"note":null,"vault":"synced"}"#
        let legacy = try JSONDecoder().decode(JarvisWorkoutEntry.self, from: Data(json.utf8))
        XCTAssertEqual(legacy.muscleGroups, [])
        XCTAssertEqual(legacy.sessionType, .legsCore)
        let current = try JSONDecoder().decode(
            JarvisWorkoutEntry.self,
            from: Data(json.replacingOccurrences(of: "[]", with: #"["Quads","Chest","Unknown"]"#).data(using: .utf8)!)
        )
        XCTAssertEqual(current.muscleGroups, [.chest, .quads])
    }

    func testWorkoutDraftNeedsAGroupAndSendsTheFixedNames() throws {
        let empty = JarvisWorkoutDraft(idempotencyKey: UUID(), muscleGroups: [], startedAt: Date())
        XCTAssertFalse(empty.isValid)
        XCTAssertFalse(JarvisWorkoutDraft(idempotencyKey: UUID(), muscleGroups: [.core, .core], startedAt: Date()).isValid)
        let draft = JarvisWorkoutDraft(idempotencyKey: UUID(), muscleGroups: [.chest, .cardio], startedAt: Date(), durationMinutes: 40)
        XCTAssertTrue(draft.isValid)
        let object = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(draft)) as? [String: Any])
        XCTAssertEqual(object["muscleGroups"] as? [String], ["Chest", "Cardio"])
    }

    // MARK: Not-sent retry

    private actor FakeSender: JarvisTrainingSending {
        enum Behavior { case fail(JarvisClientError), succeed, loseAnswer }
        var behaviors: [Behavior]
        private(set) var attempts: [UUID] = []
        private(set) var stored: Set<UUID> = []

        init(_ behaviors: [Behavior]) { self.behaviors = behaviors }

        func deliver(_ entry: JarvisPendingTraining) async throws {
            attempts.append(entry.id)
            let next: Behavior = behaviors.isEmpty ? Behavior.succeed : behaviors.removeFirst()
            switch next {
            case .fail(let error): throw error
            case .succeed: stored.insert(entry.id)
            case .loseAnswer:
                stored.insert(entry.id)
                throw JarvisClientError.timedOut
            }
        }
    }

    private let lift = JarvisPendingTraining.Payload.lift(
        exerciseName: "Squat", weightKg: 100, reps: 5, sets: 3, performedAt: Date(timeIntervalSince1970: 1_800_000_000)
    )

    func testOfflineEntryIsKeptThenSentOnceWithTheSameKey() async {
        let sender = FakeSender([.fail(.networkFailure)])
        let storage = JarvisMemoryTrainingStorage()
        let outbox = JarvisTrainingOutbox(sender: sender, storage: storage)

        let first = await outbox.submit(lift)
        XCTAssertEqual(first, .notSent(rejected: false))
        XCTAssertEqual(storage.load().count, 1)

        let saved = await outbox.flush()
        XCTAssertEqual(saved, 1)
        let attempts = await sender.attempts
        XCTAssertEqual(attempts.count, 2)
        XCTAssertEqual(Set(attempts).count, 1)
        let stored = await sender.stored
        XCTAssertEqual(stored.count, 1)
        XCTAssertTrue(storage.load().isEmpty)
        let second = await outbox.flush()
        XCTAssertEqual(second, 0)
    }

    func testLostAnswerRetryReusesTheKeySoTheServerCannotDuplicate() async {
        let sender = FakeSender([.loseAnswer])
        let storage = JarvisMemoryTrainingStorage()
        let outbox = JarvisTrainingOutbox(sender: sender, storage: storage)
        let first = await outbox.submit(lift)
        XCTAssertEqual(first, .notSent(rejected: false))
        await outbox.flush()
        let attempts = await sender.attempts
        XCTAssertEqual(Set(attempts).count, 1)
        let stored = await sender.stored
        XCTAssertEqual(stored.count, 1)
    }

    func testEntryServerRefusesIsKeptButNotRetriedByItself() async {
        let sender = FakeSender([.fail(.httpStatus(422))])
        let outbox = JarvisTrainingOutbox(sender: sender, storage: JarvisMemoryTrainingStorage())
        let result = await outbox.submit(lift)
        XCTAssertEqual(result, .notSent(rejected: true))
        await outbox.flush()
        let attempts = await sender.attempts
        XCTAssertEqual(attempts.count, 1)
        let entries = await outbox.entries
        XCTAssertEqual(entries.map(\.isRejected), [true])
        let id = entries[0].id
        await outbox.discard(id)
        let after = await outbox.entries
        XCTAssertTrue(after.isEmpty)
    }

    func testSavedEntriesSurviveANewOutbox() async {
        let storage = JarvisMemoryTrainingStorage()
        let outbox = JarvisTrainingOutbox(sender: FakeSender([.fail(.serviceUnavailable)]), storage: storage)
        await outbox.submit(.workout(muscleGroups: [.back], durationMinutes: nil, startedAt: Date()))
        let reopened = JarvisTrainingOutbox(sender: FakeSender([]), storage: storage)
        let count = await reopened.flush()
        XCTAssertEqual(count, 1)
    }
}

import Foundation
import XCTest
@testable import JarvisCore

@MainActor
final class WatchSessionLogDraftTests: XCTestCase {
    private let firstSave = Date(timeIntervalSince1970: 1_800_000_000)

    private func temporaryFile() -> URL {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        addTeardownBlock { try? FileManager.default.removeItem(at: directory) }
        return directory.appendingPathComponent("session-log.json")
    }

    func testUnconfirmedSaveStaysLockedAndRetriesTheSameSessionAfterRestart() async throws {
        let file = temporaryFile()
        let store = try WatchSessionLogStore(fileURL: file)
        try store.update { $0.toggle(.triceps); $0.toggle(.chest); $0.stepMinutes(up: true) }
        let first = try XCTUnwrap(store.update { $0.beginSubmission(now: self.firstSave, reachable: true) })
        XCTAssertEqual(first.muscleGroups, [.chest, .triceps])
        XCTAssertEqual(first.durationMinutes, 45)
        XCTAssertNil(try store.update { $0.beginSubmission(now: self.firstSave, reachable: true) })

        // The app is closed before the reply arrives.
        let restored = try WatchSessionLogStore(fileURL: file)
        XCTAssertEqual(restored.draft.phase, .uncertain)
        XCTAssertTrue(restored.draft.holdsWork)
        try restored.update { $0.toggle(.back); $0.stepMinutes(up: true) }
        let retry = try restored.update {
            $0.beginSubmission(now: self.firstSave.addingTimeInterval(3_600), reachable: true)
        }
        XCTAssertEqual(retry, first)

        try restored.update { $0.failSubmission(.failed) }
        XCTAssertEqual(restored.draft.phase, .uncertain)
        _ = try restored.update { $0.beginSubmission(now: self.firstSave, reachable: true) }
        try restored.update { $0.receiveSaved() }
        XCTAssertEqual(restored.draft.phase, .saved)
        XCTAssertNil(try restored.update { $0.beginSubmission(now: self.firstSave, reachable: true) })
        try restored.update { $0.startAnother() }
        XCTAssertNotEqual(restored.draft.idempotencyKey, first.submissionID)
    }

    func testOnlyACompleteReachableSessionIsSentAndARefusedOneCanBeEdited() async {
        var draft = WatchSessionLogDraft()
        draft.stepMinutes(up: true)
        XCTAssertFalse(draft.canSubmit)
        XCTAssertNil(draft.beginSubmission(now: firstSave, reachable: true))
        draft.toggle(.quads)
        XCTAssertNil(draft.beginSubmission(now: firstSave, reachable: false))
        XCTAssertNotNil(draft.beginSubmission(now: firstSave, reachable: true))
        draft.discard()
        XCTAssertEqual(draft.phase, .submitting)

        draft.failSubmission(.invalidRequest)
        XCTAssertTrue(draft.canEdit)
        draft.discard()
        XCTAssertFalse(draft.holdsWork)
        XCTAssertTrue(draft.muscleGroups.isEmpty)
    }

    func testMinutesAreOptionalAndStayInsideTheServerLimits() async {
        var draft = WatchSessionLogDraft()
        draft.stepMinutes(up: false)
        XCTAssertNil(draft.durationMinutes)
        draft.stepMinutes(up: true)
        for _ in 0..<8 { draft.stepMinutes(up: false) }
        XCTAssertEqual(draft.durationMinutes, 5)
        draft.stepMinutes(up: false)
        XCTAssertNil(draft.durationMinutes)
        for _ in 0..<300 { draft.stepMinutes(up: true) }
        XCTAssertEqual(draft.durationMinutes, 1440)
    }

    func testOnlyAValidSessionCrossesToTheIPhone() async throws {
        let input = WatchSessionInput(submissionID: UUID(), muscleGroups: [.back], startedAt: firstSave,
                                      durationMinutes: nil)
        let request = WatchRequest(action: .logWorkout, data: try WatchCodec.encode(input))
        XCTAssertTrue(request.isValid)
        XCTAssertEqual(request.sessionInput, input)
        XCTAssertEqual(request.sessionInput?.workout.idempotencyKey, input.submissionID)

        let empty = WatchSessionInput(submissionID: UUID(), muscleGroups: [], startedAt: firstSave,
                                      durationMinutes: 30)
        XCTAssertFalse(WatchRequest(action: .logWorkout, data: try WatchCodec.encode(empty)).isValid)
        XCTAssertFalse(WatchRequest(action: .logWorkout).isValid)
    }
}

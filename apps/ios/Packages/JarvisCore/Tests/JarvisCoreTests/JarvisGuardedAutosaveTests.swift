import Foundation
import XCTest
@testable import JarvisCore

@MainActor
final class JarvisGuardedAutosaveTests: XCTestCase {
    typealias Field = JarvisGuardedAutosave<Int, Int>
    typealias Write = JarvisGuardedWrite<Int, Int>

    func testReadingNeverWritesAndAStagedEditWaitsForCommit() async {
        let probe = WriteProbe()
        let field = makeField(probe)
        field.adopt(.init(value: 5, revision: 1))
        await field.settle()
        XCTAssertTrue(probe.calls.isEmpty, "adopting a value is a read, never a write")

        field.edit(7, timing: .staged)
        await field.settle()
        XCTAssertTrue(probe.calls.isEmpty, "typed text is not sent until the field is left")
        XCTAssertEqual(field.displayed, 7)
        XCTAssertTrue(field.isUnsaved)

        field.commit()
        await field.settle()
        XCTAssertEqual(probe.calls, [.init(value: 7, revision: 1)])
        XCTAssertEqual(field.status, .saved)
        XCTAssertEqual(field.saved?.revision, 2)
        XCTAssertFalse(field.isUnsaved)
    }

    func testRapidChangesBecomeOneWriteWithTheLastValue() async {
        let probe = WriteProbe()
        let field = makeField(probe)
        field.adopt(.init(value: 5, revision: 1))
        for value in [6, 7, 8, 9] { field.edit(value, timing: .afterPause) }
        await field.settle()
        XCTAssertEqual(probe.calls, [.init(value: 9, revision: 1)])
    }

    func testReversingToTheSavedValueSendsNothing() async {
        let probe = WriteProbe()
        let field = makeField(probe)
        field.adopt(.init(value: 5, revision: 1))
        field.edit(7, timing: .staged)
        field.edit(5, timing: .staged)
        field.commit()
        await field.settle()
        XCTAssertTrue(probe.calls.isEmpty)
        XCTAssertNil(field.draft)
        XCTAssertEqual(field.status, .idle)
    }

    func testReversalWhileASaveIsInFlightIsSentAfterIt() async {
        let probe = WriteProbe()
        let gate = Gate()
        probe.responses = [{ value, revision in
            await gate.wait()
            return .saved(.init(value: value, revision: revision + 1))
        }]
        let field = makeField(probe)
        field.adopt(.init(value: 5, revision: 1))
        field.edit(7, timing: .now)
        await until { gate.isWaiting }
        field.edit(5, timing: .now)
        XCTAssertTrue(field.isSaving)
        gate.open()
        await field.settle()
        XCTAssertEqual(probe.calls, [.init(value: 7, revision: 1), .init(value: 5, revision: 2)])
        XCTAssertEqual(field.saved?.value, 5, "the last choice wins")
        XCTAssertEqual(field.saved?.revision, 3)
    }

    func testAReversalWhileSavingKeepsOnlyMyChangeOnTopOfWhatTheServerReturned() async {
        let probe = WriteProbe()
        let gate = Gate()
        // The server normalised my 7 to 8 when it saved.
        probe.responses = [{ _, revision in
            await gate.wait()
            return .saved(.init(value: 8, revision: revision + 1))
        }]
        let field = Field(sleeper: { _ in }, merge: { draft, from, to in draft == from ? to : draft })
        field.bind { try await probe.write($0, $1) }
        field.adopt(.init(value: 5, revision: 1))
        field.edit(7, timing: .now)
        await until { gate.isWaiting }
        field.edit(5, timing: .now)
        gate.open()
        await field.settle()
        XCTAssertEqual(probe.calls, [.init(value: 7, revision: 1), .init(value: 5, revision: 2)], "the reversal is sent on the returned revision")
        XCTAssertEqual(field.saved?.value, 5)
        XCTAssertNil(field.draft)
    }

    func testAReadFinishingWhileSavingIsDropped() async {
        let probe = WriteProbe()
        let gate = Gate()
        probe.responses = [{ value, revision in
            await gate.wait()
            return .saved(.init(value: value, revision: revision + 1))
        }]
        let field = makeField(probe)
        field.adopt(.init(value: 5, revision: 1))
        field.edit(7, timing: .now)
        await until { gate.isWaiting }
        field.adopt(.init(value: 5, revision: 1))
        gate.open()
        await field.settle()
        XCTAssertEqual(field.saved?.value, 7, "an older read never replaces the save")
        XCTAssertEqual(probe.calls.count, 1)
    }

    func testConflictKeepsMyDraftAndNothingIsWrittenUntilKeepMine() async {
        let probe = WriteProbe()
        probe.responses = [{ _, _ in .conflict(.init(value: 9, revision: 2)) }]
        let field = makeField(probe)
        field.adopt(.init(value: 5, revision: 1))
        field.edit(7, timing: .now)
        await field.settle()
        XCTAssertEqual(field.status, .conflict)
        XCTAssertEqual(field.draft, 7, "my edit is kept")
        XCTAssertEqual(field.saved?.value, 9, "the newer value is known")

        field.edit(8, timing: .now)
        field.commit()
        await field.settle()
        XCTAssertEqual(probe.calls.count, 1, "no automatic overwrite")
        XCTAssertEqual(field.status, .conflict)
        XCTAssertEqual(field.draft, 8)

        field.keepMine()
        await field.settle()
        XCTAssertEqual(probe.calls, [.init(value: 7, revision: 1), .init(value: 8, revision: 2)])
        XCTAssertEqual(field.status, .saved)
    }

    func testUseLatestDropsMyDraft() async {
        let probe = WriteProbe()
        probe.responses = [{ _, _ in .conflict(.init(value: 9, revision: 2)) }]
        let field = makeField(probe)
        field.adopt(.init(value: 5, revision: 1))
        field.edit(7, timing: .now)
        await field.settle()
        field.discard()
        XCTAssertEqual(field.displayed, 9)
        XCTAssertEqual(field.status, .idle)
        XCTAssertFalse(field.isUnsaved)
        XCTAssertEqual(probe.calls.count, 1)
    }

    func testAConflictWhereTheServerAlreadyHoldsMyValueIsNotAConflict() async {
        let probe = WriteProbe()
        probe.responses = [{ _, _ in .conflict(.init(value: 7, revision: 2)) }]
        let field = makeField(probe)
        field.adopt(.init(value: 5, revision: 1))
        field.edit(7, timing: .now)
        await field.settle()
        XCTAssertEqual(field.status, .idle)
        XCTAssertNil(field.draft)
        XCTAssertEqual(field.saved?.value, 7)
    }

    func testAReadWithANewerRevisionTurnsMyDraftIntoAConflictWithoutWriting() async {
        let probe = WriteProbe()
        let field = makeField(probe)
        field.adopt(.init(value: 5, revision: 1))
        field.edit(7, timing: .staged)
        field.adopt(.init(value: 5, revision: 1))
        XCTAssertEqual(field.status, .idle, "the same revision is not a conflict")
        field.adopt(.init(value: 9, revision: 2))
        XCTAssertEqual(field.status, .conflict)
        XCTAssertEqual(field.draft, 7)
        field.commit()
        await field.settle()
        XCTAssertTrue(probe.calls.isEmpty)
    }

    func testAFailureKeepsMyDraftDoesNotRetryOnItsOwnAndRetryWorks() async {
        let probe = WriteProbe()
        probe.responses = [{ _, _ in throw URLError(.timedOut) }]
        let field = makeField(probe)
        field.adopt(.init(value: 5, revision: 1))
        field.edit(7, timing: .now)
        await field.settle()
        guard case .notSaved = field.status else { return XCTFail("expected a failure, got \(field.status)") }
        XCTAssertEqual(field.draft, 7)
        XCTAssertEqual(field.saved?.value, 5)
        XCTAssertEqual(probe.calls.count, 1, "a failed save is not retried by itself")

        field.retry()
        await field.settle()
        XCTAssertEqual(probe.calls.count, 2)
        XCTAssertEqual(field.status, .saved)
        XCTAssertEqual(field.saved?.value, 7)
    }

    func testResetDropsEverythingAndALateResultFromTheOldSession() async {
        let probe = WriteProbe()
        let gate = Gate()
        probe.responses = [{ value, revision in
            await gate.wait()
            return .saved(.init(value: value, revision: revision + 1))
        }]
        let field = makeField(probe)
        field.adopt(.init(value: 5, revision: 1))
        field.edit(7, timing: .now)
        await until { gate.isWaiting }
        field.reset()
        gate.open()
        await field.settle()
        XCTAssertNil(field.saved)
        XCTAssertNil(field.draft)
        XCTAssertEqual(field.status, .idle)
    }

    // MARK: Helpers

    private func makeField(_ probe: WriteProbe) -> Field {
        let field = Field(sleeper: { _ in })
        field.bind { try await probe.write($0, $1) }
        return field
    }

    private func until(_ condition: @MainActor () -> Bool) async {
        for _ in 0..<2_000 {
            if condition() { return }
            await Task.yield()
        }
        XCTFail("the condition never became true")
    }
}

@MainActor
private final class WriteProbe {
    struct Call: Equatable { let value: Int; let revision: Int }
    var calls: [Call] = []
    /// The answer for each call in order; a call without one saves and moves the revision on.
    var responses: [@MainActor (Int, Int) async throws -> JarvisGuardedWrite<Int, Int>] = []

    func write(_ value: Int, _ revision: Int) async throws -> JarvisGuardedWrite<Int, Int> {
        calls.append(Call(value: value, revision: revision))
        let index = calls.count - 1
        guard index < responses.count else { return .saved(.init(value: value, revision: revision + 1)) }
        return try await responses[index](value, revision)
    }
}

@MainActor
private final class Gate {
    private var continuation: CheckedContinuation<Void, Never>?
    private(set) var isWaiting = false

    func wait() async {
        await withCheckedContinuation { continuation in
            self.continuation = continuation
            isWaiting = true
        }
    }

    func open() {
        isWaiting = false
        continuation?.resume()
        continuation = nil
    }
}

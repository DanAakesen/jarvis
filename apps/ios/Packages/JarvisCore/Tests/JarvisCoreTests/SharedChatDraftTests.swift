import XCTest
@testable import JarvisCore

final class SharedChatDraftTests: XCTestCase {
    func testOfflineTypingAndConcurrentWindowsEditRequireAChoice() throws {
        var state = SharedChatDraftState()
        state.observe(.init(text: "first", revision: 1))
        state.edit("on phone")
        var restored = try JSONDecoder().decode(SharedChatDraftState.self, from: JSONEncoder().encode(state))
        restored.observe(.init(text: "on Windows", revision: 2))
        XCTAssertEqual(restored.text, "on phone")
        XCTAssertEqual(restored.conflict?.text, "on Windows")
        restored.resolveConflict(useLocal: false)
        XCTAssertEqual(restored.text, "on Windows")
        XCTAssertNil(restored.pending)
    }

    func testRelaunchAfterAcceptedSendKeepsComposerEmptyWhileOffline() throws {
        var state = SharedChatDraftState()
        state.observe(.init(text: "ready", revision: 3))
        state.beginSubmission()
        state.acceptedSubmission(revision: 3)
        var restored = try JSONDecoder().decode(SharedChatDraftState.self, from: JSONEncoder().encode(state))
        XCTAssertEqual(restored.text, "")
        restored.edit("ready")
        restored.observe(.init(text: "", revision: 4))
        XCTAssertEqual(restored.pending, "ready")
    }

    func testSavingAnOlderKeystrokeKeepsTheNextOne() {
        var state = SharedChatDraftState()
        state.edit("a")
        state.edit("ab")
        state.acknowledgeWrite(.init(text: "a", revision: 1), submitted: "a")
        XCTAssertEqual(state.pending, "ab")
        XCTAssertEqual(state.base.revision, 1)
    }

    func testAcceptedMessagePreservesTheNewDraftAndDetectsARacedDesktopEdit() {
        for other in ["", "from desktop"] {
            var state = SharedChatDraftState()
            state.observe(.init(text: "ready", revision: 3))
            state.beginSubmission()
            state.edit("follow-up")
            state.acceptedSubmission(revision: 3)
            XCTAssertTrue(state.awaitingClear)
            state.observe(.init(text: other, revision: 4))
            XCTAssertEqual(state.text, "follow-up")
            XCTAssertEqual(state.conflict?.text, other.isEmpty ? nil : other)
            if !other.isEmpty {
                state.resolveConflict(useLocal: true)
            }
            XCTAssertEqual(state.base.revision, 4)
        }
    }

    // MARK: Words handed over from a Voice call

    private func storedDraft(_ text: String, revision: Int) throws -> SharedChatDraftState {
        var state = SharedChatDraftState()
        state.observe(.init(text: text, revision: revision))
        return try JSONDecoder().decode(SharedChatDraftState.self, from: JSONEncoder().encode(state))
    }

    func testAFirstChatVisitAddsTheVoiceWordsAfterTheSavedDraftAndSyncUploadsBoth() throws {
        var state = try storedDraft("saved draft", revision: 3)
        var adoption = SharedChatDraftAdoption()
        // Chat appears and adopts before the first sync has restored anything.
        adoption.enqueue("From voice")
        XCTAssertFalse(adoption.drain(into: &state, isSubmitting: false), "Nothing is added before the restore settles")
        XCTAssertEqual(state.text, "saved draft")
        XCTAssertNil(state.pending, "The saved draft is not replaced by the words alone")

        state.observe(.init(text: "saved draft", revision: 3))
        adoption.restoreSettled()
        XCTAssertTrue(adoption.drain(into: &state, isSubmitting: false))
        XCTAssertEqual(state.text, "saved draft\nFrom voice")
        XCTAssertEqual(state.pending, "saved draft\nFrom voice", "Sync uploads the whole draft")
        XCTAssertEqual(state.base.revision, 3)

        state.acknowledgeWrite(.init(text: "saved draft\nFrom voice", revision: 4), submitted: "saved draft\nFrom voice")
        XCTAssertNil(state.pending)
        XCTAssertEqual(state.base.text, "saved draft\nFrom voice")
    }

    func testAFirstVisitJoinsTheNewerRemoteDraftInsteadOfRaisingAConflict() throws {
        var state = try storedDraft("old", revision: 3)
        var adoption = SharedChatDraftAdoption()
        adoption.enqueue("From voice")
        state.observe(.init(text: "typed on Windows", revision: 4))
        adoption.restoreSettled()
        adoption.drain(into: &state, isSubmitting: false)
        XCTAssertEqual(state.text, "typed on Windows\nFrom voice")
        XCTAssertEqual(state.base.revision, 4, "The upload is against the remote revision the owner now sees")
        XCTAssertNil(state.conflict)
    }

    func testAFailedRestoreStillKeepsTheSavedDraftAndTheVoiceWordsAndNeverDropsEither() throws {
        var state = try storedDraft("saved draft", revision: 3)
        var adoption = SharedChatDraftAdoption()
        adoption.enqueue("From voice")
        adoption.restoreSettled()
        adoption.drain(into: &state, isSubmitting: false)
        XCTAssertEqual(state.text, "saved draft\nFrom voice")

        // Relaunch while still offline, then a newer remote draft arrives: both versions stay for an explicit choice.
        var relaunched = try JSONDecoder().decode(SharedChatDraftState.self, from: JSONEncoder().encode(state))
        relaunched.observe(.init(text: "typed on Windows", revision: 4))
        XCTAssertEqual(relaunched.text, "saved draft\nFrom voice")
        XCTAssertEqual(relaunched.conflict?.text, "typed on Windows")
    }

    func testWordsWaitWhileASendIsInFlightAndSuccessiveHandoffsAreAddedOnceInOrder() throws {
        var state = try storedDraft("", revision: 1)
        var adoption = SharedChatDraftAdoption()
        adoption.restoreSettled()
        adoption.enqueue("First")
        adoption.enqueue("Second")
        adoption.enqueue("Second")
        XCTAssertFalse(adoption.drain(into: &state, isSubmitting: true))
        XCTAssertTrue(adoption.hasWaiting)
        XCTAssertTrue(adoption.drain(into: &state, isSubmitting: false))
        XCTAssertEqual(state.text, "First\nSecond")
        XCTAssertFalse(adoption.hasWaiting)
        XCTAssertFalse(adoption.drain(into: &state, isSubmitting: false), "Each handoff is added exactly once")
    }}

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

    func testARefusedRevisionIsAcceptedOnceAndTheRestoredTextStaysTheOwnersNextEdit() {
        var state = SharedChatDraftState()
        state.observe(.init(text: "ready", revision: 3))
        state.beginSubmission()
        // The server answered "already sent" for revision 3: the app settles the ticket as accepted, then hands the text back.
        state.acceptedSubmission(revision: 3)
        state.edit("ready, and call Anna")
        state.observe(.init(text: "", revision: 4))
        XCTAssertEqual(state.base.revision, 4, "The next send carries revision 4, never the refused 3 again")
        XCTAssertEqual(state.pending, "ready, and call Anna")
        XCTAssertNil(state.conflict)
        XCTAssertFalse(state.awaitingClear)
    }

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
    }

    // MARK: A passage Windows carries into the shared draft (backend `appendToChatDraft`: blank line, revision-checked, never sent)

    private let draftBefore = "To: Bo Bruun\n\nCould you confirm the agenda before Friday?"
    private let passage = "Section 4.2: the budget is approved only after the board has read the revised plan."
    private var draftAfter: String { draftBefore + "\n\n" + passage }

    func testAPassageAppendedOnWindowsShowsInAnUneditedPhoneDraftAndIsNeverUploadedOrSent() throws {
        var state = try storedDraft(draftBefore, revision: 3)
        state.observe(.init(text: draftAfter, revision: 4))
        XCTAssertEqual(state.text, draftAfter)
        XCTAssertTrue(state.text.hasPrefix("To: Bo Bruun"), "The recipient line stays first")
        XCTAssertNil(state.pending, "Nothing is uploaded: the phone only displays what Windows saved")
        XCTAssertNil(state.conflict)
        XCTAssertFalse(state.awaitingClear, "Nothing is submitted")
        XCTAssertEqual(state.base.revision, 4)

        // A relaunch keeps showing it and a repeated read of the same revision changes nothing.
        var restored = try JSONDecoder().decode(SharedChatDraftState.self, from: JSONEncoder().encode(state))
        restored.observe(.init(text: draftAfter, revision: 4))
        XCTAssertEqual(restored, state)
    }

    func testAPassageAppendedOnWindowsJoinsALocallyEditedDraftInsteadOfForcingAChoice() throws {
        var state = try storedDraft(draftBefore, revision: 3)
        let edited = draftBefore + " Thanks, Dan."
        state.edit(edited)
        // The phone was suspended with the unsaved edit, so it comes back to a newer remote draft.
        var restored = try JSONDecoder().decode(SharedChatDraftState.self, from: JSONEncoder().encode(state))
        restored.observe(.init(text: draftAfter, revision: 4))

        XCTAssertNil(restored.conflict, "Nothing is held back for a choice that would drop one side")
        XCTAssertEqual(restored.text, edited + "\n\n" + passage)
        XCTAssertTrue(restored.text.hasPrefix("To: Bo Bruun"), "The recipient stays")
        XCTAssertEqual(restored.text.components(separatedBy: passage).count - 1, 1, "The passage is in once")
        XCTAssertEqual(restored.pending, restored.text, "The next save uploads the whole draft")
        XCTAssertEqual(restored.base.revision, 4, "against the revision that holds the passage, so Windows is not overwritten")
        XCTAssertFalse(restored.awaitingClear)

        restored.acknowledgeWrite(.init(text: edited + "\n\n" + passage, revision: 5), submitted: edited + "\n\n" + passage)
        XCTAssertNil(restored.pending)
        XCTAssertEqual(restored.base.revision, 5)
    }

    func testAPassageThatTheRefusedPhoneSaveRevealsIsJoinedToo() {
        var state = SharedChatDraftState()
        state.observe(.init(text: draftBefore, revision: 3))
        state.edit(draftBefore + " Thanks.")
        // The save with expectedRevision 3 is answered 409 with the draft Windows made.
        state.observe(.init(text: draftAfter, revision: 4))
        XCTAssertNil(state.conflict)
        XCTAssertEqual(state.text, draftBefore + " Thanks.\n\n" + passage)
        XCTAssertEqual(state.base.revision, 4)
    }

    func testAPassageAlreadyInTheLocalDraftIsNotAddedTwice() {
        var state = SharedChatDraftState()
        state.observe(.init(text: draftBefore, revision: 3))
        let local = draftBefore + "\n\n" + passage + "\n\nThanks."
        state.edit(local)
        state.observe(.init(text: draftAfter, revision: 4))
        XCTAssertEqual(state.text, local)
        XCTAssertNil(state.conflict)
        XCTAssertEqual(state.base.revision, 4)
    }

    func testAnyOtherConcurrentWindowsEditStillAsksBeforeAnythingIsLost() {
        for remote in [
            "To: Bo Bruun\n\nCould you confirm the agenda by Thursday?",
            draftBefore + " Please.",
            "A different draft",
            "",
        ] {
            var state = SharedChatDraftState()
            state.observe(.init(text: draftBefore, revision: 3))
            state.edit(draftBefore + " Thanks.")
            state.observe(.init(text: remote, revision: 4))
            XCTAssertEqual(state.text, draftBefore + " Thanks.", "The local edit is never replaced silently: \(remote)")
            XCTAssertEqual(state.conflict?.text, remote, "The other draft waits for a choice: \(remote)")
            XCTAssertEqual(state.base.revision, 3)
        }
    }

    func testAPassageDoesNotMergeIntoAnEmptyBaseOrAnAlreadyOpenConflictOrASendInFlight() {
        var empty = SharedChatDraftState()
        empty.observe(.init(text: "", revision: 1))
        empty.edit("typed on phone")
        empty.observe(.init(text: passage, revision: 2))
        XCTAssertEqual(empty.conflict?.text, passage, "A keystroke stream from an empty draft is not a block to join")

        var conflicted = SharedChatDraftState()
        conflicted.observe(.init(text: draftBefore, revision: 3))
        conflicted.edit("changed")
        conflicted.observe(.init(text: "Windows rewrote it", revision: 4))
        conflicted.observe(.init(text: draftBefore + "\n\n" + passage, revision: 5))
        XCTAssertEqual(conflicted.conflict?.text, draftBefore + "\n\n" + passage)
        XCTAssertEqual(conflicted.text, "changed")

        var sending = SharedChatDraftState()
        sending.observe(.init(text: draftBefore, revision: 3))
        sending.beginSubmission()
        sending.edit("follow-up")
        sending.acceptedSubmission(revision: 3)
        sending.observe(.init(text: draftAfter, revision: 4))
        XCTAssertEqual(sending.conflict?.text, draftAfter, "A draft the send did not consume still asks")
        XCTAssertEqual(sending.text, "follow-up")
    }}

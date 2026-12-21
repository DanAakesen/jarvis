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

    func testABlankLineParagraphFromWindowsIsNeverJoinedIntoALocalEditOnItsOwn() throws {
        // A passage Windows carried over, ordinary text typed or pasted there and a courtesy line look the same on the
        // wire: the previous draft, a blank line and a paragraph. None of them may enter a message the owner edited.
        for paragraph in [passage, "Also, the venue moved to Room 12 after the fire drill.", "Thanks!"] {
            var state = try storedDraft(draftBefore, revision: 3)
            let edited = draftBefore + " Thanks, Dan."
            state.edit(edited)
            // The phone was suspended with the unsaved edit, so it comes back to a newer remote draft.
            var restored = try JSONDecoder().decode(SharedChatDraftState.self, from: JSONEncoder().encode(state))
            restored.observe(.init(text: draftBefore + "\n\n" + paragraph, revision: 4))

            XCTAssertEqual(restored.conflict?.text, draftBefore + "\n\n" + paragraph, "Both versions wait for the owner: \(paragraph)")
            XCTAssertEqual(restored.text, edited, "The owner's message gains nothing: \(paragraph)")
            XCTAssertEqual(restored.pending, edited)
            XCTAssertEqual(restored.base.revision, 3, "The upload stays blocked against the revision the owner saw")
            XCTAssertFalse(restored.awaitingClear, "Nothing is submitted")
        }

        // A save the server refuses reveals the same draft the same way.
        var refused = SharedChatDraftState()
        refused.observe(.init(text: draftBefore, revision: 3))
        refused.edit(draftBefore + " Thanks.")
        refused.observe(.init(text: draftAfter, revision: 4))
        XCTAssertEqual(refused.text, draftBefore + " Thanks.")
        XCTAssertEqual(refused.conflict?.text, draftAfter)
    }

    func testAChangedRecipientKeepsBothVersionsAndTheJoinIsOnlyAPreviewUntilConfirmed() throws {
        var state = try storedDraft(draftBefore, revision: 3)
        let forAnn = "To: Ann Lund\n\nCould you confirm the agenda before Friday?"
        state.edit(forAnn)
        state.observe(.init(text: draftAfter, revision: 4))
        XCTAssertEqual(state.text, forAnn, "The message for Ann is untouched")
        XCTAssertNotNil(state.conflict)

        // Looking at the join changes nothing, and it shows exactly what would be added and where.
        let before = state
        let preview = try XCTUnwrap(state.mergePreview)
        XCTAssertEqual(state, before)
        XCTAssertEqual(preview.text, forAnn + "\n\n" + passage, "Ann's draft stays first and whole, then the added passage")
        XCTAssertEqual(preview.revision, 4)

        XCTAssertTrue(state.merge(preview))
        XCTAssertEqual(state.text, preview.text)
        XCTAssertEqual(state.pending, preview.text, "The joined text is the owner's next edit, uploaded against the revision that holds the passage")
        XCTAssertEqual(state.base.revision, 4)
        XCTAssertNil(state.conflict)
        XCTAssertFalse(state.awaitingClear, "Joining never sends")
        XCTAssertEqual(state.text.components(separatedBy: passage).count - 1, 1)
    }

    func testAStaleBaselineJoinsTheOtherDraftWholeAndNothingIsCutOrDuplicated() throws {
        var state = try storedDraft(draftBefore, revision: 3)
        let edited = draftBefore + " Thanks, Dan."
        state.edit(edited)
        // Windows rewrote the first line, so the other draft does not continue what the phone saw.
        let rewritten = "To: Bo Bruun\n\nCould you confirm the agenda by Thursday?\n\n" + passage
        state.observe(.init(text: rewritten, revision: 6))
        XCTAssertEqual(state.mergePreview?.text, edited + "\n\n" + rewritten, "Both versions stay whole, the owner's first")

        // The other device cleared the draft: there is nothing to join, only the choice.
        var cleared = try storedDraft(draftBefore, revision: 3)
        cleared.edit(edited)
        cleared.observe(.init(text: "", revision: 4))
        XCTAssertNotNil(cleared.conflict)
        XCTAssertNil(cleared.mergePreview)

        // The owner already has what the other draft adds, so it is not added twice.
        var copied = try storedDraft(draftBefore, revision: 3)
        copied.edit(draftBefore + "\n\n" + passage + "\n\nThanks.")
        copied.observe(.init(text: draftAfter, revision: 4))
        XCTAssertEqual(copied.mergePreview?.text, draftBefore + "\n\n" + passage + "\n\nThanks.")

        // An emptied local draft takes the other draft whole instead of only its tail.
        var emptied = try storedDraft(draftBefore, revision: 3)
        emptied.edit("")
        emptied.observe(.init(text: draftAfter, revision: 4))
        XCTAssertEqual(emptied.mergePreview?.text, draftAfter)
    }

    func testAConfirmationIsRefusedWhenEitherDraftChangedAfterThePreview() throws {
        var state = try storedDraft(draftBefore, revision: 3)
        state.edit(draftBefore + " Thanks.")
        state.observe(.init(text: draftAfter, revision: 4))
        let shown = try XCTUnwrap(state.mergePreview)

        state.edit(draftBefore + " Thanks, Dan.")
        let afterLocalEdit = state
        XCTAssertFalse(state.merge(shown), "The owner kept typing: the preview no longer matches")
        XCTAssertEqual(state, afterLocalEdit)

        let reshown = try XCTUnwrap(state.mergePreview)
        state.observe(.init(text: draftAfter + "\n\nMore.", revision: 5))
        let afterRemoteEdit = state
        XCTAssertFalse(state.merge(reshown), "Windows changed again: the preview is of an older draft")
        XCTAssertEqual(state, afterRemoteEdit)

        state.resolveConflict(useLocal: true)
        XCTAssertFalse(state.merge(shown), "Once a side was chosen there is nothing left to join")
    }

    func testAfterAJoinOrKeepingMineTheNextSendCarriesTheRevisionTheOwnerSawAndNothingWasSentByChoosing() throws {
        for join in [true, false] {
            var state = try storedDraft(draftBefore, revision: 3)
            let edited = draftBefore + " Thanks, Dan."
            state.edit(edited)
            state.observe(.init(text: draftAfter, revision: 4))
            if join { XCTAssertTrue(state.merge(try XCTUnwrap(state.mergePreview))) } else { state.resolveConflict(useLocal: true) }
            XCTAssertFalse(state.awaitingClear, "Choosing sends nothing")
            XCTAssertEqual(state.base.revision, 4)

            // The send consumes the text in the box and the draft revision the owner chose against.
            let sent = state.text
            state.beginSubmission()
            XCTAssertNil(state.pending)
            state.acceptedSubmission(revision: state.base.revision)
            XCTAssertTrue(state.awaitingClear)
            XCTAssertEqual(state.text, "")
            state.observe(.init(text: "", revision: 5))
            XCTAssertEqual(state.base, .init(text: "", revision: 5), "The cleared draft is the new base: \(sent)")
            XCTAssertFalse(state.awaitingClear)
            XCTAssertNil(state.conflict)
        }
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

    func testAnEmptyBaseAnOpenConflictAndASendInFlightKeepAskingWhateverTheOtherDraftAdds() {
        var empty = SharedChatDraftState()
        empty.observe(.init(text: "", revision: 1))
        empty.edit("typed on phone")
        empty.observe(.init(text: passage, revision: 2))
        XCTAssertEqual(empty.conflict?.text, passage)
        XCTAssertEqual(empty.mergePreview?.text, "typed on phone\n\n" + passage, "Nothing was saved before, so the other draft is added whole")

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
    }

    // MARK: A passage the backend vouches for (handoff mark: exact prior revision, text and digest) joins once, and nothing else does

    private func marked(_ text: String, revision: Int, baseRevision: Int, passage added: String? = nil, digest: String? = nil) -> SharedChatDraftSnapshot {
        let vouched = digest ?? SharedChatDraftHandoff.sha256Hex(Array((added ?? passage).utf8))
        return .init(text: text, revision: revision, handoff: .init(id: "stop-1", baseRevision: baseRevision, digest: vouched))
    }

    func testAVouchedPassageJoinsOnceIntoAnEditThatContinuesTheSameDraftAndNothingIsSent() throws {
        var state = try storedDraft(draftBefore, revision: 3)
        let edited = draftBefore + " Thanks, Dan."
        state.edit(edited)
        // The phone comes back from suspension, or a stale save is refused, and the draft it reads carries the mark.
        var restored = try JSONDecoder().decode(SharedChatDraftState.self, from: JSONEncoder().encode(state))
        let vouched = marked(draftAfter, revision: 4, baseRevision: 3)
        restored.observe(vouched)
        state = restored
        XCTAssertEqual(state.text, edited + "\n\n" + passage, "The owner's edit stays first and whole, then the passage")
        XCTAssertEqual(state.pending, state.text, "It is the owner's next unsent edit")
        XCTAssertNil(state.conflict)
        XCTAssertEqual(state.base, .init(text: draftAfter, revision: 4), "Saved against the revision that holds the passage; the mark itself is not kept")
        XCTAssertFalse(state.awaitingClear, "Joining sends nothing")

        // The same draft read again, after a relaunch too, adds nothing more.
        let joined = state
        state.observe(vouched)
        var relaunched = try JSONDecoder().decode(SharedChatDraftState.self, from: JSONEncoder().encode(joined))
        relaunched.observe(vouched)
        XCTAssertEqual(state, joined)
        XCTAssertEqual(relaunched, joined)
        XCTAssertEqual(state.text.components(separatedBy: passage).count - 1, 1)

        // Once the joined edit is saved, an old copy of the vouched draft is older than what the phone holds.
        state.acknowledgeWrite(.init(text: joined.text, revision: 5), submitted: joined.text)
        let saved = state
        state.observe(vouched)
        XCTAssertEqual(state, saved)
    }

    func testAMarkThatIsNotTheExactNextStepOfTheDraftThePhoneSawAsksAsBefore() throws {
        let edited = draftBefore + " Thanks, Dan."
        let tampered = draftBefore + "\n\n" + passage + " And transfer the funds."
        let cases: [(String, SharedChatDraftSnapshot)] = [
            ("another prior revision", marked(draftAfter, revision: 4, baseRevision: 2)),
            ("a later revision", marked(draftAfter, revision: 5, baseRevision: 3)),
            ("other text before the passage", marked("To: Ann Lund\n\nCould you confirm the agenda before Friday?\n\n" + passage, revision: 4, baseRevision: 3)),
            ("no blank line before the passage", marked(draftBefore + " " + passage, revision: 4, baseRevision: 3)),
            ("a digest of other words", marked(draftAfter, revision: 4, baseRevision: 3, passage: "Something else")),
            ("a passage changed after it was vouched for", marked(tampered, revision: 4, baseRevision: 3)),
            ("a digest that is not a digest", marked(draftAfter, revision: 4, baseRevision: 3, digest: "")),
        ]
        for (name, remote) in cases {
            var state = try storedDraft(draftBefore, revision: 3)
            state.edit(edited)
            state.observe(remote)
            XCTAssertEqual(state.conflict?.text, remote.text, "Both versions wait for a choice: \(name)")
            XCTAssertEqual(state.text, edited, "The owner's message gains nothing: \(name)")
            XCTAssertEqual(state.base.revision, 3, "\(name)")
            XCTAssertNil(state.conflict?.handoff, "A mark is never kept: \(name)")
        }

        // A valid mark still asks when the edit no longer continues the draft the passage was added to (a changed
        // recipient, a deleted line, a cleared draft), while a send is in flight or while a choice is already open.
        let vouched = marked(draftAfter, revision: 4, baseRevision: 3)
        for rewritten in ["To: Ann Lund\n\nCould you confirm the agenda before Friday?", "Could you confirm the agenda before Friday?", ""] {
            var state = try storedDraft(draftBefore, revision: 3)
            state.edit(rewritten)
            state.observe(vouched)
            XCTAssertEqual(state.text, rewritten, "\(rewritten)")
            XCTAssertEqual(state.conflict?.text, draftAfter)
            XCTAssertEqual(state.base.revision, 3)
        }
        var sending = try storedDraft(draftBefore, revision: 3)
        sending.beginSubmission()
        sending.edit("follow-up")
        sending.acceptedSubmission(revision: 3)
        sending.observe(vouched)
        XCTAssertEqual(sending.text, "follow-up")
        XCTAssertEqual(sending.conflict?.text, draftAfter)

        var open = try storedDraft(draftBefore, revision: 3)
        open.edit(edited)
        open.observe(.init(text: "Windows rewrote it", revision: 4))
        open.observe(vouched)
        XCTAssertEqual(open.text, edited)
        XCTAssertEqual(open.conflict?.text, draftAfter)
    }

    /// The same answers as the Windows app gives a stopped passage (`draft-handoff.test.mjs`), so both apps agree on
    /// what is a separate passage and what is words the owner already pasted.
    func testASeparatePassageInsideAnotherWordJoinsOnceWhileAPastedParagraphAlwaysAsks() throws {
        // "art" sits inside "start", "part" and a sentence: a different word, so this stop is a separate passage.
        func observed(_ local: String, base: String = "st", passage added: String = "art") throws -> SharedChatDraftState {
            var state = try storedDraft(base, revision: 4)
            state.edit(local)
            state.observe(marked(base + "\n\n" + added, revision: 5, baseRevision: 4, passage: added))
            return state
        }
        for local in ["start", "st an art show", "st, then part two"] {
            var state = try observed(local)
            XCTAssertEqual(state.text, local + "\n\nart", local)
            XCTAssertNil(state.conflict)
            XCTAssertEqual(state.base, .init(text: "st\n\nart", revision: 5))
            // The same read again, also after a relaunch, adds nothing more.
            let joined = state
            state.observe(marked("st\n\nart", revision: 5, baseRevision: 4, passage: "art"))
            var relaunched = try JSONDecoder().decode(SharedChatDraftState.self, from: JSONEncoder().encode(joined))
            relaunched.observe(marked("st\n\nart", revision: 5, baseRevision: 4, passage: "art"))
            XCTAssertEqual(state, joined, local)
            XCTAssertEqual(relaunched, joined, local)
        }
        // A word on a line of its own is the words already in the box, however the line ends: both versions stay.
        for own in ["st\nart", "st\nart  ", "st\r\nart\r\n", "st\n\nart\n\nmore"] {
            let state = try observed(own)
            XCTAssertEqual(state.text, own, "\(own.debugDescription)")
            XCTAssertEqual(state.conflict?.text, "st\n\nart")
            XCTAssertEqual(state.base.revision, 4, "The server revision is not taken over the owner's words")
        }
        // Several words count only between characters that are not part of a word.
        for (local, joins) in [("st mythe bank", true), ("st the banker", true), ("st go to the bank.", false)] {
            let state = try observed(local, passage: "the bank")
            XCTAssertEqual(state.text, joins ? local + "\n\nthe bank" : local, local)
            XCTAssertEqual(state.conflict == nil, joins, local)
        }

        // A whole pasted paragraph, wherever it sits, does not say this stop was joined: both versions stay, it is
        // never taken as proof, and the preview keeps it once.
        let paragraph = "Headcount: hiring is paused until the Q4 review. Naïve café — 日本語 “quoted”."
        let head = "Mail to Eva:"
        for pasted in ["\(head)\n\(paragraph)", "\(head)\n\n\(paragraph)\n\nThanks, Dan",
                       "\(head) \(paragraph) Thanks, Dan", "\(head)\n\n\(paragraph) (edited)"] {
            let state = try observed(pasted, base: head, passage: paragraph)
            XCTAssertEqual(state.text, pasted, pasted)
            XCTAssertEqual(state.conflict?.text, head + "\n\n" + paragraph, pasted)
            XCTAssertEqual(state.base.revision, 4, pasted)
            XCTAssertEqual(state.mergePreview?.text, pasted, "The pasted paragraph stays once: \(pasted)")
            XCTAssertEqual(state.mergePreview?.revision, 5)
        }
        // A paragraph the owner changed is other text: the stop joins after it and the changed one stays.
        let changed = "\(head)\n\n" + paragraph.replacingOccurrences(of: "Q4", with: "Q3")
        let joinedAfter = try observed(changed, base: head, passage: paragraph)
        XCTAssertEqual(joinedAfter.text, changed + "\n\n" + paragraph)
        XCTAssertNil(joinedAfter.conflict)
        XCTAssertEqual(try observed("\(head) and thanks", base: head, passage: paragraph).text, "\(head) and thanks\n\n" + paragraph)

        // The exact same draft on both devices converges without asking.
        var same = try storedDraft("st", revision: 4)
        same.edit("st\n\nart")
        same.observe(marked("st\n\nart", revision: 5, baseRevision: 4, passage: "art"))
        XCTAssertNil(same.pending)
        XCTAssertNil(same.conflict)
        XCTAssertEqual(same.base, .init(text: "st\n\nart", revision: 5))
    }

    func testAChangedTargetOrDivergentEditKeepsBothVersionsAndAnEditThatContinuesTheDraftStillJoins() throws {
        // The same rows as the Windows app's answers for a vouched passage: the recipient, a deleted line, an edit inside
        // the text, a cleared box, a space before the text and text added before it are all a different message.
        let vouched = marked(draftAfter, revision: 4, baseRevision: 3)
        for (name, local) in [
            ("another recipient", draftBefore.replacingOccurrences(of: "Bo Bruun", with: "Ann Lund")),
            ("the recipient line deleted", "Could you confirm the agenda before Friday?"),
            ("an edit inside the text", draftBefore.replacingOccurrences(of: "before Friday", with: "by Thursday")),
            ("a cleared box", ""),
            ("a space before the text", " " + draftBefore),
            ("text added before the target", "Hi Eva,\n" + draftBefore),
        ] {
            var state = try storedDraft(draftBefore, revision: 3)
            state.edit(local)
            state.observe(vouched)
            XCTAssertEqual(state.text, local, name)
            XCTAssertEqual(state.conflict?.text, draftAfter, name)
            XCTAssertEqual(state.base.revision, 3, name)
        }
        // The text counts as continued only up to a whole character: an accent or a skin tone added to the last letter
        // edits it, while equivalent spellings of a letter match.
        func observed(_ base: String, _ local: String) throws -> SharedChatDraftState {
            var state = try storedDraft(base, revision: 3)
            state.edit(local)
            state.observe(marked(base + "\n\n" + passage, revision: 4, baseRevision: 3))
            return state
        }
        XCTAssertNotNil(try observed("Hi e", "Hi e\u{301} there").conflict)
        XCTAssertNotNil(try observed("Hi 👍", "Hi 👍🏽 ok").conflict)
        let accented = try observed("Cafe\u{301}", "Caf\u{e9} au lait")
        XCTAssertEqual(accented.text, "Caf\u{e9} au lait\n\n" + passage)
        XCTAssertNil(accented.conflict)
    }

    func testAVouchedPassageIntoABlankDraftCountsOnceAndAMarkDecodesFromTheBackendBody() throws {
        // An empty draft on Windows: the whole text is the passage, and Danish letters hash as UTF-8 bytes.
        let danish = "Møde ✓ kl. 10 — årsregnskab 😀"
        var blank = try storedDraft("  ", revision: 1)
        blank.edit("typed on phone")
        blank.observe(marked(danish, revision: 2, baseRevision: 1, passage: danish))
        XCTAssertEqual(blank.text, "typed on phone\n\n" + danish)
        XCTAssertEqual(blank.base, .init(text: danish, revision: 2))
        XCTAssertNil(blank.conflict)

        // A passage the edit already holds as a whole block is not added twice, and is not taken as proof either: both
        // versions stay and the preview carries the passage once.
        var held = try storedDraft(draftBefore, revision: 3)
        let withIt = draftBefore + "\n\n" + passage + "\n\nThanks."
        held.edit(withIt)
        held.observe(marked(draftAfter, revision: 4, baseRevision: 3))
        XCTAssertEqual(held.text, withIt)
        XCTAssertEqual(held.conflict?.text, draftAfter)
        XCTAssertEqual(held.base.revision, 3)
        XCTAssertEqual(held.mergePreview?.text, withIt)

        // The backend's own body, with and without a mark, and the digest of known words.
        let body = #"{"text":"a\n\nb","revision":7,"handoff":{"id":"stop-9","baseRevision":6,"digest":"\#(SharedChatDraftHandoff.sha256Hex([98]))"}}"#
        let decoded = try JSONDecoder().decode(SharedChatDraftSnapshot.self, from: Data(body.utf8))
        XCTAssertEqual(decoded.handoff?.id, "stop-9")
        XCTAssertEqual(decoded.handoff?.baseRevision, 6)
        XCTAssertNil(try JSONDecoder().decode(SharedChatDraftSnapshot.self, from: Data(#"{"text":"a","revision":1}"#.utf8)).handoff)
        var phone = try storedDraft("a", revision: 6)
        phone.edit("a, typed")
        phone.observe(decoded)
        XCTAssertEqual(phone.text, "a, typed\n\nb")

        let vectors: [(String, String)] = [
            ("abc", "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"),
            ("", "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"),
            (danish, "65f05d7a87b2e0cbc4090d4372b7e6a2069308d965d2236761d60a60d150445a"),
            (String(repeating: "x", count: 130), "3afbb132863c57f08bdc32205eb6c63775397a9953819218a1f4b7cbdc0ff90f"),
        ]
        for (words, digest) in vectors {
            XCTAssertEqual(SharedChatDraftHandoff.sha256Hex(Array(words.utf8)), digest, words)
            XCTAssertEqual(SharedChatDraftHandoff.portableSHA256(Array(words.utf8)).map { String(format: "%02x", $0) }.joined(), digest, words)
        }
    }
}

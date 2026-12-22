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
        sending.observe(vouched)
        XCTAssertEqual(sending.text, "follow-up", "A send nobody confirmed yet is not proof that the passage came after it")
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

    // MARK: One send of A, a stopped passage P and the next draft B, on a phone against the backend's draft rules

    /// The backend's draft rules reduced to what a phone can observe: a compare-and-set save, a send that consumes the
    /// draft it names, and a stopped passage added to the draft (pinned to the revision Windows saw, or to none). The
    /// handoff mark names exactly the revision the append made and lives in memory only. The row also keeps where the
    /// unbroken run of passages began, so a send of that start keeps every passage added after it (alone, with the sent
    /// draft gone) when the stored provenance proves it, and otherwise leaves the draft as it is. Every read, save and
    /// message is counted.
    private final class DraftServer {
        private(set) var text: String
        private(set) var revision: Int
        private var mark: (revision: Int, base: Int, passage: String)?
        /// The revision the first passage of the unbroken run was added to, and the passages in order. A save ends it.
        private var run: (start: Int, passages: [String])?
        private(set) var reads = 0
        private(set) var saves = 0
        private(set) var appliedSaves = 0
        private(set) var sent: [String] = []
        /// The newest draft revision a send consumed, and the composite revisions that send left behind (the backend keeps
        /// both in memory, like the mark).
        private var sentRevision = 0
        private var supersededRevisions: ClosedRange<Int>?

        enum Outcome: Equatable {
            case stored
            case alreadySent(draftRevision: Int, sentRevision: Int)
            case supersededComposite(draftRevision: Int, sentRevision: Int, currentRevision: Int)
        }

        init(text: String, revision: Int) {
            self.text = text
            self.revision = revision
        }

        func read() -> SharedChatDraftSnapshot {
            reads += 1
            return view()
        }

        private func view() -> SharedChatDraftSnapshot {
            guard let mark, mark.revision == revision else { return .init(text: text, revision: revision) }
            let digest = SharedChatDraftHandoff.sha256Hex(Array(mark.passage.utf8))
            return .init(text: text, revision: revision, handoff: .init(id: "stop-1", baseRevision: mark.base, digest: digest))
        }

        func save(_ saved: String, expected: Int) -> (applied: Bool, draft: SharedChatDraftSnapshot) {
            saves += 1
            guard expected == revision else { return (false, view()) }
            text = saved
            revision += 1
            mark = nil
            run = nil
            appliedSaves += 1
            return (true, view())
        }

        @discardableResult
        func addPassage(_ passage: String, pinnedTo pinned: Int? = nil) -> Bool {
            if let pinned, pinned != revision { return false }
            if run != nil, mark?.revision == revision {
                run?.passages.append(passage)
            } else {
                run = (revision, [passage])
            }
            mark = (revision + 1, revision, passage)
            text = text.isEmpty ? passage : text + "\n\n" + passage
            revision += 1
            return true
        }

        /// A send that names a draft revision, the way the backend answers it: an older or equal revision than the newest
        /// consumed one is refused, every composite that a proven send left behind is refused with the revision that
        /// remains (`knowsComposites: false` is an older replica that accepts it again), and anything else is stored.
        @discardableResult
        func send(_ message: String, namingDraft draftRevision: Int?, proving: Bool = true, knowsComposites: Bool = true) -> Outcome {
            if let draftRevision {
                if draftRevision <= sentRevision { return .alreadySent(draftRevision: draftRevision, sentRevision: sentRevision) }
                if knowsComposites, supersededRevisions?.contains(draftRevision) == true, draftRevision < revision {
                    return .supersededComposite(draftRevision: draftRevision, sentRevision: sentRevision, currentRevision: revision)
                }
            }
            sent.append(message)
            guard let draftRevision else { return .stored }
            sentRevision = draftRevision
            if draftRevision == revision {
                text = ""
                revision += 1
                mark = nil
                run = nil
            } else if proving, let proof = mark, proof.revision == revision, let passages = run,
                      passages.start == draftRevision, revision == draftRevision + passages.passages.count {
                text = passages.passages.joined(separator: "\n\n")
                supersededRevisions = (draftRevision + 1)...revision
                revision += 1
                mark = nil
                run = nil
            }
            return .stored
        }
    }

    /// What `JarvisSharedChatDraft` does, step by step: sync is suspended from the press until the ticket closes (a save
    /// already under way is the one thing that still lands), the revision of a clearing send is read after that save and,
    /// once a receipt was seen, from a reread that must be empty, a ticket closes by applying the box's text and
    /// persisting, and a rebuilt process restores the last persisted state and the box. The app glue is not compiled
    /// here; this mirrors its calls into the state, which is what carries the behaviour.
    private final class Phone {
        struct Ticket { let text: String; let mayClear: Bool }
        let server: DraftServer
        private(set) var state = SharedChatDraftState()
        private(set) var editor = ""
        private(set) var shown: [String] = []
        private var persisted = Data()
        private var persistedEditor = ""
        private var tickets = 0
        private var saveUnderWay: (() -> Void)?
        /// True while the box holds words the owner typed, false once the app put text there (a restore or a refresh).
        private var typedByOwner = false
        /// What the phone knew about the draft revision its send carried, as the glue records it beside the send.
        private(set) var evidence: ChatSentDraftEvidence?

        init(_ server: DraftServer) {
            self.server = server
            state.observe(server.read())
            editor = state.text
            persist()
        }

        private func persist() {
            persisted = try! JSONEncoder().encode(state)
            persistedEditor = editor
        }

        private func show() {
            guard tickets == 0, editor != state.text else { return }
            editor = state.text
            persistedEditor = editor
            typedByOwner = false
            shown.append(editor)
        }

        func type(_ text: String) {
            editor = text
            typedByOwner = true
            state.edit(text, typedDuringSend: tickets > 0)
            persist()
        }

        /// The app puts text back into the box (a failed send handing its words back), which is never the owner's typing.
        func restore(_ text: String) {
            editor = text
            typedByOwner = false
        }

        func refresh() {
            guard tickets == 0 else { return }
            if let text = state.pending, state.conflict == nil, !state.awaitingClear {
                let result = server.save(text, expected: state.base.revision)
                if result.applied { state.acknowledgeWrite(result.draft, submitted: text) } else { state.observe(result.draft) }
            } else {
                state.observe(server.read())
            }
            persist()
            show()
        }

        func settle() { for _ in 0..<4 { refresh() } }

        /// A read that was answered late, after newer ones.
        func read(_ late: SharedChatDraftSnapshot) {
            guard tickets == 0 else { return }
            state.observe(late)
            persist()
            show()
        }

        /// A save the phone started before the press: the server applied it, and its answer is still on the way.
        func beginSave() {
            guard let text = state.pending, state.conflict == nil, !state.awaitingClear, tickets == 0 else { return }
            let result = server.save(text, expected: state.base.revision)
            saveUnderWay = { [unowned self] in
                if result.applied { self.state.acknowledgeWrite(result.draft, submitted: text) } else if self.tickets == 0 { self.state.observe(result.draft) }
                if self.tickets == 0 { self.persist(); self.show() }
            }
        }

        func press() -> Ticket {
            let ticket = Ticket(text: editor, mayClear: state.conflict == nil)
            tickets += 1
            state.beginSubmission()
            editor = ""
            persistedEditor = ""
            typedByOwner = false
            return ticket
        }

        func revision(for ticket: Ticket) -> Int? {
            guard ticket.mayClear else { return nil }
            saveUnderWay?()
            saveUnderWay = nil
            if state.awaitingClear {
                let remote = server.read()
                guard remote.text.isEmpty else { return nil }
                state.observe(remote)
            }
            evidence = state.sentDraftEvidence
            return state.base.revision
        }

        /// `supersededBy` is the current revision a refusal named: the draft that was sent is stored as nothing.
        func finish(draftRevision: Int?, received: Bool, supersededBy currentRevision: Int? = nil) {
            tickets -= 1
            if received, let draftRevision {
                if let currentRevision {
                    state.supersededSubmission(revision: draftRevision, currentRevision: currentRevision)
                } else {
                    state.acceptedSubmission(revision: draftRevision)
                }
            }
            if tickets == 0 {
                if !editor.isEmpty { state.edit(editor, typedDuringSend: typedByOwner) }
                persist()
            }
        }

        @discardableResult
        func merge(_ previewed: SharedChatDraftMerge) -> Bool {
            let joined = state.merge(previewed)
            persist()
            show()
            return joined
        }

        func resolve(useLocal: Bool) {
            state.resolveConflict(useLocal: useLocal)
            persist()
            show()
        }

        func rebuild() {
            state = try! JSONDecoder().decode(SharedChatDraftState.self, from: persisted)
            editor = persistedEditor
            typedByOwner = false
            tickets = 0
            saveUnderWay = nil
            if !editor.isEmpty { state.edit(editor) }
            show()
        }
    }

    private enum PassageOrder: CaseIterable {
        /// The stop reaches the draft before the send consumes it, and the backend proves the send (only P stays).
        case beforeTheSend
        /// The same, but the backend cannot prove the send: the draft stays whole with its mark.
        case beforeTheSendUnproven
        /// The send consumed the draft first; the stop pinned to it is refused and lands later on the empty draft.
        case afterTheSend
        /// The same, and the phone read the emptied draft before the stop landed.
        case afterThePhoneReadTheClearedDraft
    }

    private enum Rebuild { case beforeTheReceipt, afterTheReceipt }

    private let other = "To: Ann Lund\n\nA different follow-up about the offsite."

    /// Press Send on `draftBefore`, let the backend add the stopped passage around the server's consume, optionally type
    /// a next draft while the send is under way, deliver or lose the receipt, and let the phone settle.
    private func sendA(_ order: PassageOrder, typing next: [String] = [], received: Bool = true, rebuild: Rebuild? = nil) -> Phone {
        let server = DraftServer(text: draftBefore, revision: 3)
        let phone = Phone(server)
        let ticket = phone.press()
        let revision = phone.revision(for: ticket)
        XCTAssertEqual(revision, 3)
        let (reads, saves) = (server.reads, server.saves)
        if order == .beforeTheSend || order == .beforeTheSendUnproven { XCTAssertTrue(server.addPassage(passage, pinnedTo: 3)) }
        for text in next { phone.type(text) }
        phone.refresh()
        XCTAssertEqual(server.reads, reads, "Sync is suspended while the send is under way")
        XCTAssertEqual(server.saves, saves, "Sync is suspended while the send is under way")
        server.send(ticket.text, namingDraft: revision, proving: order != .beforeTheSendUnproven)
        if order == .afterTheSend {
            XCTAssertFalse(server.addPassage(passage, pinnedTo: 3), "A stop pinned to the sent draft is refused once it was consumed")
            server.addPassage(passage, pinnedTo: server.revision)
        }
        if rebuild == .beforeTheReceipt { phone.rebuild() } else { phone.finish(draftRevision: revision, received: received) }
        if rebuild == .afterTheReceipt { phone.rebuild() }
        if order == .afterThePhoneReadTheClearedDraft {
            phone.refresh()
            server.addPassage(passage, pinnedTo: server.revision)
        }
        phone.settle()
        XCTAssertEqual(server.sent, [draftBefore], "The message went out once: nothing the phone does posts it again")
        return phone
    }

    private func count(of block: String, in text: String) -> Int { text.components(separatedBy: block).count - 1 }

    func testAProvenSendLeavesOnlyTheStoppedPassageWhicheverWayTheBackendAddedIt() {
        for (order, saved) in [(PassageOrder.beforeTheSend, 0), (.beforeTheSendUnproven, 1), (.afterTheSend, 0), (.afterThePhoneReadTheClearedDraft, 0)] {
            let phone = sendA(order)
            XCTAssertEqual(phone.state.text, passage, "\(order)")
            XCTAssertEqual(phone.editor, passage, "\(order)")
            XCTAssertNil(phone.state.conflict, "\(order)")
            XCTAssertEqual(phone.server.text, passage, "\(order): the server keeps the passage once")
            XCTAssertEqual(phone.server.appliedSaves, saved, "\(order): only an unproven send needs the passage saved on its own")
            XCTAssertFalse(phone.shown.contains { $0.contains(draftBefore) }, "\(order): the sent draft is never put back in the box")
        }
    }

    func testANextDraftTypedDuringTheSendKeepsItsRecipientAndTheStoppedPassageIsAddedOnceOrAsked() throws {
        // The owner's new draft (with its own recipient) and the same words typed again, also after typing something else.
        for (typed, keystrokes) in [(other, [other]), (draftBefore, [draftBefore]), (draftBefore, ["x", draftBefore])] {
            for order in PassageOrder.allCases {
                let phone = sendA(order, typing: keystrokes)
                let both = typed + "\n\n" + passage
                let silently = order == .beforeTheSendUnproven || order == .afterThePhoneReadTheClearedDraft
                XCTAssertEqual(phone.state.text, silently ? both : typed, "\(order)")
                XCTAssertEqual(phone.state.conflict == nil, silently, "\(order)")
                if silently {
                    XCTAssertEqual(phone.server.text, both, "\(order): saved against the revision the phone read")
                    // Words that are already the server's draft need no save.
                    let alreadyThere = order == .beforeTheSendUnproven && typed == draftBefore
                    XCTAssertEqual(phone.server.appliedSaves, alreadyThere ? 0 : 1, "\(order)")
                } else {
                    // Nothing proves what the other draft is, so no save overwrote it and both stay for the owner.
                    XCTAssertEqual(phone.state.conflict?.text, passage, "\(order)")
                    XCTAssertEqual(phone.server.text, passage, "\(order)")
                    XCTAssertEqual(phone.server.appliedSaves, 0, "\(order)")
                    XCTAssertEqual(phone.state.base.revision, 3, "\(order)")
                    let preview = try XCTUnwrap(phone.state.mergePreview, "\(order)")
                    XCTAssertEqual(preview, SharedChatDraftMerge(text: both, revision: phone.server.revision))
                    XCTAssertTrue(phone.merge(preview))
                    phone.settle()
                    XCTAssertEqual(phone.server.text, both, "\(order): saved once the owner joined both")
                    XCTAssertEqual(phone.server.appliedSaves, 1, "\(order)")
                }
                XCTAssertEqual(phone.state.text, both, "\(order)")
                XCTAssertEqual(count(of: passage, in: phone.state.text), 1, "\(order)")
                XCTAssertEqual(count(of: typed, in: phone.state.text), 1, "\(order)")
            }
        }
    }

    func testASendWhoseReceiptNeverCameIsReadTheOrdinaryWayWithNothingSentOrOverwritten() throws {
        for order in [PassageOrder.beforeTheSend, .afterTheSend] {
            let quiet = sendA(order, received: false)
            XCTAssertEqual(quiet.state.text, passage, "\(order): the draft the server holds is adopted")
            XCTAssertEqual(quiet.server.saves, 0, "\(order)")

            let typed = sendA(order, typing: [other], received: false)
            XCTAssertEqual(typed.state.text, other, "\(order)")
            XCTAssertEqual(typed.state.conflict?.text, passage, "\(order)")
            XCTAssertEqual(typed.server.text, passage, "\(order)")
            XCTAssertEqual(typed.server.saves, 1, "\(order): the one save was refused, never applied")
            XCTAssertEqual(typed.server.appliedSaves, 0, "\(order)")
            XCTAssertEqual(typed.state.mergePreview?.text, other + "\n\n" + passage, "\(order)")
        }
        // Nothing says the draft was stored, so the draft the server still holds (A with the passage) is read as it is
        // and never sent; typing something else keeps both.
        let unproven = sendA(.beforeTheSendUnproven, received: false)
        XCTAssertEqual(unproven.state.text, draftAfter)
        XCTAssertEqual(unproven.server.appliedSaves, 0)
        let typed = sendA(.beforeTheSendUnproven, typing: [other], received: false)
        XCTAssertEqual(typed.state.text, other)
        XCTAssertEqual(typed.state.conflict?.text, draftAfter)
        XCTAssertEqual(typed.server.appliedSaves, 0)
    }

    func testAnOlderReadOfTheDraftThePassageWasAddedToNeverBringsBackTheSentDraftInEitherOrder() throws {
        func run(typing next: [String], staleFirst: Bool) -> Phone {
            let server = DraftServer(text: draftBefore, revision: 3)
            let phone = Phone(server)
            let ticket = phone.press()
            let revision = phone.revision(for: ticket)
            server.addPassage(passage, pinnedTo: 3)
            let stale = server.read()
            for text in next { phone.type(text) }
            server.send(ticket.text, namingDraft: revision)
            phone.finish(draftRevision: revision, received: true)
            if staleFirst { phone.read(stale) }
            phone.refresh()
            let settled = phone.state
            if !staleFirst {
                phone.read(stale)
                XCTAssertEqual(phone.state, settled, "A read older than the newest one changes nothing")
            }
            phone.settle()
            return phone
        }
        for staleFirst in [false, true] {
            let quiet = run(typing: [], staleFirst: staleFirst)
            XCTAssertEqual(quiet.state.text, passage, "stale first: \(staleFirst)")
            XCTAssertNil(quiet.state.pending)
            XCTAssertEqual(quiet.server.text, passage)
            XCTAssertEqual(quiet.server.appliedSaves, 0)
            XCTAssertFalse(quiet.shown.contains { $0.contains(draftBefore) })

            let typed = run(typing: [other], staleFirst: staleFirst)
            // An older read first has already carried the passage into the owner's draft; either way it appears once.
            XCTAssertEqual(typed.state.text, staleFirst ? other + "\n\n" + passage : other, "stale first: \(staleFirst)")
            XCTAssertEqual(typed.state.conflict?.text, passage, "The newest draft is the one the owner chooses about")
            XCTAssertEqual(typed.state.mergePreview?.text, other + "\n\n" + passage, "The passage once, after the owner's draft")
            XCTAssertEqual(typed.server.text, passage)
            XCTAssertEqual(typed.server.appliedSaves, 0)
            XCTAssertTrue(typed.merge(try XCTUnwrap(typed.state.mergePreview)))
            typed.settle()
            XCTAssertEqual(typed.server.text, other + "\n\n" + passage)
            XCTAssertEqual(typed.server.appliedSaves, 1)
        }
    }

    func testALateReceiptAfterTheDraftMovedOnOrWhileAChoiceIsOpenChangesNothingAndARefreshDuringTheChoiceDoesNotEither() {
        // The receipt for the send of revision 3 reaches the state only after the draft is already revision 5.
        let moved = sendA(.beforeTheSend, received: false)
        var late = moved.state
        late.acceptedSubmission(revision: 3)
        XCTAssertEqual(late, moved.state)

        // Or while the owner's next draft and the passage wait for a choice.
        let open = sendA(.beforeTheSend, typing: [other], received: false)
        XCTAssertNotNil(open.state.conflict)
        var choosing = open.state
        choosing.acceptedSubmission(revision: 3)
        XCTAssertEqual(choosing, open.state, "A receipt never starts a clear while a choice is open")
        let (state, saves) = (open.state, open.server.saves)
        for _ in 0..<3 { open.refresh() }
        XCTAssertEqual(open.state, state, "A background refresh changes nothing while the choice is open")
        XCTAssertEqual(open.server.saves, saves)
    }

    func testARebuiltProcessContinuesTheSamePathBeforeOrAfterTheReceiptAndKeepsEveryVersion() {
        // After the receipt: the clear in progress and the box are restored, and the same read gives the same answer.
        let asked = sendA(.beforeTheSend, typing: [other], rebuild: .afterTheReceipt)
        XCTAssertEqual(asked.state.text, other)
        XCTAssertEqual(asked.state.conflict?.text, passage)
        XCTAssertEqual(asked.server.appliedSaves, 0)
        let unproven = sendA(.beforeTheSendUnproven, rebuild: .afterTheReceipt)
        XCTAssertEqual(unproven.state.text, passage)
        XCTAssertEqual(unproven.server.text, passage)
        XCTAssertFalse(unproven.shown.contains { $0.contains(draftBefore) })

        // Before the receipt only the draft the server holds is known: it is read the ordinary way, and nothing is sent.
        let quiet = sendA(.beforeTheSend, rebuild: .beforeTheReceipt)
        XCTAssertEqual(quiet.state.text, passage)
        XCTAssertEqual(quiet.server.appliedSaves, 0)
        let typed = sendA(.beforeTheSend, typing: [other], rebuild: .beforeTheReceipt)
        XCTAssertEqual(typed.state.text, other)
        XCTAssertEqual(typed.state.conflict?.text, passage)
        XCTAssertEqual(typed.server.text, passage, "The next draft never overwrote the passage")
        XCTAssertEqual(typed.server.appliedSaves, 0)
    }

    func testASaveAlreadyUnderWayWhenSendIsPressedMovesTheBaseBeforeTheSendNamesTheDraft() {
        let server = DraftServer(text: draftBefore, revision: 3)
        let phone = Phone(server)
        let words = draftBefore + " Thanks."
        phone.type(words)
        phone.beginSave()
        let ticket = phone.press()
        XCTAssertEqual(ticket.text, words)
        let revision = phone.revision(for: ticket)
        XCTAssertEqual(revision, 4, "The send names the draft that save made, not the older one")
        server.addPassage(passage, pinnedTo: 4)
        server.send(ticket.text, namingDraft: revision)
        phone.finish(draftRevision: revision, received: true)
        phone.settle()
        XCTAssertEqual(server.sent, [words])
        XCTAssertEqual(server.text, passage)
        XCTAssertEqual(server.appliedSaves, 1, "Only the save that was already under way")
        XCTAssertEqual(phone.state.text, passage)
        XCTAssertNil(phone.state.conflict)
        XCTAssertFalse(phone.shown.contains { $0.contains(words) })
    }

    // MARK: A composite (the earlier draft A plus the passage P) refused because A was sent first elsewhere

    private enum CompositeAnswer { case refusalSeen, answerLost, rebuiltBeforeAnswer }

    /// The phone read the draft with the passage added (revision 4, with its mark), pressed Send, and another device sent
    /// A from the revision before it. The backend keeps only P and refuses the composite as one made from a draft that
    /// was already sent. The refusal is read against what the phone saw, and the ticket closes as a supersession; when
    /// the answer is lost instead, the draft is read the ordinary way.
    private func sendCompositeAfterTheEarlierDraftWasSent(typing next: [String] = [], answer: CompositeAnswer) -> Phone {
        let server = DraftServer(text: draftBefore, revision: 3)
        let phone = Phone(server)
        XCTAssertTrue(server.addPassage(passage, pinnedTo: 3))
        phone.refresh()
        XCTAssertEqual(phone.state.text, draftAfter)
        let ticket = phone.press()
        let revision = phone.revision(for: ticket)
        XCTAssertEqual(revision, 4)
        XCTAssertEqual(phone.evidence, ChatSentDraftEvidence(revision: 4, savedText: draftAfter, passageBaseRevision: 3))
        let stale = server.read()
        for text in next { phone.type(text) }
        XCTAssertEqual(server.send(draftBefore, namingDraft: 3), .stored, "Another device sent the earlier draft first")
        XCTAssertEqual(server.text, passage)
        let outcome = server.send(ticket.text, namingDraft: revision)
        XCTAssertEqual(outcome, .supersededComposite(draftRevision: 4, sentRevision: 3, currentRevision: 5))
        switch (answer, outcome) {
        case let (.refusalSeen, .supersededComposite(draft, sent, current)):
            let refusal = DraftAlreadySent(draftRevision: draft, sentRevision: sent, currentRevision: current)
            XCTAssertEqual(
                ChatDraftAlreadySentPolicy.outcome(for: refusal, submittedText: ticket.text, sentDraft: phone.evidence, history: nil),
                .supersededComposite(provenSplit: true)
            )
            phone.finish(draftRevision: revision, received: true, supersededBy: current)
        case (.rebuiltBeforeAnswer, _):
            phone.rebuild()
        default:
            phone.finish(draftRevision: revision, received: false)
        }
        // A lagging replica that still serves the refused composite answers a read before the newer one does.
        let beforeTheStaleRead = phone.state
        phone.read(stale)
        XCTAssertEqual(phone.state, beforeTheStaleRead, "A read older than what the refusal named changes nothing")
        phone.settle()
        XCTAssertEqual(server.sent, [draftBefore], "A went out once and the composite was never stored")
        XCTAssertEqual(server.appliedSaves, 0, "Nothing the phone does overwrites the passage the server keeps")
        return phone
    }

    func testACompositeWhoseEarlierDraftWasSentFirstLeavesOnlyThePassageAndIsNeverStagedOrSentAgain() {
        for answer in [CompositeAnswer.refusalSeen, .answerLost] {
            let phone = sendCompositeAfterTheEarlierDraftWasSent(answer: answer)
            XCTAssertEqual(phone.state.text, passage, "\(answer)")
            XCTAssertEqual(phone.editor, passage, "\(answer)")
            XCTAssertNil(phone.state.pending)
            XCTAssertNil(phone.state.conflict)
            XCTAssertEqual(phone.shown.last, passage, "\(answer)")
            if answer == .refusalSeen {
                XCTAssertEqual(phone.shown, [draftAfter, passage], "The refused composite is never put back in the box")
            }
            XCTAssertEqual(phone.server.saves, 0, "\(answer)")
        }
    }

    func testANewDraftTypedWhileACompositeWasRefusedStaysWithItsOwnerAndTheRemainingPassageIsOffered() throws {
        for answer in [CompositeAnswer.refusalSeen, .answerLost, .rebuiltBeforeAnswer] {
            let phone = sendCompositeAfterTheEarlierDraftWasSent(typing: [other], answer: answer)
            XCTAssertEqual(phone.state.text, other, "\(answer)")
            XCTAssertEqual(phone.state.conflict?.text, passage, "\(answer)")
            XCTAssertEqual(phone.server.text, passage, "\(answer)")
            let preview = try XCTUnwrap(phone.state.mergePreview, "\(answer)")
            XCTAssertEqual(preview.text, other + "\n\n" + passage, "The passage once, after the owner's draft")
            XCTAssertTrue(phone.merge(preview))
            phone.settle()
            XCTAssertEqual(phone.server.text, other + "\n\n" + passage, "\(answer)")
            XCTAssertEqual(phone.server.appliedSaves, 1, "\(answer)")
            XCTAssertEqual(phone.server.sent, [draftBefore], "\(answer)")
        }
    }

    // MARK: Two passages (P, then Q from another device) added before A is sent elsewhere

    private let secondPassage = "Section 5: the vote is held on Thursday."
    private var bothPassages: String { passage + "\n\n" + secondPassage }
    private var draftWithBothPassages: String { draftBefore + "\n\n" + bothPassages }

    /// The phone read the draft with both passages added (revision 5, whose mark names revision 4 while A is revision 3),
    /// pressed Send, and another device sent A first. The backend keeps P and Q and refuses the composite of all three by
    /// its reason alone, naming the message that holds A. Another device may then edit the draft that remains.
    private func sendBothPassagesAfterTheEarlierDraftWasSent(
        typing next: [String] = [], editedElsewhere: String? = nil, answer: CompositeAnswer
    ) -> Phone {
        let server = DraftServer(text: draftBefore, revision: 3)
        let phone = Phone(server)
        XCTAssertTrue(server.addPassage(passage, pinnedTo: 3))
        XCTAssertTrue(server.addPassage(secondPassage, pinnedTo: 4))
        phone.refresh()
        XCTAssertEqual(phone.state.text, draftWithBothPassages)
        let ticket = phone.press()
        let revision = phone.revision(for: ticket)
        XCTAssertEqual(revision, 5)
        XCTAssertEqual(
            phone.evidence, ChatSentDraftEvidence(revision: 5, savedText: draftWithBothPassages, passageBaseRevision: 4)
        )
        let stale = server.read()
        for text in next { phone.type(text) }
        XCTAssertEqual(server.send(draftBefore, namingDraft: 3), .stored, "Another device sent the earlier draft first")
        XCTAssertEqual(server.text, bothPassages, "Only the passages remain, with the sent draft gone")
        if let editedElsewhere { _ = server.save(editedElsewhere, expected: server.revision) }
        let outcome = server.send(ticket.text, namingDraft: revision)
        XCTAssertEqual(outcome, .supersededComposite(draftRevision: 5, sentRevision: 3, currentRevision: server.revision))
        switch (answer, outcome) {
        case let (.refusalSeen, .supersededComposite(draft, sent, current)):
            let refusal = DraftAlreadySent(draftRevision: draft, sentRevision: sent, currentRevision: current)
            XCTAssertEqual(
                ChatDraftAlreadySentPolicy.outcome(for: refusal, submittedText: ticket.text, sentDraft: phone.evidence, history: nil),
                .supersededComposite(provenSplit: true),
                "The mark names revision 4 and A is revision 3: the gap does not make the composite sent"
            )
            phone.finish(draftRevision: revision, received: true, supersededBy: current)
        case (.rebuiltBeforeAnswer, _):
            phone.rebuild()
        default:
            phone.finish(draftRevision: revision, received: false)
        }
        let beforeTheStaleRead = phone.state
        phone.read(stale)
        if answer == .refusalSeen {
            XCTAssertEqual(phone.state, beforeTheStaleRead, "A read older than what the refusal named changes nothing")
        }
        phone.settle()
        XCTAssertEqual(server.sent, [draftBefore], "A went out once and neither composite was ever stored or posted again")
        if answer == .refusalSeen {
            XCTAssertFalse(
                phone.shown.dropFirst().contains { $0.contains(draftBefore) },
                "A refused composite is never put back in the box: \(phone.shown)"
            )
        }
        return phone
    }

    func testARefusedCompositeOfTwoPassagesLeavesBothInTheDraftAndIsNeverStagedOrSentAgain() {
        for answer in [CompositeAnswer.refusalSeen, .answerLost] {
            let phone = sendBothPassagesAfterTheEarlierDraftWasSent(answer: answer)
            XCTAssertEqual(phone.state.text, bothPassages, "\(answer)")
            XCTAssertEqual(phone.editor, bothPassages, "\(answer)")
            XCTAssertNil(phone.state.pending, "\(answer)")
            XCTAssertNil(phone.state.conflict, "\(answer)")
            XCTAssertEqual(phone.server.saves, 0, "\(answer): nothing the phone does overwrites what the server keeps")
        }
    }

    func testAnEditMadeElsewhereAfterTheRefusedCompositeAndANewDraftHereBothSurvive() throws {
        let edited = bothPassages + "\n\nR: Bring the budget table."
        for answer in [CompositeAnswer.refusalSeen, .answerLost] {
            let quiet = sendBothPassagesAfterTheEarlierDraftWasSent(editedElsewhere: edited, answer: answer)
            XCTAssertEqual(quiet.state.text, edited, "\(answer): the unrelated edit is kept with the passages")
            XCTAssertEqual(quiet.editor, edited, "\(answer)")
            XCTAssertNil(quiet.state.conflict, "\(answer)")
            XCTAssertEqual(quiet.server.saves, 1, "\(answer): only the other device's own save")
        }
        for answer in [CompositeAnswer.refusalSeen, .answerLost, .rebuiltBeforeAnswer] {
            let typed = sendBothPassagesAfterTheEarlierDraftWasSent(typing: [other], editedElsewhere: edited, answer: answer)
            XCTAssertEqual(typed.state.text, other, "\(answer)")
            XCTAssertEqual(typed.state.conflict?.text, edited, "\(answer)")
            let preview = try XCTUnwrap(typed.state.mergePreview, "\(answer)")
            XCTAssertEqual(preview.text, other + "\n\n" + edited, "The kept draft once, after the owner's new one")
            XCTAssertTrue(typed.merge(preview))
            typed.settle()
            XCTAssertEqual(typed.server.text, other + "\n\n" + edited, "\(answer)")
            XCTAssertEqual(typed.server.sent, [draftBefore], "\(answer)")
        }
    }

    // MARK: The next draft has the same words as the one just sent, and the answer to the send is lost

    private func sendAThenTypeTheSameWords(received: Bool, rebuild: Bool = false) -> Phone {
        let server = DraftServer(text: draftBefore, revision: 3)
        let phone = Phone(server)
        let ticket = phone.press()
        let revision = phone.revision(for: ticket)
        phone.type(draftBefore)
        XCTAssertEqual(server.send(ticket.text, namingDraft: revision), .stored)
        if rebuild { phone.rebuild() } else { phone.finish(draftRevision: revision, received: received) }
        phone.settle()
        XCTAssertEqual(server.sent, [draftBefore], "The message went out once")
        return phone
    }

    func testAFreshDraftWithTheSameWordsSurvivesALostAnswerThatClearedTheDraft() {
        for (received, rebuild) in [(false, false), (false, true), (true, false)] {
            let phone = sendAThenTypeTheSameWords(received: received, rebuild: rebuild)
            let name = "answer seen: \(received), rebuilt: \(rebuild)"
            XCTAssertEqual(phone.state.text, draftBefore, name)
            XCTAssertEqual(phone.editor, draftBefore, name)
            XCTAssertFalse(phone.shown.contains(""), "\(name): the box is never blanked")
            XCTAssertEqual(phone.server.sent, [draftBefore], name)
            if received {
                XCTAssertNil(phone.state.conflict, name)
                XCTAssertEqual(phone.server.text, draftBefore, "\(name): saved as the new draft")
                XCTAssertEqual(phone.server.appliedSaves, 1, name)
            } else {
                // Nothing proves the sent draft was cleared by this phone's own send, so the cleared draft and the new
                // words wait for a choice and nothing is saved over either.
                XCTAssertEqual(phone.state.conflict?.text, "", name)
                XCTAssertEqual(phone.server.text, "", name)
                XCTAssertEqual(phone.server.appliedSaves, 0, name)
                phone.resolve(useLocal: true)
                phone.settle()
                XCTAssertEqual(phone.server.text, draftBefore, "\(name): kept on request, saved once")
                XCTAssertEqual(phone.server.appliedSaves, 1, name)
                XCTAssertEqual(phone.server.sent, [draftBefore], "\(name): the sent words are never posted again")
            }
        }
    }

    func testOnlyWordsTheOwnerTypedAfterSendingAreKeptAsADraftOfTheirOwn() {
        // A text the app puts back after a failed send is the request, not a new draft: it is never staged or saved.
        let server = DraftServer(text: draftBefore, revision: 3)
        let phone = Phone(server)
        let ticket = phone.press()
        let revision = phone.revision(for: ticket)
        phone.restore(ticket.text)
        phone.finish(draftRevision: revision, received: false)
        XCTAssertNil(phone.state.pending)
        phone.settle()
        XCTAssertEqual(server.saves, 0)
        XCTAssertEqual(server.text, draftBefore)

        // The owner clearing the box on purpose still clears the draft, also after typing the same words first.
        let cleared = DraftServer(text: draftBefore, revision: 3)
        let clearing = Phone(cleared)
        let second = clearing.press()
        let secondRevision = clearing.revision(for: second)
        clearing.type(draftBefore)
        clearing.type("")
        cleared.send(second.text, namingDraft: secondRevision)
        clearing.finish(draftRevision: secondRevision, received: false)
        clearing.settle()
        XCTAssertEqual(clearing.state.text, "")
        XCTAssertNil(clearing.state.conflict)
        XCTAssertEqual(cleared.text, "")
    }

    func testAStateStoredBeforeTheseFieldsExistedStillLoadsAndKeepsItsMeaning() throws {
        let stored = #"{"base":{"text":"saved","revision":3},"pending":"edited","awaitingClear":false}"#
        var state = try JSONDecoder().decode(SharedChatDraftState.self, from: Data(stored.utf8))
        XCTAssertEqual(state.text, "edited")
        XCTAssertNil(state.awaitedRevision)
        XCTAssertNil(state.composite)
        state.observe(.init(text: "saved", revision: 3))
        XCTAssertEqual(state.sentDraftEvidence, ChatSentDraftEvidence(revision: 3, savedText: "saved", passageBaseRevision: nil))
    }
}

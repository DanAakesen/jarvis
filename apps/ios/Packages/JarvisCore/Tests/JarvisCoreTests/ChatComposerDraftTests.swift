import JarvisCore
import Observation
import XCTest

final class ChatComposerDraftTests: XCTestCase {
    @MainActor
    func testTypingWithinASendableDraftDoesNotInvalidateSendControls() async {
        let draft = ChatComposerDraft()
        draft.value.replace(with: "H")
        withObservationTracking {
            XCTAssertTrue(draft.hasMessage)
        } onChange: {
            XCTFail("Typing within a sendable draft invalidated the composer controls")
        }

        let revision = draft.value.revision
        for text in ["He", "Hej", "Hej 👋", "Hej 👋\nverden"] {
            draft.value.edit(text, revision: revision)
            XCTAssertEqual(draft.value.text, text)
        }
    }

    @MainActor
    func testEditorAndSendUseTheSameDraftAndRejectLateEdits() async {
        let draft = ChatComposerDraft()
        let editingRevision = draft.value.revision
        draft.value.edit(" \n ", revision: editingRevision)
        XCTAssertFalse(draft.hasMessage)

        draft.value.replace(with: "A dictation or Home handoff")
        draft.value.edit("A dictation or Home handoff, edited", revision: editingRevision)
        XCTAssertTrue(draft.hasMessage)
        XCTAssertEqual(draft.value.consume(), "A dictation or Home handoff, edited")

        draft.value.edit("late callback", revision: editingRevision)
        XCTAssertFalse(draft.hasMessage)
        XCTAssertEqual(draft.value.text, "")
    }

    func testDictationAppendsToTheCurrentEditableDraft() {
        var draft = ComposerDraft(text: "Hej")
        let revision = draft.revision
        draft.appendDictation("verden")
        XCTAssertEqual(draft.text, "Hej verden")
        XCTAssertEqual(draft.revision, revision)
        draft.replace(with: "Hej\n")
        draft.appendDictation("Hello")
        XCTAssertEqual(draft.text, "Hej\nHello")
    }

    func testDictationSendWaitsForTheTranscriptAndSendsOnce() {
        var request = DictationSendRequest()
        XCTAssertFalse(request.request(isDictating: false), "Nothing is being dictated, so Send is a plain send")
        XCTAssertTrue(request.request(isDictating: true))
        XCTAssertFalse(request.request(isDictating: true), "A second tap must not queue a second send")

        var draft = ComposerDraft(text: "Remind me")
        let revision = draft.revision
        XCTAssertTrue(draft.applyDictation("to call Maria", sends: request.take()))
        XCTAssertEqual(draft.text, "Remind me to call Maria")
        XCTAssertEqual(draft.revision, revision)
        XCTAssertFalse(request.take(), "The request is spent once the transcript has arrived")
    }

    func testStoppingForReviewKeepsTheTranscriptEditableAndUnsent() {
        var request = DictationSendRequest()
        var draft = ComposerDraft(text: "Hej")
        XCTAssertFalse(draft.applyDictation("verden", sends: request.take()))
        XCTAssertEqual(draft.text, "Hej verden")
    }

    func testCancelledOrEmptyDictationNeverSends() {
        var request = DictationSendRequest()
        XCTAssertTrue(request.request(isDictating: true))
        request.cancel()
        XCTAssertFalse(request.take(), "Navigation, an account change or a failure drops the request")

        var draft = ComposerDraft(text: "Already typed")
        XCTAssertFalse(draft.applyDictation(" \n", sends: true), "An empty transcript sends nothing, even over typed text")
        XCTAssertEqual(draft.text, "Already typed")
    }

    func testUnacknowledgedSendRestoresExactTextWithoutReplacingANewerDraft() {
        var draft = ComposerDraft(text: "Keep my text\n")
        let sent = draft.consume()
        let revision = draft.revision
        XCTAssertTrue(draft.restore(sent, revision: revision))
        XCTAssertEqual(draft.text, "Keep my text\n")
        draft.edit("Something new", revision: revision)
        XCTAssertFalse(draft.restore(sent, revision: revision))
        XCTAssertEqual(draft.consume(), "Something new")
        XCTAssertFalse(draft.restore(sent, revision: revision))
        XCTAssertEqual(draft.text, "")
    }

    func testPasteTakesAPictureOnlyWhereAScreenOptedInAndNeverInsteadOfText() {
        var asked = 0
        func route(
            acceptsImages: Bool, isEditable: Bool = true, textCanPaste: Bool = false, holdsImages: Bool = true
        ) -> ComposerPasteRoute {
            ComposerPasteRoute.route(
                acceptsImages: acceptsImages, isEditable: isEditable, textCanPaste: textCanPaste,
                hasImages: { asked += 1; return holdsImages }()
            )
        }
        XCTAssertEqual(route(acceptsImages: true), .image)
        XCTAssertEqual(asked, 1)
        // Words win over a picture on the same clipboard, and the clipboard is not asked about pictures at all.
        XCTAssertEqual(route(acceptsImages: true, textCanPaste: true), .text)
        XCTAssertEqual(asked, 1)
        XCTAssertEqual(route(acceptsImages: true, holdsImages: false), .none)
        asked = 0
        // Home, Voice and Notes never opt in, and a disabled field takes nothing: nothing is asked either.
        XCTAssertEqual(route(acceptsImages: false), .none)
        XCTAssertEqual(route(acceptsImages: true, isEditable: false), .none)
        XCTAssertEqual(route(acceptsImages: false, textCanPaste: true), .text)
        XCTAssertEqual(asked, 0)
    }

    func testFocusSyncPreservesTapFirstResponderDuringUnrelatedViewUpdates() {
        var sync = ComposerFocusSync(isFocused: false)
        // A tap makes the UITextView first responder before SwiftUI's binding reflects true.
        XCTAssertEqual(
            sync.reconcile(wantsFocus: false, isDisabled: false, isFirstResponder: true),
            .syncBindingFocused
        )
        // A back-to-back updateUIView before the deferred binding write must still preserve focus.
        XCTAssertEqual(
            sync.reconcile(wantsFocus: false, isDisabled: false, isFirstResponder: true),
            .syncBindingFocused
        )
        sync.didSyncFocused()
        // Once SwiftUI catches up with wantsFocus == true, no redundant responder churn occurs.
        XCTAssertEqual(
            sync.reconcile(wantsFocus: true, isDisabled: false, isFirstResponder: true),
            .none
        )
    }

    func testFocusSyncResignsOnExplicitSwiftUIBlurEvenAcrossRepeatedUpdates() {
        var sync = ComposerFocusSync(isFocused: false)
        sync.didSyncFocused()

        // SwiftUI explicitly flips isFocused true -> false (e.g. voice call or send handoff).
        XCTAssertEqual(
            sync.reconcile(wantsFocus: false, isDisabled: false, isFirstResponder: true),
            .resignFirstResponder(clearBinding: false)
        )
        // A second updateUIView before the async resign runs must keep resigning, not re-focus.
        XCTAssertEqual(
            sync.reconcile(wantsFocus: false, isDisabled: false, isFirstResponder: true),
            .resignFirstResponder(clearBinding: false)
        )
        sync.didEndEditing(duringUpdate: false)
        // A fresh tap after resign is preserved again.
        XCTAssertEqual(
            sync.reconcile(wantsFocus: false, isDisabled: false, isFirstResponder: true),
            .syncBindingFocused
        )
    }

    func testFocusSyncProgrammaticFocusDisabledAndBlurDuringUpdate() {
        var sync = ComposerFocusSync(isFocused: false)
        XCTAssertEqual(
            sync.reconcile(wantsFocus: true, isDisabled: false, isFirstResponder: false),
            .becomeFirstResponder
        )
        // Window attachment retries programmatic focus while still not first responder.
        XCTAssertEqual(
            sync.reconcile(wantsFocus: true, isDisabled: false, isFirstResponder: false),
            .becomeFirstResponder
        )
        sync.didSyncFocused()
        // Ending editing during updateUIView clears the binding instead of immediately refocusing.
        sync.didEndEditing(duringUpdate: true)
        XCTAssertEqual(
            sync.reconcile(wantsFocus: true, isDisabled: false, isFirstResponder: false),
            .syncBindingBlurred
        )
        sync.didEndEditing(duringUpdate: false)
        XCTAssertEqual(
            sync.reconcile(wantsFocus: false, isDisabled: false, isFirstResponder: false),
            .none
        )
        XCTAssertEqual(
            sync.reconcile(wantsFocus: true, isDisabled: true, isFirstResponder: true),
            .resignFirstResponder(clearBinding: true)
        )
    }

    func testFocusSyncInvalidatesQueuedFocusSyncOnSynchronousBeginEditingBeforeExplicitBlur() throws {
        var sync = ComposerFocusSync(isFocused: false)
        // A tap makes UITextView first responder and unrelated updateUIView passes queue .syncBindingFocused.
        let firstQueuedFocus = try XCTUnwrap(sync.scheduleReconcile(
            wantsFocus: false,
            isDisabled: false,
            isFirstResponder: true
        ))
        XCTAssertEqual(firstQueuedFocus.action, .syncBindingFocused)
        let staleQueuedFocus = try XCTUnwrap(sync.scheduleReconcile(
            wantsFocus: false,
            isDisabled: false,
            isFirstResponder: true
        ))
        XCTAssertEqual(staleQueuedFocus.action, .syncBindingFocused)
        XCTAssertFalse(sync.isCurrent(firstQueuedFocus))
        XCTAssertTrue(sync.isCurrent(staleQueuedFocus))

        // Synchronous textViewDidBeginEditing lands before the queued block, syncing focus = true,
        // and then an explicit blur (send / handoff / dictation / in-call) flips wantsFocus = false
        // before the next updateUIView runs.
        sync.didSyncFocused()
        XCTAssertFalse(
            sync.isCurrent(staleQueuedFocus),
            "Synchronous beginEditing must invalidate an earlier queued .syncBindingFocused so stale delivery cannot overwrite an explicit blur"
        )

        // Next updateUIView sees the explicit blur and resigns across repeated updates until UIKit ends editing.
        let resignRequest = try XCTUnwrap(sync.scheduleReconcile(
            wantsFocus: false,
            isDisabled: false,
            isFirstResponder: true
        ))
        XCTAssertEqual(resignRequest.action, .resignFirstResponder(clearBinding: false))
        let repeatedResignRequest = try XCTUnwrap(sync.scheduleReconcile(
            wantsFocus: false,
            isDisabled: false,
            isFirstResponder: true
        ))
        XCTAssertEqual(repeatedResignRequest.action, .resignFirstResponder(clearBinding: false))
        XCTAssertFalse(sync.isCurrent(resignRequest))
        XCTAssertTrue(sync.isCurrent(repeatedResignRequest))
    }

    func testFocusSyncInvalidatesQueuedBlurSyncOnSynchronousEndEditingBeforeProgrammaticFocus() throws {
        var sync = ComposerFocusSync(isFocused: false)
        sync.didSyncFocused()

        // Ending editing during updateUIView queues a deferred .syncBindingBlurred.
        sync.didEndEditing(duringUpdate: true)
        let staleQueuedBlur = try XCTUnwrap(sync.scheduleReconcile(
            wantsFocus: true,
            isDisabled: false,
            isFirstResponder: false
        ))
        XCTAssertEqual(staleQueuedBlur.action, .syncBindingBlurred)
        XCTAssertTrue(sync.isCurrent(staleQueuedBlur))

        // Synchronous textViewDidEndEditing lands before the queued block, syncing focus = false,
        // and a newer programmatic focus flips wantsFocus = true before the next updateUIView.
        sync.didEndEditing(duringUpdate: false)
        XCTAssertFalse(
            sync.isCurrent(staleQueuedBlur),
            "Synchronous endEditing must invalidate an earlier queued .syncBindingBlurred so stale delivery cannot undo a newer programmatic focus"
        )

        // Next updateUIView honours the newer programmatic focus and becomes first responder.
        let focusRequest = try XCTUnwrap(sync.scheduleReconcile(
            wantsFocus: true,
            isDisabled: false,
            isFirstResponder: false
        ))
        XCTAssertEqual(focusRequest.action, .becomeFirstResponder)
        XCTAssertTrue(sync.isCurrent(focusRequest))

        // Once first responder matches wantsFocus, a no-op reconcile invalidates any earlier queued request.
        XCTAssertNil(
            sync.scheduleReconcile(wantsFocus: true, isDisabled: false, isFirstResponder: true)
        )
        XCTAssertFalse(sync.isCurrent(focusRequest))
    }
}

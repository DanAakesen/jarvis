import XCTest
@testable import JarvisCore

final class VoicePlaybackLedgerTests: XCTestCase {
    func testSpeakingFollowsThePlayingBufferBeforeTheRelayCompletes() {
        var ledger = VoicePlaybackLedger()
        let silence = ledger.bufferScheduled(responseID: "a", containsSpeech: false)
        let spoken = ledger.bufferScheduled(responseID: "a", containsSpeech: true)
        let tail = ledger.bufferScheduled(responseID: "a", containsSpeech: false)
        XCTAssertFalse(ledger.isPlayingSpeech)
        XCTAssertEqual(ledger.bufferPlayed(silence), [])
        XCTAssertTrue(ledger.isPlayingSpeech)
        XCTAssertEqual(ledger.bufferPlayed(spoken), [])
        XCTAssertFalse(ledger.isPlayingSpeech)
        XCTAssertEqual(ledger.bufferPlayed(tail), [])
        XCTAssertEqual(ledger.responseFinished(responseID: "a"), .init(responseID: "a", audible: true))
    }

    func testInterruptedSpeechDoesNotRelightOnAnOldPlaybackCallback() {
        var ledger = VoicePlaybackLedger()
        let interrupted = ledger.bufferScheduled(responseID: "a")
        _ = ledger.playbackStopped()
        let silence = ledger.bufferScheduled(responseID: "b", containsSpeech: false)
        ledger.bufferScheduled(responseID: "b")
        _ = ledger.bufferPlayed(interrupted)
        XCTAssertFalse(ledger.isPlayingSpeech)
        _ = ledger.bufferPlayed(silence)
        XCTAssertTrue(ledger.isPlayingSpeech)
    }

    func testAFinishedResponseIsReportedOnceWhenItsLastBufferHasPlayed() {
        var ledger = VoicePlaybackLedger()
        let first = ledger.bufferScheduled(responseID: "a")
        let last = ledger.bufferScheduled(responseID: "a")

        XCTAssertNil(ledger.responseFinished(responseID: "a"))
        XCTAssertEqual(ledger.bufferPlayed(first), [])
        XCTAssertEqual(ledger.bufferPlayed(last), [.init(responseID: "a", audible: true)])
        XCTAssertEqual(ledger.bufferPlayed(last), [])
    }

    func testLaterPlaybackReleasesSpeakingWhenAnEarlierCallbackIsMissing() {
        var machine = VoiceSessionStateMachine()
        var ledger = VoicePlaybackLedger()
        machine.apply(.start)
        machine.apply(.sessionReady)
        var last = 0
        for id in ["first", "second"] {
            machine.apply(.responseCreated(id: id))
            machine.apply(.audioDelta(responseID: id))
            last = ledger.bufferScheduled(responseID: id)
            machine.apply(.responseFinished(responseID: id))
            XCTAssertNil(ledger.responseFinished(responseID: id))
        }
        machine.apply(.activity(.listening))
        XCTAssertEqual(machine.state, .speaking)
        let receipts = ledger.bufferPlayed(last)
        XCTAssertEqual(receipts.map(\.responseID), ["first", "second"])
        for receipt in receipts { machine.apply(.playbackFinished(responseID: receipt.responseID)) }
        XCTAssertEqual(machine.state, .listening)
        XCTAssertTrue(ledger.bufferPlayed(last - 1).isEmpty)
    }

    func testAFinishedResponseWithoutAudioIsReportedAsSilent() {
        var ledger = VoicePlaybackLedger()

        XCTAssertEqual(ledger.responseFinished(responseID: "a"), .init(responseID: "a", audible: false))
    }

    func testStoppingPlaybackReportsEveryResponseItHeldExactlyOnce() {
        var ledger = VoicePlaybackLedger()
        let first = ledger.bufferScheduled(responseID: "a")
        XCTAssertNil(ledger.responseFinished(responseID: "a"))
        ledger.bufferScheduled(responseID: "b")

        XCTAssertEqual(ledger.playbackStopped(), [
            .init(responseID: "a", audible: true),
            .init(responseID: "b", audible: true),
        ])
        XCTAssertTrue(ledger.bufferPlayed(first).isEmpty)
        XCTAssertEqual(ledger.playbackStopped(), [])
    }

    /// Dan speaks over a new response while an earlier one has been received in full but is still playing out. The
    /// backend cancels the new one and the screen stops the player; the earlier one must not keep the session on
    /// Speaking, whatever order the later events arrive in.
    func testStoppingThePlayerUnderAFinishedResponseDoesNotLeaveTheSessionSpeaking() {
        var machine = VoiceSessionStateMachine()
        var ledger = VoicePlaybackLedger()
        for event in [VoiceSessionEvent.start, .connected, .sessionReady] { machine.apply(event) }

        machine.apply(.responseCreated(id: "a"))
        machine.apply(.audioDelta(responseID: "a"))
        ledger.bufferScheduled(responseID: "a")
        machine.apply(.responseFinished(responseID: "a"))
        XCTAssertNil(ledger.responseFinished(responseID: "a"))
        XCTAssertEqual(machine.state, .speaking)

        machine.apply(.responseCreated(id: "b"))
        machine.apply(.responseCancelled(responseID: "b"))
        for receipt in ledger.playbackStopped() {
            machine.apply(.playbackFinished(responseID: receipt.responseID))
        }
        machine.apply(.activity(.listening))
        XCTAssertEqual(machine.state, .listening)

        // The second report for "a" that its late completion produces changes nothing.
        machine.apply(.responseFinished(responseID: "a"))
        if let receipt = ledger.responseFinished(responseID: "a") {
            machine.apply(.playbackFinished(responseID: receipt.responseID))
        }
        XCTAssertEqual(machine.state, .listening)
    }

    // MARK: Interrupting an answer the relay already finished (Dec 20 2026, build 254)

    /// The relay sends a counting answer faster than it plays, so response.done arrives with seconds still queued.
    /// Dan then speaks over it and the relay cancels that response. The screen no longer has it active, so the
    /// cancel must retire its queued audio by id instead of being ignored.
    func testCancellingAFinishedResponseStillSilencesItsQueuedAudio() {
        var machine = VoiceSessionStateMachine()
        var ledger = VoicePlaybackLedger()
        for event in [VoiceSessionEvent.start, .connected, .sessionReady] { machine.apply(event) }

        machine.apply(.responseCreated(id: "count"))
        machine.apply(.audioDelta(responseID: "count"))
        let first = ledger.bufferScheduled(responseID: "count")
        let last = ledger.bufferScheduled(responseID: "count")
        machine.apply(.responseFinished(responseID: "count"))
        XCTAssertNil(ledger.responseFinished(responseID: "count"))
        XCTAssertEqual(machine.state, .speaking)

        // Nothing is active any more, yet the cancel for "count" must still act on the player.
        let plan = VoiceCancelledPlayback.plan(cancelled: "count", active: nil)
        XCTAssertEqual(plan.retiredResponseIDs, ["count"])
        XCTAssertFalse(plan.clearsActiveResponse)
        machine.apply(.responseCancelled(responseID: "count"))
        let retirement = ledger.retire(responseIDs: plan.retiredResponseIDs)
        XCTAssertTrue(retirement.removedAudio)
        XCTAssertEqual(retirement.receipts, [.init(responseID: "count", audible: true)])
        XCTAssertFalse(ledger.isPlayingSpeech)
        for receipt in retirement.receipts { machine.apply(.playbackFinished(responseID: receipt.responseID)) }
        machine.apply(.activity(.listening))
        XCTAssertEqual(machine.state, .listening)

        // Late packets for the cancelled response are refused, and old buffer callbacks report nothing.
        machine.apply(.audioDelta(responseID: "count"))
        XCTAssertEqual(machine.state, .listening)
        XCTAssertEqual(ledger.bufferPlayed(first), [])
        XCTAssertEqual(ledger.bufferPlayed(last), [])
    }

    /// The relay cancels the finished "count" when Dan speaks, after a new answer has already started. Only the
    /// cancelled reply goes silent; the new one keeps its audio and its session state, and a cancel that arrives
    /// again or after the audio played out changes nothing.
    func testCancellingAFinishedResponseLeavesANewerAnswerPlaying() {
        var machine = VoiceSessionStateMachine()
        var ledger = VoicePlaybackLedger()
        for event in [VoiceSessionEvent.start, .connected, .sessionReady] { machine.apply(event) }

        machine.apply(.responseCreated(id: "count"))
        machine.apply(.audioDelta(responseID: "count"))
        ledger.bufferScheduled(responseID: "count")
        machine.apply(.responseFinished(responseID: "count"))
        XCTAssertNil(ledger.responseFinished(responseID: "count"))
        machine.apply(.responseCreated(id: "answer"))
        machine.apply(.audioDelta(responseID: "answer"))
        let answer = ledger.bufferScheduled(responseID: "answer")
        XCTAssertNil(ledger.responseFinished(responseID: "answer"))

        XCTAssertEqual(VoiceCancelledPlayback.plan(cancelled: "count", active: "answer").retiredResponseIDs, ["count"])
        machine.apply(.responseCancelled(responseID: "count"))
        let retirement = ledger.retire(responseIDs: ["count"])
        XCTAssertEqual(retirement.keptSequences, [answer])
        for receipt in retirement.receipts { machine.apply(.playbackFinished(responseID: receipt.responseID)) }
        XCTAssertEqual(machine.state, .speaking)

        // The same cancel again, or one for audio that already played out, retires nothing.
        XCTAssertFalse(ledger.retire(responseIDs: ["count"]).removedAudio)
        XCTAssertEqual(ledger.bufferPlayed(answer), [.init(responseID: "answer", audible: true)])
    }

    /// The provider cancels only the active reply "b" while the finished reply "a" is still queued ahead of it. The
    /// screen has no active reply afterwards, yet "a" keeps playing; a fresh interruption then cancels each reply
    /// the relay still sees queued, by its own id.
    func testCancellingOnlyTheActiveResponseKeepsAnEarlierQueuedReplyUntilItIsCancelledToo() {
        var ledger = VoicePlaybackLedger()
        let a = ledger.bufferScheduled(responseID: "a")
        XCTAssertNil(ledger.responseFinished(responseID: "a"))
        ledger.bufferScheduled(responseID: "b")

        let plan = VoiceCancelledPlayback.plan(cancelled: "b", active: "b")
        XCTAssertEqual(plan.retiredResponseIDs, ["b"])
        XCTAssertTrue(plan.clearsActiveResponse)
        let providerCancel = ledger.retire(responseIDs: plan.retiredResponseIDs)
        XCTAssertEqual(providerCancel.receipts, [.init(responseID: "b", audible: true)])
        XCTAssertEqual(providerCancel.keptSequences, [a])
        XCTAssertTrue(ledger.isPlayingSpeech)

        // A new interruption cancels both replies; each cancel takes out only its own audio.
        let newer = ledger.bufferScheduled(responseID: "b")
        let first = ledger.retire(responseIDs: VoiceCancelledPlayback.plan(cancelled: "a", active: nil).retiredResponseIDs)
        XCTAssertEqual(first.receipts, [.init(responseID: "a", audible: true)])
        XCTAssertEqual(first.keptSequences, [newer], "The newer b audio is still queued until its own cancel")
        let second = ledger.retire(responseIDs: VoiceCancelledPlayback.plan(cancelled: "b", active: nil).retiredResponseIDs)
        XCTAssertEqual(second.receipts, [.init(responseID: "b", audible: true)])
        XCTAssertEqual(second.keptSequences, [])
        XCTAssertFalse(ledger.isPlayingSpeech)
    }

    // MARK: A text-only reply after audio that is still playing (Windows finding 04b44a9ce)

    /// A text-only reply finishes while the answer's audio is still at the speaker. Its silent receipt goes at once and
    /// never stands in for the answer, whose own receipt comes once, when its last buffer has played, in either order
    /// of the relay's finish. The session stays on Speaking until then.
    func testATextOnlyReplyDuringPlayingAudioNeverTakesTheAnswersReceiptAndEachIsReportedOnce() {
        for answerFinishedFirst in [true, false] {
            var machine = VoiceSessionStateMachine()
            var ledger = VoicePlaybackLedger()
            for event in [VoiceSessionEvent.start, .connected, .sessionReady] { machine.apply(event) }
            machine.apply(.responseCreated(id: "answer"))
            machine.apply(.audioDelta(responseID: "answer"))
            let first = ledger.bufferScheduled(responseID: "answer")
            let last = ledger.bufferScheduled(responseID: "answer")
            XCTAssertEqual(ledger.bufferPlayed(first), [])
            if answerFinishedFirst {
                machine.apply(.responseFinished(responseID: "answer"))
                XCTAssertNil(ledger.responseFinished(responseID: "answer"))
            }

            machine.apply(.responseCreated(id: "text"))
            machine.apply(.responseFinished(responseID: "text"))
            let silent = ledger.responseFinished(responseID: "text")
            XCTAssertEqual(silent, .init(responseID: "text", audible: false))
            machine.apply(.playbackFinished(responseID: "text"))
            XCTAssertEqual(machine.state, .speaking, "The answer is still playing")

            if !answerFinishedFirst {
                machine.apply(.responseFinished(responseID: "answer"))
                XCTAssertNil(ledger.responseFinished(responseID: "answer"))
            }
            let receipts = ledger.bufferPlayed(last)
            XCTAssertEqual(receipts, [.init(responseID: "answer", audible: true)])
            for receipt in receipts { machine.apply(.playbackFinished(responseID: receipt.responseID)) }
            machine.apply(.activity(.listening))
            XCTAssertEqual(machine.state, .listening)
            XCTAssertEqual(ledger.bufferPlayed(last), [], "Reported once")
        }
    }

    // MARK: Retiring one response (#2498)

    func testRetiringAnOldResponseLeavesTheNewAnswerPlayingEvenWhenItAlreadyFinished() {
        var ledger = VoicePlaybackLedger()
        let oldFirst = ledger.bufferScheduled(responseID: "old")
        let oldLast = ledger.bufferScheduled(responseID: "old")
        // The typed message's receipt arrives after the answer was received in full.
        let answer = ledger.bufferScheduled(responseID: "answer")
        XCTAssertNil(ledger.responseFinished(responseID: "answer"))
        XCTAssertNil(ledger.responseFinished(responseID: "old"))

        let retirement = ledger.retire(responseIDs: ["old"])
        XCTAssertTrue(retirement.removedAudio)
        XCTAssertEqual(retirement.keptSequences, [answer])
        XCTAssertEqual(retirement.receipts, [.init(responseID: "old", audible: true)])
        XCTAssertTrue(ledger.isPlayingSpeech, "The answer is next at the speaker though the sequence has a gap")

        // The old buffers' late callbacks do not report the answer as played.
        XCTAssertEqual(ledger.bufferPlayed(oldFirst), [])
        XCTAssertEqual(ledger.bufferPlayed(oldLast), [])
        XCTAssertEqual(ledger.bufferPlayed(answer), [.init(responseID: "answer", audible: true)])
        XCTAssertFalse(ledger.isPlayingSpeech)
    }

    func testRetiringKeepsTheKeptResponsesOrderAndReportsEachRetiredOneOnce() {
        var ledger = VoicePlaybackLedger()
        ledger.bufferScheduled(responseID: "old")
        let kept = ledger.bufferScheduled(responseID: "answer")
        ledger.bufferScheduled(responseID: "older")
        let keptLater = ledger.bufferScheduled(responseID: "answer")

        let retirement = ledger.retire(responseIDs: ["old", "older", "never-heard"])
        XCTAssertEqual(retirement.keptSequences, [kept, keptLater])
        XCTAssertEqual(retirement.receipts.map(\.responseID), ["old", "older"])
        XCTAssertEqual(ledger.retire(responseIDs: ["old", "older"]).receipts, [])
        XCTAssertFalse(ledger.retire(responseIDs: ["old"]).removedAudio)

        // A later finish event for a retired response reports it once more, as silent; the screen ignores it.
        XCTAssertEqual(ledger.responseFinished(responseID: "old"), .init(responseID: "old", audible: false))
    }

    func testRetiringTheOnlyQueuedResponseStopsLikeAStoppedPlayer() {
        var ledger = VoicePlaybackLedger()
        let first = ledger.bufferScheduled(responseID: "old")
        let retirement = ledger.retire(responseIDs: ["old"])
        XCTAssertEqual(retirement.keptSequences, [])
        XCTAssertFalse(ledger.isPlayingSpeech)
        XCTAssertEqual(ledger.bufferPlayed(first), [], "A stale callback after the stop changes nothing")
        let next = ledger.bufferScheduled(responseID: "next")
        XCTAssertTrue(ledger.isPlayingSpeech)
        XCTAssertEqual(ledger.bufferPlayed(next), [])
    }

    func testRetiringAResponseThatAlreadyPlayedOutTouchesNothing() {
        var ledger = VoicePlaybackLedger()
        let played = ledger.bufferScheduled(responseID: "old")
        XCTAssertEqual(ledger.bufferPlayed(played), [])
        XCTAssertEqual(ledger.responseFinished(responseID: "old"), .init(responseID: "old", audible: true))
        let answer = ledger.bufferScheduled(responseID: "answer")
        let retirement = ledger.retire(responseIDs: ["old"])
        XCTAssertFalse(retirement.removedAudio)
        XCTAssertEqual(retirement.receipts, [])
        XCTAssertEqual(retirement.keptSequences, [answer])
    }
}

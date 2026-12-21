import Foundation
import JarvisCore
import XCTest
@testable import LivePeerPrototype

@MainActor
final class LivePeerSessionTests: XCTestCase {
    // MARK: Offer and answer

    func testReadyGoesLiveAndTheMicrophoneIsHeldUntilTheCallAcceptsAudio() async {
        let rig = await Rig.live(epoch: 4)
        XCTAssertEqual(rig.session.phase, .live)
        XCTAssertEqual(rig.media.microphoneCalls, [false, true])
        XCTAssertEqual(rig.media.appliedAnswers.count, 1)
        XCTAssertEqual(rig.broker.offers, rig.media.offers)
        XCTAssertNil(LiveOfferShape.check(rig.broker.offers[0]))
        XCTAssertEqual(rig.events, [.phase(.connecting), .phase(.live)])
    }

    func testDeniedForVideoRetriesOnceAsAudioOnly() async {
        let rig = Rig()
        rig.broker.replies = [.denied(.videoNotPermitted), Rig.ready()]
        await rig.session.start(offerVideo: true)
        XCTAssertEqual(rig.session.phase, .live)
        XCTAssertFalse(rig.session.videoNegotiated)
        XCTAssertEqual(rig.broker.offers.count, 2)
        XCTAssertTrue(rig.broker.offers[0].contains("m=video"))
        XCTAssertFalse(rig.broker.offers[1].contains("m=video"))
        XCTAssertTrue(rig.medias[0].isClosed)
        XCTAssertFalse(rig.medias[1].isClosed)
    }

    func testOtherDenialsEndTheCallAndFallbackHandsBackToRealtime() async {
        let denied = Rig()
        denied.broker.replies = [.denied(.invalidOffer)]
        await denied.session.start()
        XCTAssertEqual(denied.session.phase, .ended)
        XCTAssertEqual(denied.events.last, .ended(LiveEnd(reason: .invalidOffer, reconnectable: false), handoff: nil))
        XCTAssertTrue(denied.media.isClosed)

        let fallback = Rig()
        fallback.broker.replies = [.fallback("live_unavailable")]
        await fallback.session.start()
        XCTAssertEqual(fallback.session.phase, .fellBack)
        XCTAssertEqual(fallback.events.last, .fellBack("live_unavailable"))
        XCTAssertTrue(fallback.broker.sent.isEmpty)
    }

    func testAnOfferTheBrokerWouldRefuseNeverLeavesTheDevice() async {
        let rig = Rig()
        let sdp = "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n"
        let session = LivePeerSession(
            makeMedia: { let media = FakeMedia(); media.offerSDP = sdp; return media },
            broker: rig.broker,
            onEvent: { _ in })
        await session.start()
        XCTAssertEqual(session.phase, .fellBack)
        XCTAssertTrue(rig.broker.offers.isEmpty)
    }

    func testAnAnswerThatCannotBeAppliedHangsUpTheSessionItBelongsTo() async {
        let rig = Rig()
        rig.broker.replies = [Rig.ready(epoch: 7)]
        let session = LivePeerSession(
            makeMedia: {
                let media = FakeMedia()
                media.applyError = FakeMedia.Failure.rejected
                return media
            },
            broker: rig.broker,
            onEvent: { rig.events.append($0) })
        await session.start()
        XCTAssertEqual(session.phase, .fellBack)
        XCTAssertEqual(rig.events.last, .fellBack(.localFailure))
        XCTAssertEqual(rig.broker.sent.map(\.control), [.hangup])
        XCTAssertEqual(rig.broker.sent.first?.epoch, 7)
    }

    // MARK: Identity

    func testControlsCarryTheIdentityTheBrokerGaveAndAreNumberedApart() async {
        let rig = await Rig.live(epoch: 4)
        rig.session.stopAllWork()
        rig.session.cutSpeech()
        XCTAssertEqual(rig.broker.sent.map(\.jarvisSessionId), ["js-1", "js-1"])
        XCTAssertEqual(rig.broker.sent.map(\.epoch), [4, 4])
        XCTAssertEqual(Set(rig.broker.sent.map(\.requestId)).count, 2)
    }

    func testFramesForAnotherSessionOrEpochAreDropped() async {
        let rig = await Rig.live(epoch: 2)
        rig.workStarted("d_old", callId: "c_old", epoch: 1)
        rig.receive("session.ended", #""reason":"replaced","reconnectable":false"#, epoch: 1)
        rig.receive("session.ended", #""reason":"revoked","reconnectable":false"#, session: "js-other")
        rig.workStarted("d_new", callId: "c_new", epoch: 3)
        XCTAssertEqual(rig.session.phase, .live)
        XCTAssertTrue(rig.session.work.isEmpty)
        rig.workStarted("d_watch", epoch: 2)
        XCTAssertEqual(Array(rig.session.work.keys), ["d_watch"])
    }

    func testFramesThatBeatTheAnswerAreReplayedOnceTheIdentityIsKnown() async {
        let rig = Rig()
        rig.broker.holdsReplies = true
        let started = Task { await rig.session.start() }
        await rig.settle { rig.broker.waitingCount == 1 }
        rig.workStarted("d_watch", epoch: 2)
        rig.receive("session.ended", #""reason":"replaced","reconnectable":false"#, epoch: 1)
        XCTAssertTrue(rig.session.work.isEmpty)
        rig.broker.reply(Rig.ready(epoch: 2))
        await started.value
        XCTAssertEqual(rig.session.phase, .live)
        XCTAssertEqual(Array(rig.session.work.keys), ["d_watch"])
    }

    // MARK: Delayed reply

    func testAReplyAfterHangUpIsNotAppliedAndItsSessionIsHungUp() async {
        let rig = Rig()
        rig.broker.holdsReplies = true
        let started = Task { await rig.session.start() }
        await rig.settle { rig.broker.waitingCount == 1 }
        rig.session.hangUp()
        XCTAssertEqual(rig.session.phase, .ended)
        XCTAssertTrue(rig.media.isClosed)
        XCTAssertTrue(rig.broker.sent.isEmpty, "the broker answers not_live to any control until it has replied")

        rig.broker.reply(Rig.ready(epoch: 5))
        await started.value
        XCTAssertEqual(rig.session.phase, .ended)
        XCTAssertTrue(rig.media.appliedAnswers.isEmpty)
        XCTAssertEqual(rig.broker.sent.map(\.control), [.hangup])
        XCTAssertEqual(rig.broker.sent.first?.epoch, 5)
        XCTAssertEqual(rig.broker.sent.first?.grantId, "grant-1")
        XCTAssertFalse(rig.events.contains(.phase(.live)))
    }

    func testAnOlderReplyNeverTouchesTheNewerCall() async {
        let rig = Rig()
        rig.broker.holdsReplies = true
        let first = Task { await rig.session.start() }
        await rig.settle { rig.broker.waitingCount == 1 }
        rig.session.hangUp()
        let second = Task { await rig.session.start() }
        await rig.settle { rig.broker.waitingCount == 2 }

        rig.broker.reply(Rig.ready(epoch: 1))
        await first.value
        XCTAssertEqual(rig.session.phase, .connecting)
        XCTAssertEqual(rig.broker.sent.map(\.epoch), [1])

        rig.broker.reply(Rig.ready(epoch: 2))
        await second.value
        XCTAssertEqual(rig.session.phase, .live)
        rig.session.stopAllWork()
        XCTAssertEqual(rig.broker.sent.last?.epoch, 2)
        XCTAssertTrue(rig.medias[0].isClosed)
        XCTAssertFalse(rig.medias[1].isClosed)
    }

    // MARK: Playback cut against work stop

    func testCuttingSpeechSilencesPlaybackAndLeavesWorkAndMicrophoneAlone() async {
        let rig = await Rig.live()
        rig.workStarted()
        rig.session.cutSpeech()
        XCTAssertFalse(rig.media.isPlaybackEnabled)
        XCTAssertTrue(rig.media.isMicrophoneEnabled)
        XCTAssertEqual(rig.broker.sent.map(\.control), [.stop(.speech)])
        XCTAssertEqual(Array(rig.session.work.keys), ["d_watch"])
        rig.answerLastControl(#"{"status":"applied","stoppedCallIds":[]}"#)
        XCTAssertEqual(rig.events.last, .stopResult(.speech, .applied(stoppedCallIds: [])))
        XCTAssertEqual(Array(rig.session.work.keys), ["d_watch"])

        rig.session.resumePlayback()
        XCTAssertTrue(rig.media.isPlaybackEnabled)
    }

    func testStoppingWorkLeavesPlaybackAndMicrophoneAloneAndAnAnswerAfterTheStopIsIgnored() async {
        let rig = await Rig.live()
        rig.workStarted()
        rig.session.stopWork(delegationId: "d_watch")
        XCTAssertEqual(rig.broker.sent.map(\.control), [.stop(.work(delegationId: "d_watch"))])
        XCTAssertTrue(rig.media.isPlaybackEnabled)
        XCTAssertTrue(rig.media.isMicrophoneEnabled)
        rig.answerLastControl(#"{"status":"applied","stoppedCallIds":["c_watch"]}"#)
        rig.workFinished("stopped")
        XCTAssertTrue(rig.session.work.isEmpty)
        XCTAssertEqual(rig.events.last, .workFinished(LiveWork(delegationId: "d_watch", callId: "c_watch", tool: "ask_jarvis", epoch: 1), outcome: "stopped"))

        let count = rig.events.count
        rig.workFinished("answered")
        XCTAssertEqual(rig.events.count, count, "a result after the stop is not shown")

        rig.session.stopWork(delegationId: "d_gone")
        rig.answerLastControl(#"{"status":"rejected","reason":"unknown_work"}"#)
        XCTAssertEqual(rig.events.last, .stopResult(.work(delegationId: "d_gone"), .rejected("unknown_work")))
        XCTAssertEqual(rig.session.phase, .live)
    }

    // MARK: Mute, interruption and resume

    func testResumeAfterAnInterruptionKeepsDansMute() async {
        let rig = await Rig.live()
        rig.session.setMuted(true)
        rig.session.setAudioInterrupted(true)
        rig.session.setAudioInterrupted(false)
        XCTAssertFalse(rig.media.isMicrophoneEnabled)
        rig.session.setMuted(false)
        XCTAssertTrue(rig.media.isMicrophoneEnabled)

        rig.session.setAudioInterrupted(true)
        XCTAssertFalse(rig.media.isMicrophoneEnabled)
        rig.session.setAudioInterrupted(false)
        XCTAssertTrue(rig.media.isMicrophoneEnabled)
    }

    func testInterruptionAndAppleMapsAreSeparateHolds() async {
        let rig = await Rig.live()
        rig.session.setAudioInterrupted(true)
        rig.session.setMapsSpeaking(true)
        rig.session.setAudioInterrupted(false)
        XCTAssertFalse(rig.media.isMicrophoneEnabled)
        rig.session.setMapsSpeaking(false)
        XCTAssertTrue(rig.media.isMicrophoneEnabled)
    }

    func testAMutedMicrophoneIsNeverEnabledByANewCallOrAReconnect() async {
        let rig = Rig()
        rig.session.setMuted(true)
        rig.broker.replies = [Rig.ready(epoch: 1), Rig.ready(epoch: 2)]
        await rig.session.start()
        XCTAssertFalse(rig.media.microphoneCalls.contains(true))

        rig.session.transportLost()
        await rig.session.start()
        XCTAssertEqual(rig.session.phase, .live)
        XCTAssertEqual(rig.medias.count, 2)
        XCTAssertFalse(rig.media.microphoneCalls.contains(true))
        rig.session.setMuted(false)
        XCTAssertTrue(rig.media.isMicrophoneEnabled)
    }

    // MARK: Share and revocation

    func testAShareAttachesOnlyWhenTheBrokerAppliesIt() async {
        let rig = await Rig.live(video: true, offerVideo: true)
        XCTAssertTrue(rig.session.videoNegotiated)
        rig.session.startShare(.camera)
        XCTAssertEqual(rig.broker.sent.map(\.control), [.share(.camera, started: true)])
        XCTAssertNil(rig.media.attached)
        rig.answerLastControl(#"{"status":"applied","stoppedCallIds":[]}"#)
        XCTAssertEqual(rig.media.attached, .camera)
        XCTAssertEqual(rig.session.activeShare, .camera)
    }

    func testAShareWithoutNegotiatedVideoIsRefusedAndNeverAttached() async {
        let rig = await Rig.live(video: false)
        rig.session.startShare(.screen)
        rig.answerLastControl(#"{"status":"rejected","reason":"video_not_negotiated"}"#)
        rig.receive("share.revoke", #""source":"screen","reason":"video_not_negotiated""#)
        XCTAssertNil(rig.media.attached)
        XCTAssertNil(rig.session.activeShare)
        XCTAssertTrue(rig.events.contains(.shareRefused(.screen, .videoNotNegotiated)))
        XCTAssertTrue(rig.events.contains(.releaseShare(.screen)))
        XCTAssertEqual(rig.broker.sent.last?.control, .share(.screen, started: false))
        XCTAssertEqual(rig.session.phase, .live)
    }

    func testRevocationEndsOnlyTheVideo() async {
        let rig = await Rig.live(video: true, offerVideo: true)
        rig.workStarted("d_shared", callId: "c_shared")
        rig.workStarted("d_watch", callId: "c_watch")
        rig.session.startShare(.screen)
        rig.answerLastControl(#"{"status":"applied","stoppedCallIds":[]}"#)
        rig.receive("share.revoke", #""source":"screen","reason":"revoked""#)

        XCTAssertNil(rig.media.attached)
        XCTAssertNil(rig.session.activeShare)
        XCTAssertEqual(rig.broker.sent.last?.control, .share(.screen, started: false), "the ack that stops the broker's deadline")
        XCTAssertEqual(rig.events.last, .releaseShare(.screen))
        XCTAssertEqual(rig.session.phase, .live)
        XCTAssertTrue(rig.media.isMicrophoneEnabled)
        XCTAssertTrue(rig.media.isPlaybackEnabled)
        XCTAssertFalse(rig.media.isClosed)

        rig.workFinished("share_ended", delegationId: "d_shared", callId: "c_shared")
        XCTAssertEqual(Array(rig.session.work.keys), ["d_watch"])
    }

    func testARevocationOfAnotherSourceLeavesTheActiveShareRunning() async {
        let rig = await Rig.live(video: true, offerVideo: true)
        rig.session.startShare(.camera)
        rig.answerLastControl(#"{"status":"applied","stoppedCallIds":[]}"#)
        rig.receive("share.revoke", #""source":"screen","reason":"revoked""#)
        XCTAssertEqual(rig.media.attached, .camera)
    }

    func testARevocationThatBeatsTheBrokersApprovalMeansTheVideoIsNeverAttached() async {
        let rig = await Rig.live(video: true, offerVideo: true)
        rig.session.startShare(.camera)
        let request = rig.broker.sent.last!
        rig.receive("share.revoke", #""source":"camera","reason":"revoked""#)
        rig.receive("control.result", #""for":"jarvis.live.share","requestId":"\#(request.requestId!)","result":{"status":"applied","stoppedCallIds":[]}"#)
        XCTAssertNil(rig.media.attached)
        XCTAssertNil(rig.session.activeShare)
    }

    // MARK: Disconnect, late events and the draft

    func testTheDraftIsOfferedOnceAtTheActualEndAndLeavesOnlyOnConfirmation() async throws {
        let rig = await Rig.live()
        let handoff = VoiceTypedHandoff(draft: "call mum back", notice: nil)
        rig.session.setDraft("  call mum back  ")
        rig.receive("session.ended", #""reason":"peer_lost","reconnectable":true"#)
        XCTAssertEqual(rig.events.last, .ended(LiveEnd(reason: "peer_lost", reconnectable: true), handoff: nil), "a resumable end hands nothing over: the same conversation may resume")
        XCTAssertEqual(rig.session.draft, "  call mum back  ")

        rig.broker.replies = [Rig.ready(epoch: 2)]
        await rig.session.start()
        XCTAssertEqual(rig.session.phase, .live)
        XCTAssertEqual(rig.session.draft, "  call mum back  ", "the same conversation resumes with the same draft")
        rig.session.transportLost()
        XCTAssertEqual(rig.events.last, .ended(LiveEnd(reason: .transportLost, reconnectable: true), handoff: nil))
        XCTAssertTrue(rig.handoffOffers.isEmpty)

        rig.broker.replies = [Rig.ready(epoch: 3)]
        await rig.session.start()
        rig.session.hangUp()
        let offer = try XCTUnwrap(rig.lastOffer)
        XCTAssertEqual(offer.handoff, handoff)
        XCTAssertEqual(offer.conversationID, "js-1", "the words go to the conversation they were typed in")
        XCTAssertEqual(rig.events.last, .ended(LiveEnd(reason: .hangup, reconnectable: false), handoff: offer))
        XCTAssertEqual(rig.session.draft, "  call mum back  ", "the end alone clears nothing: Chat has not taken the words")
        XCTAssertEqual(rig.broker.sent.last?.control, .hangup)

        rig.session.abandonResumption()
        XCTAssertEqual(rig.handoffOffers.count, 1, "an end is offered once, whoever reports it")

        rig.session.setDraft("call mum back, then dad")
        rig.session.confirmTypedHandoff(offer.id)
        XCTAssertEqual(rig.session.draft, "call mum back, then dad", "a later edit is not what Chat took")
    }

    func testAConfirmedHandoffClearsOnlyTheMatchingDraftAndARefusedOneClearsNothing() async throws {
        let confirmed = await Rig.live()
        confirmed.session.setDraft("call mum back")
        confirmed.session.hangUp()
        let offer = try XCTUnwrap(confirmed.lastOffer)
        confirmed.session.confirmTypedHandoff(offer.id + 1)
        XCTAssertEqual(confirmed.session.draft, "call mum back", "an offer that was not made confirms nothing")
        confirmed.session.confirmTypedHandoff(offer.id)
        XCTAssertEqual(confirmed.session.draft, "")
        confirmed.session.setDraft("call mum back")
        confirmed.session.confirmTypedHandoff(offer.id)
        XCTAssertEqual(confirmed.session.draft, "call mum back", "a confirmation counts once")

        let refused = await Rig.live()
        refused.session.setDraft("call mum back")
        refused.session.hangUp()
        refused.session.refuseTypedHandoff(try XCTUnwrap(refused.lastOffer).id)
        XCTAssertEqual(refused.session.draft, "call mum back")
        refused.session.abandonResumption()
        XCTAssertEqual(refused.handoffOffers.count, 1, "a refusal is not offered again")
    }

    func testAnEmptyDraftHandsNothingOver() async {
        let rig = await Rig.live()
        rig.session.setDraft("   ")
        rig.session.hangUp()
        XCTAssertEqual(rig.events.last, .ended(LiveEnd(reason: .hangup, reconnectable: false), handoff: nil))
    }

    func testAResumableEndThatIsNeverResumedIsOfferedWhenTheHostGivesUp() async throws {
        let rig = await Rig.live()
        rig.session.setDraft("call mum back")
        rig.session.transportLost()
        rig.session.abandonResumption()
        let offer = try XCTUnwrap(rig.lastOffer)
        XCTAssertEqual(offer.handoff, VoiceTypedHandoff(draft: "call mum back", notice: nil))
        XCTAssertEqual(rig.events.last, .typedHandoff(offer))
        rig.session.abandonResumption()
        XCTAssertEqual(rig.handoffOffers.count, 1)

        let resumed = await Rig.live()
        resumed.session.setDraft("call mum back")
        resumed.session.transportLost()
        resumed.broker.replies = [Rig.ready(epoch: 2)]
        await resumed.session.start()
        resumed.session.abandonResumption()
        XCTAssertTrue(resumed.handoffOffers.isEmpty, "a call that is running is not an end")
    }

    func testAnotherConversationAnsweringMakesTheOldResumableEndActualAndOffersItsWords() async throws {
        let rig = await Rig.live()
        rig.session.setDraft("call mum back")
        rig.session.transportLost()
        rig.broker.replies = [Rig.ready(epoch: 1, session: "js-2")]
        await rig.session.start()
        let offer = try XCTUnwrap(rig.lastOffer)
        XCTAssertEqual(offer.conversationID, "js-1", "the old conversation's Chat gets its words")
        XCTAssertEqual(offer.handoff.text, "call mum back")
        XCTAssertEqual(rig.session.draft, "call mum back", "still Dan's until Chat confirms")
    }

    func testEverythingAfterTheEndIsIgnored() async {
        let rig = await Rig.live(video: true, offerVideo: true)
        rig.session.hangUp()
        let events = rig.events.count
        let sent = rig.broker.sent.count
        rig.receive("session.ended", #""reason":"hangup","reconnectable":false"#)
        rig.workStarted()
        rig.receive("state", #""state":"live""#)
        rig.receive("share.revoke", #""source":"camera","reason":"revoked""#)
        XCTAssertEqual(rig.events.count, events)
        XCTAssertEqual(rig.broker.sent.count, sent, "no ack for a call that is over")
        XCTAssertTrue(rig.session.work.isEmpty)
        XCTAssertEqual(rig.session.phase, .ended)
    }

    func testEndingReleasesTheShareAndReportsRunningWorkAsEnded() async {
        let rig = await Rig.live(video: true, offerVideo: true)
        rig.workStarted()
        rig.session.startShare(.camera)
        rig.answerLastControl(#"{"status":"applied","stoppedCallIds":[]}"#)
        rig.receive("session.ended", #""reason":"expired","reconnectable":true"#)
        XCTAssertNil(rig.media.attached)
        XCTAssertTrue(rig.media.isClosed)
        XCTAssertTrue(rig.events.contains(.workFinished(LiveWork(delegationId: "d_watch", callId: "c_watch", tool: "ask_jarvis", epoch: 1), outcome: .sessionEnded)))
        XCTAssertTrue(rig.events.contains(.releaseShare(.camera)))
        XCTAssertNil(rig.session.activeShare)
    }

    func testARejectionThatMeansTheBrokerLostTheCallEndsItForTheDevice() async {
        let revoked = await Rig.live()
        revoked.session.stopAllWork()
        revoked.answerLastControl(#"{"status":"rejected","reason":"revoked"}"#)
        XCTAssertEqual(revoked.events.last, .ended(LiveEnd(reason: .revoked, reconnectable: false), handoff: nil))

        let stale = await Rig.live()
        stale.session.stopAllWork()
        stale.answerLastControl(#"{"status":"rejected","reason":"stale_epoch"}"#)
        XCTAssertEqual(stale.events.last, .ended(LiveEnd(reason: .desynchronised, reconnectable: true), handoff: nil))
    }

    func testDegradedKeepsTheCallAndTheMicrophone() async {
        let rig = await Rig.live()
        rig.receive("state", #""state":"degraded""#)
        XCTAssertEqual(rig.session.phase, .degraded)
        XCTAssertTrue(rig.media.isMicrophoneEnabled)
        rig.receive("state", #""state":"live""#)
        XCTAssertEqual(rig.session.phase, .live)
    }

    // MARK: The grant (finding H1)

    func testTheGrantIsLearnedFromTheFirstStampedFrameAndEarlierControlsWaitForItInOrder() async {
        let rig = await Rig.live(grantId: nil)
        rig.session.cutSpeech()
        rig.session.stopAllWork()
        XCTAssertTrue(rig.broker.sent.isEmpty, "without a grant the broker would refuse the control as stale_grant")

        rig.receive("state", #""state":"live""#, grant: "grant-1")
        XCTAssertEqual(rig.broker.sent.map(\.control), [.stop(.speech), .stop(.allWork)])
        XCTAssertEqual(rig.broker.sent.map(\.grantId), ["grant-1", "grant-1"])

        rig.receive("work.started", #""delegationId":"d_x","callId":"c_x","tool":"ask_jarvis""#, grant: "grant-2")
        XCTAssertTrue(rig.session.work.isEmpty, "a frame of another grant is not this call's")
    }

    func testAStampedReadyNeedsNoFrameFirstAndEachCallAcceptsOnlyItsOwnGrant() async {
        let rig = await Rig.live()
        rig.session.cutSpeech()
        XCTAssertEqual(rig.broker.sent.map(\.grantId), ["grant-1"], "a stamped ready sends at once: no control waits for a frame")
        rig.receive("work.started", #""delegationId":"d_x","callId":"c_x","tool":"ask_jarvis""#, grant: "grant-2")
        XCTAssertTrue(rig.session.work.isEmpty, "a frame of another grant is not this call's")

        rig.session.transportLost()
        rig.broker.replies = [Rig.ready(epoch: 2, grantId: "grant-2")]
        await rig.session.start()
        rig.session.stopAllWork()
        XCTAssertEqual(rig.broker.sent.last?.grantId, "grant-2", "the resumed call uses its own grant")
        XCTAssertEqual(rig.broker.sent.last?.epoch, 2)

        rig.receive("work.started", #""delegationId":"d_old","callId":"c_old","tool":"ask_jarvis""#, epoch: 1, grant: "grant-1")
        XCTAssertTrue(rig.session.work.isEmpty, "a late frame of the call before the resume never lands on this one")
        rig.receive("work.started", #""delegationId":"d_new","callId":"c_new","tool":"ask_jarvis""#, epoch: 2, grant: "grant-2")
        XCTAssertEqual(Array(rig.session.work.keys), ["d_new"])
    }

    func testAReplyWithoutAGrantThatArrivesAfterHangUpSendsNoHangupBecauseNoValidControlExists() async {
        let rig = Rig()
        rig.broker.holdsReplies = true
        let started = Task { await rig.session.start() }
        await rig.settle { rig.broker.waitingCount == 1 }
        rig.session.hangUp()
        rig.broker.reply(Rig.ready(epoch: 5, grantId: nil))
        await started.value
        XCTAssertTrue(rig.broker.sent.isEmpty)
        XCTAssertEqual(rig.session.phase, .ended)
        XCTAssertTrue(rig.medias[0].isClosed, "the peer is closed; the broker finds out from the lost peer")
    }

    // MARK: Work the broker kept (finding W3)

    private let keptWork = LiveWork(delegationId: "d1", callId: "c1", tool: "ask_jarvis", epoch: 1)

    private func rigWithKeptWork(resumedUnder grant: String = "grant-1") async -> Rig {
        let rig = await Rig.live()
        rig.workStarted("d1", callId: "c1")
        rig.receive("session.ended", #""reason":"peer_lost","reconnectable":true,"retainedCallIds":["c1"]"#)
        rig.broker.holdsReplies = true
        let reconnect = Task { await rig.session.start() }
        await rig.settle { rig.broker.waitingCount == 1 }
        rig.receive(
            "session.resumed",
            #""retained":[{"epoch":1,"callId":"c1","delegationId":"d1","tool":"ask_jarvis","state":"running"}]"#, epoch: 2, grant: grant)
        rig.broker.reply(Rig.ready(epoch: 2, grantId: grant))
        await reconnect.value
        rig.broker.holdsReplies = false
        return rig
    }

    func testWorkNamedAsRetainedIsDetachedNotFinishedAndTheRestEnds() async {
        let rig = await Rig.live()
        rig.workStarted("d1", callId: "c1")
        rig.workStarted("d2", callId: "c2")
        rig.receive("session.ended", #""reason":"peer_lost","reconnectable":true,"retainedCallIds":["c1"]"#)
        let other = LiveWork(delegationId: "d2", callId: "c2", tool: "ask_jarvis", epoch: 1)
        XCTAssertTrue(rig.events.contains(.workDetached(keptWork)))
        XCTAssertFalse(rig.events.contains(.workFinished(keptWork, outcome: .sessionEnded)), "the work is not claimed to have stopped")
        XCTAssertTrue(rig.events.contains(.workFinished(other, outcome: .sessionEnded)))
        XCTAssertEqual(rig.session.retainedWork, [keptWork])
    }

    func testKeptWorkReportsUnderItsOldEpochAfterTheResumeAndAnUnknownCallDoesNot() async {
        let rig = await rigWithKeptWork()
        XCTAssertEqual(rig.session.retainedWork, [keptWork])

        rig.workFinished("completed", delegationId: "d9", callId: "c9", epoch: 1)
        XCTAssertFalse(rig.events.contains { if case .workFinished = $0 { true } else { false } }, "a call this device never learned of")
        rig.workStarted("d9", callId: "c9", epoch: 1)
        XCTAssertFalse(rig.events.contains(.workStarted(LiveWork(delegationId: "d9", callId: "c9", tool: "ask_jarvis", epoch: 1))), "a late start under an old epoch")

        rig.workFinished("completed", delegationId: "d1", callId: "c1", epoch: 1)
        XCTAssertTrue(rig.events.contains(.workFinished(keptWork, outcome: "completed")))
        XCTAssertTrue(rig.session.retainedWork.isEmpty)
        XCTAssertEqual(rig.session.phase, .live)
    }

    func testKeptWorkTheNewSessionDoesNotListIsEndedNotClaimedToRun() async {
        let rig = await Rig.live()
        rig.workStarted("d1", callId: "c1")
        rig.receive("session.ended", #""reason":"peer_lost","reconnectable":true,"retainedCallIds":["c1"]"#)
        rig.broker.replies = [Rig.ready(epoch: 2)]
        await rig.session.start()
        XCTAssertTrue(rig.events.contains(.workFinished(keptWork, outcome: .sessionEnded)))
        XCTAssertTrue(rig.session.retainedWork.isEmpty)
    }

    func testHangingUpOrARevocationEndsTheWorkTheBrokerKept() async {
        let hungUp = await rigWithKeptWork()
        hungUp.session.hangUp()
        XCTAssertTrue(hungUp.events.contains(.workFinished(keptWork, outcome: .sessionEnded)))
        XCTAssertTrue(hungUp.session.retainedWork.isEmpty)

        let revoked = await rigWithKeptWork()
        revoked.receive("session.ended", #""reason":"revoked","reconnectable":false"#, epoch: 2)
        XCTAssertTrue(revoked.events.contains(.workFinished(keptWork, outcome: .sessionEnded)))
        XCTAssertTrue(revoked.session.retainedWork.isEmpty)
    }

    func testKeptWorkIsStoppedByIdentityThroughTheLiveSession() async {
        let rig = await rigWithKeptWork()
        rig.session.stopRetainedWork(keptWork)
        XCTAssertEqual(rig.broker.sent.last?.control, .stop(.retainedWork(epoch: 1, callId: "c1")))
        XCTAssertEqual(rig.broker.sent.last?.epoch, 2, "the stop rides the new session; the target names the old epoch")
        rig.session.stopRetainedWork(LiveWork(delegationId: "d9", callId: "c9", tool: "ask_jarvis", epoch: 1))
        XCTAssertEqual(rig.broker.sent.count, 1, "work this device does not hold as kept is never named")
    }

    // MARK: A physical stop is the device's own receipt and nothing else

    /// The frame `jarvis.live.work.effect` the broker relays, shaped as the host builds it (`windows-live-effect.test.ts`):
    /// the call's own session, grant, original epoch, call and delegation, and for a stop the stop id as `receiptId`.
    private struct EffectFrame {
        var effect = "device_stopped"
        var receipt: String? = "stop-1"
        var delegation = "d1"
        var call = "c1"
        var epoch = 1
        var session = "js-1"
        var grant = "grant-1"

        @MainActor func deliver(to rig: Rig) {
            let receiptField = receipt.map { #","receiptId":"\#($0)""# } ?? ""
            rig.receive(
                "work.effect", #""delegationId":"\#(delegation)","callId":"\#(call)","effect":"\#(effect)"\#(receiptField)"#,
                epoch: epoch, session: session, grant: grant)
        }
    }

    private func effectEvents(_ rig: Rig) -> [LivePeerEvent] {
        rig.events.filter { if case .workEffect = $0 { true } else { false } }
    }

    func testAStopReceiptOfAStartThatAlreadySettledIsProvenOnceByTheDevicesOwnFrameAndByNothingElse() async {
        let rig = await Rig.live()
        let windows = LiveWork(delegationId: "d1", callId: "c1", tool: "control_windows", epoch: 1)
        rig.receive("work.started", #""delegationId":"d1","callId":"c1","tool":"control_windows""#)
        rig.session.stopWork(delegationId: "d1")
        rig.answerLastControl(
            #"{"status":"applied","stoppedCallIds":["c1"],"receipt":{"scope":"work","workTouched":true,"calls":[{"epoch":1,"callId":"c1","delegationId":"d1","tool":"control_windows","effect":"unconfirmed"}]}}"#)
        rig.workFinished("stopped", delegationId: "d1", callId: "c1")
        XCTAssertNil(rig.session.work["d1"], "the start has settled")
        XCTAssertNil(rig.session.deviceStopReceipt(of: windows), "an acknowledged stop and a finished call are not a stopped motion")
        XCTAssertTrue(effectEvents(rig).isEmpty)

        EffectFrame().deliver(to: rig)
        XCTAssertEqual(rig.session.deviceStopReceipt(of: windows), "stop-1", "the device's receipt, after the start had settled")
        XCTAssertEqual(effectEvents(rig), [.workEffect(windows, effect: "device_stopped", receiptId: "stop-1")])

        EffectFrame(receipt: "stop-2").deliver(to: rig)
        EffectFrame(effect: "device_not_stopped", receipt: nil).deliver(to: rig)
        XCTAssertEqual(rig.session.deviceStopReceipt(of: windows), "stop-1", "the first report is the only one")
        XCTAssertEqual(effectEvents(rig).count, 1)

        let before = rig.broker.sent.count
        rig.session.stopWork(delegationId: "d1")
        XCTAssertEqual(rig.broker.sent.count, before + 1, "Dan's own stop control stays available")
    }

    func testEvidenceThatIsNotTheCallsOwnStopReceiptIsRefusedAndCostsNeitherTheKeptLookupNorTheLaterRealReceipt() async {
        let rig = await rigWithKeptWork()
        let refused: [(String, EffectFrame)] = [
            ("another delegation under the same call id", EffectFrame(delegation: "d9")),
            ("a call this device never learned of", EffectFrame(delegation: "d9", call: "c9")),
            ("another conversation", EffectFrame(session: "js-2")),
            ("a grant that is not the call's", EffectFrame(grant: "grant-2")),
            ("the live epoch, where the call never started", EffectFrame(epoch: 2)),
            ("an epoch that has not come", EffectFrame(epoch: 3)),
            ("epoch zero", EffectFrame(epoch: 0)),
            ("a stop with no receipt", EffectFrame(receipt: nil)),
            ("a receipt that is not an id", EffectFrame(receipt: "bad id!")),
            ("a receipt id that is far too long", EffectFrame(receipt: String(repeating: "a", count: 129))),
            ("a start the broker never relays as an effect", EffectFrame(effect: "never_started")),
            ("an unconfirmed stop, which only a stop result carries", EffectFrame(effect: "unconfirmed")),
            ("an effect nobody defined", EffectFrame(effect: "device_unplugged")),
        ]
        for (why, frame) in refused {
            frame.deliver(to: rig)
            XCTAssertNil(rig.session.deviceStopReceipt(of: keptWork), why)
            XCTAssertTrue(effectEvents(rig).isEmpty, why)
            XCTAssertEqual(rig.session.retainedWork, [keptWork], why)
        }
        rig.session.stopRetainedWork(keptWork)
        XCTAssertEqual(rig.broker.sent.last?.control, .stop(.retainedWork(epoch: 1, callId: "c1")), "the lookup can still be stopped")

        EffectFrame(receipt: "stop-1").deliver(to: rig)
        XCTAssertEqual(rig.session.deviceStopReceipt(of: keptWork), "stop-1", "refused evidence did not use up the real one")
        EffectFrame(receipt: "stop-2").deliver(to: rig)
        XCTAssertEqual(effectEvents(rig), [.workEffect(keptWork, effect: "device_stopped", receiptId: "stop-1")])
        XCTAssertEqual(rig.session.retainedWork, [keptWork], "a stopped motion is not a finished lookup")
        rig.session.stopRetainedWork(keptWork)
        XCTAssertEqual(rig.broker.sent.count, 2, "and Dan's stop control is still there")

        // A grant the broker replaced: its frame is on the current grant, but the call was started under the old one.
        let replaced = await rigWithKeptWork(resumedUnder: "grant-2")
        EffectFrame(grant: "grant-2").deliver(to: replaced)
        EffectFrame(grant: "grant-1").deliver(to: replaced)
        XCTAssertNil(replaced.session.deviceStopReceipt(of: keptWork))
        XCTAssertTrue(effectEvents(replaced).isEmpty)
        XCTAssertEqual(replaced.session.retainedWork, [keptWork])
    }

    func testTheSameCallIdOnAnotherEpochIsAnotherCallWithItsOwnStopReceiptAndItsFinishDoesNotEndTheKeptLookup() async {
        let rig = await rigWithKeptWork()
        let later = LiveWork(delegationId: "d2", callId: "c1", tool: "ask_jarvis", epoch: 2)
        rig.workStarted("d2", callId: "c1", epoch: 2)
        rig.workStarted("d3", callId: "c1", epoch: 2)
        XCTAssertNil(rig.session.work["d3"], "a start repeated for a known call is not new work")
        rig.workFinished("completed", delegationId: "d2", callId: "c1", epoch: 2)
        XCTAssertEqual(rig.session.retainedWork, [keptWork], "a finish under epoch 2 is not the epoch-1 lookup's")

        EffectFrame(receipt: "stop-2", delegation: "d1", epoch: 2).deliver(to: rig)
        EffectFrame(receipt: "stop-2", delegation: "d2", epoch: 1).deliver(to: rig)
        XCTAssertNil(rig.session.deviceStopReceipt(of: later))
        XCTAssertNil(rig.session.deviceStopReceipt(of: keptWork))

        EffectFrame(receipt: "stop-2", delegation: "d2", epoch: 2).deliver(to: rig)
        XCTAssertEqual(rig.session.deviceStopReceipt(of: later), "stop-2", "the settled epoch-2 start has its own receipt")
        XCTAssertNil(rig.session.deviceStopReceipt(of: keptWork), "and it is not the kept lookup's")
        EffectFrame(receipt: "stop-1").deliver(to: rig)
        XCTAssertEqual(rig.session.deviceStopReceipt(of: keptWork), "stop-1")
        XCTAssertEqual(rig.session.deviceStopReceipt(of: later), "stop-2")
    }

    func testANotStoppedReportMayCarryNoReceiptAndLeavesNoStopProof() async {
        let rig = await rigWithKeptWork()
        EffectFrame(effect: "device_not_stopped", receipt: nil).deliver(to: rig)
        XCTAssertEqual(effectEvents(rig), [.workEffect(keptWork, effect: "device_not_stopped", receiptId: nil)])
        EffectFrame(receipt: "stop-1").deliver(to: rig)
        XCTAssertEqual(effectEvents(rig).count, 1, "the broker records one effect per call")
        XCTAssertNil(rig.session.deviceStopReceipt(of: keptWork))
        XCTAssertEqual(rig.session.retainedWork, [keptWork], "not stopped is not finished")
    }

    func testALostTransportARevocationOrAHangupIsNeverAStopReceiptAndLateEvidenceAfterThemIsRefused() async {
        let lost = await rigWithKeptWork()
        lost.session.transportLost()
        XCTAssertNil(lost.session.deviceStopReceipt(of: keptWork))
        XCTAssertEqual(lost.session.retainedWork, [keptWork], "the lookup is still the broker's to finish")
        EffectFrame().deliver(to: lost)
        XCTAssertNil(lost.session.deviceStopReceipt(of: keptWork))

        let revoked = await rigWithKeptWork()
        revoked.receive("session.ended", #""reason":"revoked","reconnectable":false"#, epoch: 2)
        EffectFrame().deliver(to: revoked)
        XCTAssertNil(revoked.session.deviceStopReceipt(of: keptWork))
        XCTAssertTrue(effectEvents(revoked).isEmpty)

        let hungUp = await rigWithKeptWork()
        hungUp.session.hangUp()
        EffectFrame().deliver(to: hungUp)
        XCTAssertNil(hungUp.session.deviceStopReceipt(of: keptWork))
        XCTAssertTrue(effectEvents(hungUp).isEmpty)
    }

    // MARK: Ending before the broker answers

    func testALateReplyForAnEndedCallLeavesTheKeptWorkOfTheNewerCallAlone() async {
        let rig = await Rig.live()
        rig.workStarted("d1", callId: "c1")
        rig.receive("session.ended", #""reason":"peer_lost","reconnectable":true,"retainedCallIds":["c1"]"#)
        rig.broker.holdsReplies = true
        let first = Task { await rig.session.start() }
        await rig.settle { rig.broker.waitingCount == 1 }
        rig.session.hangUp()
        let second = Task { await rig.session.start() }
        await rig.settle { rig.broker.waitingCount == 2 }

        rig.broker.reply(Rig.ready(epoch: 2))
        await first.value
        XCTAssertEqual(rig.broker.sent.map(\.control), [.hangup], "the ended call's session is still hung up")
        XCTAssertEqual(rig.session.phase, .connecting)
        XCTAssertEqual(rig.session.retainedWork, [keptWork], "the newer call's resume says what runs, not this late reply")
        XCTAssertFalse(rig.events.contains(.workFinished(keptWork, outcome: .sessionEnded)))

        rig.receive(
            "session.resumed",
            #""retained":[{"epoch":1,"callId":"c1","delegationId":"d1","tool":"ask_jarvis","state":"running"}]"#, epoch: 3)
        rig.broker.reply(Rig.ready(epoch: 3))
        await second.value
        XCTAssertEqual(rig.session.phase, .live)
        XCTAssertEqual(rig.session.retainedWork, [keptWork])
        rig.workFinished("completed", delegationId: "d1", callId: "c1", epoch: 1)
        XCTAssertTrue(rig.events.contains(.workFinished(keptWork, outcome: "completed")))
    }

    func testEndingRightAfterBeginFindsACallToEndBeforeTheOfferOrTheBrokerExists() async {
        let rig = Rig()
        rig.holdsOffers = true
        let started = rig.session.begin()
        XCTAssertEqual(rig.session.phase, .connecting, "begin must reach connecting before it returns, or End has nothing to end")
        XCTAssertTrue(rig.media.isOfferPending)
        XCTAssertFalse(rig.media.isMicrophoneEnabled, "the microphone stays held until the call is live")

        rig.session.hangUp()
        rig.session.hangUp()
        rig.media.releaseOffer()
        await started.value
        XCTAssertEqual(rig.session.phase, .ended)
        XCTAssertTrue(rig.media.isClosed, "the peer is released and nothing is left capturing")
        XCTAssertTrue(rig.broker.offers.isEmpty, "an offer finished after the end never reaches the broker")
        XCTAssertTrue(rig.broker.sent.isEmpty)
        XCTAssertEqual(rig.events, [
            .phase(.connecting), .phase(.ended), .ended(LiveEnd(reason: .hangup, reconnectable: false), handoff: nil),
        ])
    }

    func testAnEndedConnectingCallKeepsDansDraftAndALateReadyNeverTouchesTheNextCall() async throws {
        let rig = Rig()
        rig.broker.holdsReplies = true
        let first = rig.session.begin()
        XCTAssertEqual(rig.broker.waitingCount, 1, "begin reaches the broker before it returns")
        rig.session.setDraft("  call mum back  ")
        rig.session.hangUp()
        let offer = try XCTUnwrap(rig.lastOffer)
        XCTAssertEqual(rig.events.last, .ended(LiveEnd(reason: .hangup, reconnectable: false), handoff: offer))
        XCTAssertEqual(offer.handoff, VoiceTypedHandoff(draft: "call mum back", notice: nil), "the words are offered, as in ordinary Voice")
        XCTAssertNil(offer.conversationID, "no conversation had answered yet")
        XCTAssertEqual(rig.session.draft, "  call mum back  ", "and stay until Chat confirms")

        let second = rig.session.begin()
        XCTAssertEqual(rig.broker.waitingCount, 2)
        rig.session.setDraft("and buy milk")
        rig.session.confirmTypedHandoff(offer.id)
        XCTAssertEqual(rig.session.draft, "and buy milk", "a confirmation never takes the words Dan typed since")
        rig.broker.reply(Rig.ready(epoch: 4))
        await first.value
        XCTAssertEqual(rig.session.phase, .connecting, "the old call's reply is not the new call's")
        XCTAssertEqual(rig.broker.sent.map(\.control), [.hangup])
        XCTAssertEqual(rig.broker.sent.first?.epoch, 4)
        XCTAssertTrue(rig.medias[0].appliedAnswers.isEmpty)
        XCTAssertFalse(rig.medias[1].isClosed)
        XCTAssertFalse(rig.medias[1].isMicrophoneEnabled, "a late ready for an ended call never opens the next call's microphone")
        XCTAssertEqual(rig.session.draft, "and buy milk")

        rig.broker.reply(Rig.ready(epoch: 5))
        await second.value
        XCTAssertEqual(rig.session.phase, .live)
        XCTAssertTrue(rig.medias[1].isMicrophoneEnabled)
        XCTAssertEqual(rig.session.binding?.epoch, 5)
        XCTAssertEqual(rig.session.draft, "and buy milk")
    }

    func testALateRefusalForAnEndedCallDoesNotEndTheNextOne() async {
        let rig = Rig()
        rig.broker.holdsReplies = true
        let first = rig.session.begin()
        rig.session.hangUp()
        let second = rig.session.begin()
        rig.broker.reply(.denied(.revoked))
        await first.value
        XCTAssertEqual(rig.session.phase, .connecting)
        XCTAssertFalse(rig.events.contains(where: { if case .fellBack = $0 { true } else { false } }))

        rig.broker.reply(Rig.ready(epoch: 2))
        await second.value
        XCTAssertEqual(rig.session.phase, .live)
    }
}

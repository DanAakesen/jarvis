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

    // MARK: Being heard

    func testDanIsHeardOnlyOnceTheTransportIsUpAndHisMicrophoneGoesOut() async {
        let rig = await Rig.live()
        XCTAssertFalse(rig.session.canSendAudio, "ready and an applied answer are not a working microphone")
        rig.media.report { $0.connection(up: true) }
        XCTAssertFalse(rig.session.canSendAudio)
        rig.media.report { $0.read(FakeMedia.sentAudio(3)) }
        XCTAssertTrue(rig.session.canSendAudio)
        XCTAssertEqual(rig.events.last, .sendReadinessChanged)

        rig.media.report { $0.connection(up: false) }
        XCTAssertFalse(rig.session.canSendAudio)
        XCTAssertTrue(rig.session.sendReadiness.isDisconnected)
        rig.media.report { $0.connection(up: true) }
        rig.media.report { $0.read(FakeMedia.sentAudio(3)) }
        XCTAssertFalse(rig.session.canSendAudio, "audio must be seen going out again")
        rig.media.report { $0.read(FakeMedia.sentAudio(4)) }
        XCTAssertTrue(rig.session.canSendAudio)

        rig.session.setAudioInterrupted(true)
        rig.media.report { $0.awaitAudio() }
        rig.session.setAudioInterrupted(false)
        XCTAssertFalse(rig.session.canSendAudio, "the voice unit restarted and its audio is not seen yet")
        rig.media.report { $0.read(FakeMedia.sentAudio(4)) }
        rig.media.report { $0.read(FakeMedia.sentAudio(6)) }
        XCTAssertTrue(rig.session.canSendAudio)
    }

    func testAMutedCallNeedsOnlyTheTransportAndUnmutingNeedsTheMicrophone() async {
        let rig = await Rig.live()
        rig.session.setMuted(true)
        rig.media.report { $0.connection(up: true) }
        XCTAssertTrue(rig.session.canSendAudio)
        rig.session.setMuted(false)
        XCTAssertFalse(rig.session.canSendAudio)
        rig.media.report { $0.read(FakeMedia.sentAudio(1)) }
        XCTAssertFalse(rig.session.canSendAudio, "the first reading after unmuting only sets the mark")
        rig.media.report { $0.read(FakeMedia.sentAudio(2)) }
        XCTAssertTrue(rig.session.canSendAudio)
    }

    func testSilenceSentWhileTheMicrophoneWasHeldDoesNotProveItAfterwards() async {
        let rig = await Rig.live()
        rig.media.report { $0.connection(up: true) }
        rig.media.report { $0.read(FakeMedia.sentAudio(3)) }
        for hold in [rig.session.setMuted, rig.session.setMapsSpeaking] {
            hold(true)
            rig.media.report { $0.read(FakeMedia.sentAudio(500)) }
            XCTAssertTrue(rig.session.canSendAudio)
            hold(false)
            XCTAssertFalse(rig.session.canSendAudio)
            rig.media.report { $0.read(FakeMedia.sentAudio(500)) }
            XCTAssertFalse(rig.session.canSendAudio, "nothing has gone out since")
            rig.media.report { $0.read(FakeMedia.sentAudio(501)) }
            XCTAssertTrue(rig.session.canSendAudio)
        }
        rig.session.setMuted(true)
        rig.session.setMuted(false)
        await rig.audioDeadline.expire()
        XCTAssertEqual(rig.session.phase, .ended, "an unmute that never gets out is not waited for for ever")
    }

    func testAnInterruptionThatOutlivesItsCallDoesNotHoldTheNextOne() async {
        let rig = await Rig.live()
        rig.system.report(true)
        XCTAssertTrue(rig.session.isInterrupted)
        let first = rig.media
        rig.session.hangUp()
        rig.system.report(false)

        rig.broker.replies = [Rig.ready(epoch: 2)]
        await rig.session.start()
        XCTAssertEqual(rig.session.phase, .live)
        XCTAssertFalse(rig.session.isInterrupted)
        XCTAssertTrue(rig.media.isMicrophoneEnabled)
        rig.media.report { $0.connection(up: true) }
        rig.media.report { $0.read(FakeMedia.sentAudio(1)) }
        XCTAssertTrue(rig.session.canSendAudio)

        first.interruptionFollower?(true)
        XCTAssertFalse(rig.session.isInterrupted, "a late word from the ended call's media counts for nothing")
        XCTAssertTrue(rig.session.canSendAudio)
    }

    func testALetGoWhileTheCallIsStillBeingMadeIsNotMissed() async {
        let rig = Rig()
        rig.system.report(true)
        rig.holdsOffers = true
        rig.broker.replies = [Rig.ready()]
        let starting = rig.session.begin()
        await rig.settle { rig.medias.last?.isOfferPending == true }
        XCTAssertTrue(rig.session.isInterrupted)
        rig.system.report(false)
        rig.media.releaseOffer()
        await starting.value
        XCTAssertEqual(rig.session.phase, .live)
        XCTAssertFalse(rig.session.isInterrupted)
        XCTAssertTrue(rig.media.isMicrophoneEnabled)
    }

    func testAStartWhileTheSystemHoldsTheAudioStaysHeldUntilItLetsGo() async {
        let rig = Rig()
        rig.system.report(true)
        rig.broker.replies = [Rig.ready()]
        await rig.session.start()
        XCTAssertTrue(rig.session.isInterrupted)
        XCTAssertFalse(rig.media.isMicrophoneEnabled)
        rig.media.report { $0.connection(up: true) }
        rig.media.report { $0.read(FakeMedia.sentAudio(3)) }
        XCTAssertFalse(rig.session.canSendAudio)
        await rig.audioDeadline.expire()
        XCTAssertEqual(rig.session.phase, .live)

        rig.system.report(false)
        XCTAssertTrue(rig.media.isMicrophoneEnabled)
        XCTAssertFalse(rig.session.canSendAudio)
        rig.media.report { $0.read(FakeMedia.sentAudio(4)) }
        rig.media.report { $0.read(FakeMedia.sentAudio(5)) }
        XCTAssertTrue(rig.session.canSendAudio)
    }

    func testEndDuringStartupAndAReplacedMediaSayNothing() async {
        let rig = Rig()
        rig.holdsOffers = true
        let starting = rig.session.begin()
        await rig.settle { rig.medias.last?.isOfferPending == true }
        let first = rig.media
        rig.session.hangUp()
        first.releaseOffer()
        await starting.value
        first.report { $0.connection(up: true) }
        first.report { $0.read(FakeMedia.sentAudio(1)) }
        XCTAssertFalse(rig.session.canSendAudio)

        rig.holdsOffers = false
        rig.broker.replies = [Rig.ready(epoch: 2)]
        await rig.session.start()
        XCTAssertEqual(rig.session.phase, .live)
        XCTAssertFalse(rig.session.canSendAudio, "a new media starts unproven")
        let told = rig.events.count
        first.report { $0.awaitAudio() }
        first.report { $0.read(FakeMedia.sentAudio(9)) }
        XCTAssertEqual(rig.events.count, told)
        XCTAssertFalse(rig.session.canSendAudio)
    }

    func testACallThatNeverSendsIsEndedAsLostSoStartVoiceReturnsToIt() async {
        let rig = await Rig.live()
        rig.media.report { $0.connection(up: true) }
        rig.media.report { $0.read([LiveStatsRecord(type: "media-source", kind: "audio", numbers: ["totalSamplesDuration": 9])]) }
        XCTAssertFalse(rig.session.canSendAudio, "capture alone is not being heard")
        await rig.audioDeadline.expire()
        XCTAssertEqual(rig.session.phase, .ended)
        XCTAssertEqual(rig.events.last, .ended(LiveEnd(reason: .transportLost, reconnectable: true), handoff: nil))
        XCTAssertEqual(rig.session.resumableConversationID, "js-1")
        XCTAssertTrue(rig.media.isClosed)
    }

    func testTheWaitEndsOnceDanCanBeHeardAndHoldsForAnInterruptionOrADroppedConnection() async {
        let rig = await Rig.live()
        rig.media.report { $0.connection(up: true) }
        rig.media.report { $0.read(FakeMedia.sentAudio(1)) }
        await rig.audioDeadline.expire()
        XCTAssertEqual(rig.session.phase, .live)

        rig.media.report { $0.connection(up: false) }
        await rig.audioDeadline.expire()
        XCTAssertEqual(rig.session.phase, .live, "the peer connection recovers or fails on its own")
        rig.session.setAudioInterrupted(true)
        rig.media.report { $0.connection(up: true) }
        await rig.audioDeadline.expire()
        XCTAssertEqual(rig.session.phase, .live, "the system holds the microphone")

        rig.session.setAudioInterrupted(false)
        await rig.audioDeadline.expire()
        XCTAssertEqual(rig.session.phase, .ended, "a voice unit that never restarts is not waited for for ever")

        let muted = await Rig.live()
        muted.session.setMuted(true)
        muted.media.report { $0.connection(up: true) }
        await muted.audioDeadline.expire()
        XCTAssertEqual(muted.session.phase, .live)
        XCTAssertTrue(muted.session.canSendAudio)
    }

    // MARK: Returning after a drop

    private func handoffs(_ rig: Rig) -> [LiveTypedHandoffOffer] {
        rig.events.compactMap { event in
            switch event {
            case let .typedHandoff(offer): offer
            case let .ended(_, offer): offer
            default: nil
            }
        }
    }

    func testAReturnAsksForTheSameConversationKeepsMuteAndSettlesWhatTheEarlierGrantRan() async {
        let rig = await Rig.live()
        rig.workStarted("d1", callId: "c1")
        rig.lookupStarted()
        rig.session.setMuted(true)
        rig.session.transportLost()
        XCTAssertEqual(rig.session.resumableConversationID, "js-1")

        rig.broker.replies = [Rig.ready(grantId: "grant-2")]
        await rig.session.start()

        XCTAssertEqual(rig.broker.resumes, [nil, "js-1"])
        XCTAssertEqual(rig.session.phase, .live)
        XCTAssertTrue(rig.session.isMuted)
        XCTAssertFalse(rig.media.microphoneCalls.contains(true))
        XCTAssertTrue(rig.session.retainedWork.isEmpty, "the earlier grant's runs ended with its channel")
        XCTAssertTrue(rig.events.contains { if case let .workFinished(work, outcome) = $0 { work.callId == "c1" && outcome == .sessionEnded } else { false } })
        XCTAssertEqual(rig.session.outcomeUnknownLookups.map(\.callId), ["typed_m-7"])
        rig.workStarted("d2", callId: "c2")
        XCTAssertTrue(rig.session.work.isEmpty, "a frame of the earlier grant is not this call's")
    }

    func testAReturnThatDoesNotGetThroughKeepsTheConversationForTheNextStart() async {
        let rig = await Rig.live()
        rig.session.setDraft("keep these words")
        rig.session.transportLost()

        for outcome: LiveConnectOutcome in [.fallback(.transportLost), .denied("busy")] {
            rig.broker.replies = [outcome]
            await rig.session.start()
            XCTAssertEqual(rig.session.phase, .ended)
            XCTAssertEqual(rig.session.resumableConversationID, "js-1")
        }
        XCTAssertEqual(rig.broker.resumes, [nil, "js-1", "js-1"])
        XCTAssertEqual(rig.broker.drops, 1, "a refused return lets the channel go without End, so the host keeps it")
        XCTAssertTrue(handoffs(rig).isEmpty)
        XCTAssertFalse(rig.events.contains { if case .fellBack = $0 { true } else { false } })
        XCTAssertEqual(rig.session.draft, "keep these words")

        rig.session.abandonResumption()
        XCTAssertEqual(handoffs(rig).map(\.conversationID), ["js-1"])
    }

    func testAReturnTheHostCannotGrantOffersTheWordsOnceAndTheNextStartStillAsksToReturnUntilDansEnd() async throws {
        let rig = await Rig.live()
        rig.session.setDraft("keep these words")
        rig.session.transportLost()
        rig.broker.replies = [.denied(.conversationUnavailable)]
        await rig.session.start()

        XCTAssertEqual(rig.session.phase, .ended)
        XCTAssertNil(rig.session.resumableConversationID)
        XCTAssertEqual(rig.session.continuableConversationID, "js-1")
        XCTAssertEqual(handoffs(rig).map(\.conversationID), ["js-1"])
        XCTAssertEqual(rig.broker.offers.count, 2, "nothing starts by itself")
        rig.session.confirmTypedHandoff(try XCTUnwrap(handoffs(rig).first).id)

        // This broker cannot check for other calls, so another start must not be a new call.
        rig.broker.replies = [.denied(.conversationUnavailable)]
        await rig.session.start()
        XCTAssertEqual(rig.broker.resumes, [nil, "js-1", "js-1"])

        rig.session.abandonResumption()
        rig.broker.replies = [Rig.ready(session: "js-2", grantId: "grant-2")]
        await rig.session.start()
        XCTAssertEqual(rig.broker.resumes, [nil, "js-1", "js-1", nil])
        XCTAssertEqual(handoffs(rig).count, 1)
    }

    func testDansEndWhileAReturnIsPendingEndsItAndALateReadyIsHungUp() async {
        let rig = await Rig.live()
        rig.session.setDraft("words")
        rig.session.transportLost()
        rig.broker.holdsReplies = true
        let back = Task { await rig.session.start() }
        await rig.settle { rig.broker.waitingCount == 1 }

        rig.session.hangUp()
        XCTAssertNil(rig.session.resumableConversationID)
        XCTAssertEqual(handoffs(rig).count, 1)

        rig.broker.reply(Rig.ready(grantId: "grant-2"))
        await back.value
        XCTAssertEqual(rig.broker.sent.map(\.control), [.hangup])
        XCTAssertEqual(rig.broker.sent.first?.grantId, "grant-2")
        XCTAssertEqual(rig.session.phase, .ended)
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

    // MARK: Hangup

    func testAHangupSilencesTheCallAtOnceButKeepsThePeerUntilTheHostHasHeardIt() async {
        let rig = await Rig.live()
        rig.broker.holdsHangups = true
        var released = 0
        rig.session.hangUp(whenPeerReleased: { released += 1 })

        XCTAssertEqual(rig.session.phase, .ended)
        XCTAssertEqual(rig.broker.sent.map(\.control), [.hangup])
        XCTAssertFalse(rig.media.isMicrophoneEnabled)
        XCTAssertFalse(rig.media.isPlaybackEnabled)
        XCTAssertTrue(rig.media.isAudioReleased)
        XCTAssertFalse(rig.media.isClosed, "the host has not heard the hangup yet")
        XCTAssertEqual(released, 0)

        rig.broker.settleHangups()
        rig.broker.settleHangups()
        XCTAssertTrue(rig.media.isClosed)
        XCTAssertEqual(released, 1, "released once, however many times the broker settles")
    }

    func testTranscriptTextIsReportedOnlyWhileTheCallIsLive() async {
        let event = Data(#"{"type":"session.output_transcript.delta","delta":"Hello"}"#.utf8)
        let rig = await Rig.live()
        rig.session.receiveProviderEvent(event)
        rig.session.receiveProviderEvent(Data(#"{"type":"session.delegation.created"}"#.utf8))
        rig.session.hangUp()
        rig.session.receiveProviderEvent(event)
        XCTAssertEqual(
            rig.events.filter { if case .transcript = $0 { true } else { false } },
            [.transcript(LiveTranscriptFragment(speaker: .jarvis, delta: "Hello"))])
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
        let rig = await Rig.live(video: true, offerVideo: true, declaring: .camera)
        XCTAssertTrue(rig.session.videoNegotiated)
        rig.session.stopShare(.camera)
        rig.session.startShare(.camera)
        XCTAssertEqual(rig.broker.sent.map(\.control), [.share(.camera, started: false), .share(.camera, started: true)])
        XCTAssertNil(rig.media.attached)
        rig.answerLastControl(#"{"status":"applied","stoppedCallIds":[]}"#)
        XCTAssertEqual(rig.media.attached, .camera)
        XCTAssertEqual(rig.session.activeShare, .camera)
    }

    func testAShareWithoutNegotiatedVideoIsRefusedAndNeverAttached() async {
        let rig = await Rig.live(video: false, offerVideo: true, declaring: .screen)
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
        let rig = await Rig.live(video: true, offerVideo: true, declaring: .screen)
        rig.workStarted("d_shared", callId: "c_shared")
        rig.workStarted("d_watch", callId: "c_watch")
        XCTAssertEqual(rig.media.attached, .screen)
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
        let rig = await Rig.live(video: true, offerVideo: true, declaring: .camera)
        rig.receive("share.revoke", #""source":"screen","reason":"revoked""#)
        XCTAssertEqual(rig.media.attached, .camera)
    }

    func testARevocationThatBeatsTheBrokersApprovalMeansTheVideoIsNeverAttached() async {
        let rig = await Rig.live(video: true, offerVideo: true, declaring: .camera)
        rig.session.stopShare(.camera)
        rig.session.startShare(.camera)
        let request = rig.broker.sent.last!
        rig.receive("share.revoke", #""source":"camera","reason":"revoked""#)
        rig.receive("control.result", #""for":"jarvis.live.share","requestId":"\#(request.requestId!)","result":{"status":"applied","stoppedCallIds":[]}"#)
        XCTAssertNil(rig.media.attached)
        XCTAssertNil(rig.session.activeShare)
    }

    func testACaptureThatFailsWhileAttachingLeavesNoShareBehind() async {
        let rig = await Rig.live(video: true, offerVideo: true, declaring: .camera)
        rig.session.stopShare(.camera)
        // What the native adapter does for a camera it cannot open: it reports the failure from inside the attach.
        rig.media.onAttach = { [unowned rig] source in rig.session.stopShare(source) }
        rig.session.startShare(.camera)
        rig.answerLastControl(#"{"status":"applied","stoppedCallIds":[]}"#)

        XCTAssertNil(rig.session.activeShare)
        XCTAssertNil(rig.media.attached)
        XCTAssertEqual(rig.broker.sent.last?.control, .share(.camera, started: false))
        XCTAssertEqual(rig.events.last, .releaseShare(.camera))
        XCTAssertEqual(rig.session.phase, .live)
    }

    // MARK: Declared share

    func testADeclaredCameraIsOnTheOfferAndSendingFromReadyWithoutAFrameFromThePhone() async {
        let rig = await Rig.live(video: true, offerVideo: true, declaring: .camera)
        XCTAssertEqual(rig.broker.shares, [.camera] as [LiveShareSource?])
        XCTAssertEqual(rig.session.phase, .live)
        XCTAssertEqual(rig.session.activeShare, .camera)
        XCTAssertEqual(rig.media.attached, .camera, "the track is on the sender the moment the call is live")
        XCTAssertEqual(rig.media.attaches, [.camera])
        XCTAssertTrue(rig.broker.sent.isEmpty, "the host starts a declared share at ready: nothing is asked of it")
    }

    func testAShareStoppedBeforeReadyIsNeverAttachedWhenTheLivePhaseStopsIt() async {
        let rig = Rig()
        rig.broker.holdsReplies = true
        let started = Task { await rig.session.start(offerVideo: true, declaring: .camera) }
        await rig.settle(until: { rig.broker.waitingCount == 1 })
        rig.session.stopShare(.camera)
        // What the app does: a share it no longer shows as on is stopped from inside the live phase's callback.
        rig.react = { [unowned rig] event in
            if event == .phase(.live) { rig.session.stopShare(.camera) }
        }
        rig.broker.reply(Rig.ready(video: true))
        await started.value

        XCTAssertEqual(rig.session.phase, .live)
        XCTAssertNil(rig.session.activeShare)
        XCTAssertEqual(rig.media.attaches, [], "a camera attached now would have nothing left to detach it")
        XCTAssertEqual(rig.broker.sent.map(\.control), [.share(.camera, started: false)])
    }

    func testStoppingStopsCaptureAtOnceAndStartingAgainInTheSameEpochAsksTheHost() async {
        let rig = await Rig.live(epoch: 3, video: true, offerVideo: true, declaring: .camera)
        rig.session.stopShare(.camera)
        XCTAssertNil(rig.media.attached)
        XCTAssertNil(rig.session.activeShare)
        XCTAssertEqual(rig.broker.sent.map(\.control), [.share(.camera, started: false)])
        XCTAssertEqual(rig.session.phase, .live)

        rig.session.startShare(.camera)
        XCTAssertEqual(rig.broker.sent.last?.control, .share(.camera, started: true))
        XCTAssertEqual(rig.broker.sent.last?.epoch, 3, "a resume is for the epoch the share was declared in")
        XCTAssertNil(rig.media.attached, "the camera comes back only when the host applies it")
        rig.answerLastControl(#"{"status":"applied","stoppedCallIds":[]}"#, epoch: 3)
        XCTAssertEqual(rig.media.attached, .camera)
        XCTAssertEqual(rig.session.activeShare, .camera)
    }

    func testAWithdrawnCameraStaysOffUntilANewOfferDeclaresItAgain() async {
        let rig = await Rig.live(video: true, offerVideo: true, declaring: .camera)
        rig.receive("share.revoke", #""source":"camera","reason":"revoked""#)
        XCTAssertNil(rig.media.attached)
        XCTAssertEqual(rig.broker.sent.map(\.control), [.share(.camera, started: false)], "the ack, so the host keeps the call")
        XCTAssertEqual(rig.session.withdrawnShares, [.camera])

        rig.session.startShare(.camera)
        XCTAssertEqual(rig.broker.sent.count, 1, "a start the host would refuse is not sent")
        XCTAssertEqual(rig.events.last, .shareRefused(.camera, .videoNotPermitted))
        XCTAssertNil(rig.media.attached)
        XCTAssertEqual(rig.session.phase, .live)

        rig.session.hangUp()
        rig.broker.replies = [Rig.ready(epoch: 2, video: true)]
        await rig.session.start(offerVideo: true, declaring: .camera)
        XCTAssertEqual(rig.broker.shares, [.camera, .camera] as [LiveShareSource?])
        XCTAssertTrue(rig.session.withdrawnShares.isEmpty)
        XCTAssertEqual(rig.media.attached, .camera)
    }

    func testACallSharesOnlyTheSourceItsOfferDeclaredAndNeverSwapsItForTheOther() async {
        let rig = await Rig.live(video: true, offerVideo: true, declaring: .screen)
        XCTAssertEqual(rig.broker.shares, [.screen] as [LiveShareSource?])
        XCTAssertEqual(rig.session.declaredShare, .screen)
        XCTAssertEqual(rig.media.attached, .screen)

        rig.session.startShare(.camera)
        XCTAssertEqual(rig.events.last, .shareRefused(.camera, .videoNotPermitted))
        XCTAssertTrue(rig.broker.sent.isEmpty, "a source the offer did not declare is never asked of the host")
        XCTAssertEqual(rig.media.attached, .screen, "the declared share is untouched")

        rig.session.stopShare(.screen)
        rig.session.startShare(.camera)
        XCTAssertEqual(rig.broker.sent.map(\.control), [.share(.screen, started: false)])
        XCTAssertNil(rig.media.attached)

        let audioOnly = await Rig.live(video: false)
        audioOnly.session.startShare(.camera)
        audioOnly.session.startShare(.screen)
        XCTAssertTrue(audioOnly.broker.sent.isEmpty, "an audio-only call has nothing declared to start")
        XCTAssertEqual(audioOnly.events.suffix(2), [.shareRefused(.camera, .videoNotPermitted), .shareRefused(.screen, .videoNotPermitted)])
    }

    func testAWithdrawnScreenStaysOffUntilANewOfferDeclaresItAgain() async {
        let rig = await Rig.live(video: true, offerVideo: true, declaring: .screen)
        rig.receive("share.revoke", #""source":"screen","reason":"revoked""#)
        XCTAssertNil(rig.media.attached)
        XCTAssertEqual(rig.broker.sent.map(\.control), [.share(.screen, started: false)])

        rig.session.startShare(.screen)
        XCTAssertEqual(rig.broker.sent.count, 1, "a start the host would refuse is not sent")
        XCTAssertEqual(rig.events.last, .shareRefused(.screen, .videoNotPermitted))

        rig.session.hangUp()
        rig.broker.replies = [Rig.ready(epoch: 2, video: true)]
        await rig.session.start(offerVideo: true, declaring: .screen)
        XCTAssertEqual(rig.broker.shares, [.screen, .screen] as [LiveShareSource?])
        XCTAssertEqual(rig.media.attached, .screen)
    }

    func testAHostThatDoesNotTakeTheDeclarationGetsAnAudioOnlyOfferAndNoCapture() async {
        let rig = Rig()
        rig.broker.replies = [.denied(.videoNotPermitted), Rig.ready()]
        await rig.session.start(offerVideo: true, declaring: .camera)
        XCTAssertEqual(rig.broker.shares, [.camera, nil])
        XCTAssertEqual(rig.session.phase, .live)
        XCTAssertNil(rig.session.activeShare)
        XCTAssertNil(rig.media.attached)
        XCTAssertEqual(rig.events.filter { $0 == .shareRefused(.camera, .videoNotPermitted) }.count, 1)

        let noVideo = await Rig.live(video: false, offerVideo: true, declaring: .camera)
        XCTAssertNil(noVideo.media.attached, "an answer without video is not a share")
        XCTAssertTrue(noVideo.events.contains(.shareRefused(.camera, .videoNotNegotiated)))
    }

    func testEndingACallWithTheCameraOnStopsCaptureAtOnceAndLetsGoOfThePeerWhenTheHostHasHeardIt() async {
        let rig = await Rig.live(video: true, offerVideo: true, declaring: .camera)
        rig.broker.holdsHangups = true
        rig.session.hangUp()
        XCTAssertNil(rig.media.attached, "capture stops before the host has answered")
        XCTAssertNil(rig.session.activeShare)
        XCTAssertEqual(rig.session.phase, .ended)
        XCTAssertTrue(rig.events.contains(.releaseShare(.camera)))
        XCTAssertFalse(rig.media.isClosed)
        rig.broker.settleHangups()
        XCTAssertTrue(rig.media.isClosed)
    }

    // MARK: Reserved video

    private static let applied = #"{"status":"applied","stoppedCallIds":[]}"#

    func testAReservedCallAttachesNothingAndStartsEitherSourceOnlyWhenDanAsksWhileALookupGoesOn() async {
        let rig = await Rig.live(video: true, offerVideo: true, reserving: true)
        XCTAssertEqual(rig.broker.shares, [nil] as [LiveShareSource?], "a reservation names no source")
        XCTAssertEqual(rig.broker.reserves, [true])
        XCTAssertEqual(rig.session.phase, .live)
        XCTAssertNil(rig.media.attached)
        XCTAssertTrue(rig.broker.sent.isEmpty, "nothing is asked of the host before Dan chooses")
        XCTAssertTrue(rig.session.canStartShare(.camera))
        XCTAssertTrue(rig.session.canStartShare(.screen))
        rig.workStarted("d_watch", callId: "c_watch")

        rig.session.startShare(.screen)
        XCTAssertEqual(rig.broker.sent.map(\.control), [.share(.screen, started: true)], "the host is told before a track goes on the sender")
        XCTAssertNil(rig.media.attached)
        rig.answerLastControl(Self.applied)
        XCTAssertEqual(rig.media.attached, .screen)
        XCTAssertEqual(rig.session.activeShare, .screen)
        XCTAssertEqual(rig.session.phase, .live)
        XCTAssertTrue(rig.media.isMicrophoneEnabled)
        XCTAssertEqual(Array(rig.session.work.keys), ["d_watch"])
    }

    func testSwitchingStopsTheFirstSourceBeforeAskingForTheSecondSoTheHostNeverSeesTwo() async {
        let rig = await Rig.live(video: true, offerVideo: true, reserving: true)
        rig.workStarted("d_watch", callId: "c_watch")
        rig.session.startShare(.camera)
        rig.answerLastControl(Self.applied)
        XCTAssertEqual(rig.media.attached, .camera)

        rig.session.startShare(.screen)
        XCTAssertNil(rig.media.attached, "the camera leaves the sender before the screen is asked for")
        XCTAssertNil(rig.session.activeShare)
        XCTAssertEqual(
            rig.broker.sent.map(\.control),
            [.share(.camera, started: true), .share(.camera, started: false), .share(.screen, started: true)])
        XCTAssertTrue(rig.events.contains(.releaseShare(.camera)), "the camera's owner is told to stop capturing")
        rig.answerLastControl(Self.applied)
        XCTAssertEqual(rig.media.attached, .screen)
        XCTAssertEqual(rig.session.activeShare, .screen)

        rig.session.startShare(.camera)
        XCTAssertEqual(
            rig.broker.sent.suffix(2).map(\.control), [.share(.screen, started: false), .share(.camera, started: true)])
        rig.answerLastControl(Self.applied)
        XCTAssertEqual(rig.media.attached, .camera)
        XCTAssertEqual(rig.session.phase, .live)
        XCTAssertTrue(rig.media.isMicrophoneEnabled)
        XCTAssertEqual(Array(rig.session.work.keys), ["d_watch"], "a lookup runs through every switch")
    }

    func testAnAnswerThatArrivesAfterDanSwitchedAwayAttachesNothing() async {
        let rig = await Rig.live(video: true, offerVideo: true, reserving: true)
        rig.session.startShare(.camera)
        let late = rig.broker.sent.count - 1
        rig.session.startShare(.screen)
        rig.answerLastControl(Self.applied, controlAt: late)
        XCTAssertNil(rig.media.attached, "the camera was given up before the host answered")
        XCTAssertNil(rig.session.activeShare)
        rig.answerLastControl(Self.applied)
        XCTAssertEqual(rig.media.attached, .screen)
    }

    func testStoppingAReservedShareDetachesAtOnceKeepsTheCallAndEitherSourceCanStartAgain() async {
        let rig = await Rig.live(video: true, offerVideo: true, reserving: true)
        rig.workStarted("d_watch", callId: "c_watch")
        rig.session.startShare(.screen)
        rig.answerLastControl(Self.applied)
        rig.session.stopShare(.screen)
        XCTAssertNil(rig.media.attached)
        XCTAssertNil(rig.session.activeShare)
        XCTAssertEqual(rig.broker.sent.last?.control, .share(.screen, started: false))
        XCTAssertEqual(rig.events.last, .releaseShare(.screen))
        XCTAssertEqual(rig.session.phase, .live)
        XCTAssertTrue(rig.media.isMicrophoneEnabled)
        XCTAssertTrue(rig.media.isPlaybackEnabled)
        XCTAssertFalse(rig.media.isClosed)
        XCTAssertEqual(Array(rig.session.work.keys), ["d_watch"])
        XCTAssertTrue(rig.session.canStartShare(.camera))
        XCTAssertTrue(rig.session.canStartShare(.screen))

        rig.session.startShare(.camera)
        rig.answerLastControl(Self.applied)
        XCTAssertEqual(rig.media.attached, .camera)
        XCTAssertEqual(rig.broker.reserves, [true], "no new offer and no new call: the same epoch carries the restart")
    }

    func testAReservedStartTheHostRefusesIsReportedOnceAndNeverRestartedOrSwappedForTheOtherSource() async {
        let rig = await Rig.live(video: true, offerVideo: true, reserving: true)
        rig.session.startShare(.camera)
        rig.answerLastControl(#"{"status":"rejected","reason":"video_not_negotiated"}"#)
        XCTAssertEqual(rig.events.filter { $0 == .shareRefused(.camera, .videoNotNegotiated) }.count, 1)
        XCTAssertNil(rig.media.attached)
        XCTAssertNil(rig.session.activeShare)
        XCTAssertEqual(rig.broker.sent.map(\.control), [.share(.camera, started: true)], "nothing is retried and the screen is not tried instead")
        XCTAssertEqual(rig.session.phase, .live)
        XCTAssertEqual(rig.broker.offers.count, 1, "no new offer: the call is not restarted")
    }

    func testARefusedStartArrivesAsAWithdrawalFirstAndItsLateResultChangesNothing() async {
        // The host writes `share.revoke` before it answers a start it refuses, so the withdrawal settles the request and the
        // result that follows is an answer to nothing this call still waits for.
        let rig = await Rig.live(video: true, offerVideo: true, reserving: true)
        rig.session.startShare(.camera)
        let started = rig.broker.sent.count - 1
        rig.receive("share.revoke", #""source":"camera","reason":"video_not_permitted""#)
        rig.answerLastControl(#"{"status":"rejected","reason":"video_not_permitted"}"#, controlAt: started)
        XCTAssertEqual(rig.events.filter { $0 == .releaseShare(.camera) }.count, 1)
        XCTAssertFalse(rig.events.contains(.shareRefused(.camera, .videoNotPermitted)), "one notice, not two")
        XCTAssertEqual(rig.session.withdrawnShares, [.camera])
        XCTAssertNil(rig.media.attached)
        XCTAssertNil(rig.session.activeShare)
        XCTAssertEqual(rig.broker.sent.map(\.control), [.share(.camera, started: true), .share(.camera, started: false)])
        XCTAssertEqual(rig.session.phase, .live)
        XCTAssertEqual(rig.broker.offers.count, 1, "no new offer: the call is not restarted")
        XCTAssertTrue(rig.session.canStartShare(.screen), "the other source is not tried in its place and stays Dan's to choose")
    }

    func testARevokedSourceOnAReservedCallStaysOffWhileTheOtherCanStillStart() async {
        let rig = await Rig.live(video: true, offerVideo: true, reserving: true)
        rig.session.startShare(.camera)
        rig.answerLastControl(Self.applied)
        rig.receive("share.revoke", #""source":"camera","reason":"revoked""#)
        XCTAssertNil(rig.media.attached)
        XCTAssertEqual(rig.session.withdrawnShares, [.camera])
        XCTAssertFalse(rig.session.canStartShare(.camera))
        XCTAssertTrue(rig.session.canStartShare(.screen))
        rig.session.startShare(.camera)
        XCTAssertEqual(rig.events.last, .shareRefused(.camera, .videoNotPermitted), "a withdrawn source is not asked for again")

        rig.session.startShare(.screen)
        rig.answerLastControl(Self.applied)
        XCTAssertEqual(rig.media.attached, .screen)
        XCTAssertEqual(rig.session.phase, .live)
    }

    func testACallWhoseOfferHadNoVideoSectionNeverGainsOne() async {
        // Dan chose Off, the host answered audio only, or the host kept no reservation: nothing can be started mid-call.
        let off = await Rig.live(video: false)
        let audioOnly = await Rig.live(video: false, offerVideo: true, reserving: true)
        let declared = await Rig.live(video: true, offerVideo: true, declaring: .camera)
        for rig in [off, audioOnly] {
            XCTAssertFalse(rig.session.canStartShare(.camera))
            XCTAssertFalse(rig.session.canStartShare(.screen))
            rig.session.startShare(.screen)
            XCTAssertEqual(rig.events.last, .shareRefused(.screen, .videoNotPermitted))
            XCTAssertTrue(rig.broker.sent.isEmpty)
            XCTAssertNil(rig.media.attached)
        }
        XCTAssertTrue(declared.session.canStartShare(.camera))
        XCTAssertFalse(declared.session.canStartShare(.screen), "a declared share is not a reservation")
    }

    func testAHostThatDeniesAReservationGetsAnAudioOnlyOfferWithoutOneAndDanIsNotToldOfAShareHeNeverAsked() async {
        let rig = Rig()
        rig.broker.replies = [.denied(.videoNotPermitted), Rig.ready()]
        await rig.session.start(offerVideo: true, reserving: true)
        XCTAssertEqual(rig.broker.reserves, [true, false])
        XCTAssertEqual(rig.broker.shares, [nil, nil] as [LiveShareSource?])
        XCTAssertEqual(rig.session.phase, .live)
        XCTAssertFalse(rig.session.videoNegotiated)
        XCTAssertFalse(rig.session.canStartShare(.camera))
        XCTAssertFalse(rig.events.contains(.shareRefused(.camera, .videoNotPermitted)))
        XCTAssertFalse(rig.events.contains(.shareRefused(.screen, .videoNotPermitted)))
    }

    // MARK: Video state

    /// Follows a rig the way the app model does: the session's events in order, then what the session is sending, and, for
    /// the camera, what its statistics said last.
    @MainActor
    private struct VideoView {
        var state = LiveVideoState()
        private var seen = 0

        mutating func update(_ rig: Rig) {
            rig.events.dropFirst(seen).forEach { state.apply($0) }
            seen = rig.events.count
            state.sending(rig.session.activeShare)
            if rig.session.activeShare == .camera { state.flow(rig.session.cameraFlow) }
        }
    }

    private func sample(_ frames: Int, _ bytes: Int) -> LiveVideoFlowSample {
        LiveVideoFlowSample(captured: frames, encoded: frames, sentBytes: bytes)
    }

    /// Two readings two seconds apart in which the camera's frames are captured, encoded and sent: the picture is leaving.
    private func showPicture(_ rig: Rig, from start: ContinuousClock.Instant) async {
        rig.media.flowSamples = [sample(10, 1_000), sample(40, 9_000)]
        await rig.session.checkCameraFlow(now: start)
        await rig.session.checkCameraFlow(now: start.advanced(by: .seconds(2)))
    }

    func testAShareIsOnOnlyWhenTheHostApprovedItAndEndedByTheHostWhenItIsWithdrawn() async {
        let rig = await Rig.live(video: true, offerVideo: true, declaring: .camera)
        var view = VideoView()
        rig.session.stopShare(.camera)
        view.update(rig)
        view.state.requested(.camera)
        XCTAssertEqual(view.state.camera, .preparing)
        view.state.asked(.camera)
        rig.session.startShare(.camera)
        view.update(rig)
        XCTAssertEqual(view.state.camera, .starting)

        rig.answerLastControl(#"{"status":"applied","stoppedCallIds":[]}"#)
        view.update(rig)
        XCTAssertEqual(view.state.camera, .starting, "approved by the host is not yet a picture leaving the phone")

        await showPicture(rig, from: .now)
        view.update(rig)
        XCTAssertEqual(view.state.camera, .on)

        rig.receive("share.revoke", #""source":"camera","reason":"revoked""#)
        view.update(rig)
        XCTAssertEqual(view.state.camera, .problem(.endedByHost))
        XCTAssertNil(view.state.busySource)
    }

    func testTheCameraIsOnOnlyWhileItsPictureLeavesThePhoneAndAStoppedStageIsNamed() {
        var state = LiveVideoState()
        state.requested(.camera)
        state.asked(.camera)
        state.sending(.camera)
        XCTAssertEqual(state.camera, .starting)
        state.flow(.checking)
        XCTAssertEqual(state.camera, .starting)
        state.flow(.flowing)
        XCTAssertEqual(state.camera, .on)

        // The picture stops: the row says so, Dan can still stop the camera, and it is on again if the picture returns.
        state.flow(.fault(.notSent))
        XCTAssertEqual(state.camera, .noPicture(.notSent))
        XCTAssertEqual(state.busySource, .camera)
        state.flow(.checking)
        XCTAssertEqual(state.camera, .noPicture(.notSent))
        state.flow(.flowing)
        XCTAssertEqual(state.camera, .on)

        state.flow(.fault(.noCapture))
        state.sending(nil)
        XCTAssertEqual(state.camera, .problem(.endedByHost))

        // A screen the host approved is on at once: a screen that is not changing legitimately sends nothing.
        state.requested(.screen)
        state.asked(.screen)
        state.sending(.screen)
        XCTAssertEqual(state.screen, .on)
    }

    func testSwitchingKeepsARunningSourceShownUntilItIsStoppedAndClearsOneThatWasNot() {
        var state = LiveVideoState()
        state.requested(.camera)
        state.asked(.camera)
        state.sending(.camera)
        state.flow(.flowing)
        XCTAssertEqual(state.camera, .on)

        // Dan picks the screen: the camera keeps sending until the screen can take over, so a screen that cannot get ready
        // costs him nothing.
        state.requested(.screen)
        XCTAssertEqual(state.camera, .on)
        XCTAssertEqual(state.screen, .preparing)
        state.stopped(.camera)
        XCTAssertEqual(state.camera, .off)

        // A source that ended with a problem is not running, so choosing the other one clears its message.
        var failed = LiveVideoState()
        failed.requested(.camera)
        failed.blocked(.camera, .permissionDenied)
        XCTAssertEqual(failed.camera, .problem(.permissionDenied))
        failed.requested(.screen)
        XCTAssertEqual(failed.camera, .off)
    }

    func testTheCameraPictureIsReadFromTheStatisticsAndOnlyBlamesAStageThatHasStopped() {
        // Audio and other streams never count, a stream the report lacks says nothing, and several video streams add up.
        let records = [
            LiveStatsRecord(type: "media-source", kind: "video", numbers: ["frames": 120]),
            LiveStatsRecord(type: "media-source", kind: "audio", numbers: ["frames": 7]),
            LiveStatsRecord(type: "outbound-rtp", kind: "video", numbers: ["framesEncoded": 100, "bytesSent": 4_000]),
            LiveStatsRecord(type: "outbound-rtp", kind: "video", numbers: ["framesEncoded": 20, "bytesSent": 500]),
            LiveStatsRecord(type: "outbound-rtp", kind: "audio", numbers: ["bytesSent": 99_999]),
            LiveStatsRecord(type: "candidate-pair", numbers: ["bytesSent": 123_456]),
        ]
        XCTAssertEqual(LiveVideoFlowSample(records), LiveVideoFlowSample(captured: 120, encoded: 120, sentBytes: 4_500))
        XCTAssertEqual(LiveVideoFlowSample([]), LiveVideoFlowSample())

        let start = ContinuousClock.now
        func at(_ seconds: Int) -> ContinuousClock.Instant { start.advanced(by: .seconds(seconds)) }

        // Moving at every stage: the first reading is the baseline, the next one is the evidence.
        var watch = LiveVideoFlowWatch(window: .seconds(6))
        XCTAssertEqual(watch.observe(sample(0, 0), now: at(0)), .checking)
        XCTAssertEqual(watch.observe(sample(30, 4_000), now: at(2)), .flowing)
        XCTAssertEqual(watch.observe(sample(60, 8_000), now: at(4)), .flowing)

        // It then stops at the camera: nothing says so before the window has passed, and the camera is named after.
        XCTAssertEqual(watch.observe(sample(60, 8_000), now: at(8)), .flowing)
        XCTAssertEqual(watch.observe(sample(60, 8_000), now: at(11)), .fault(.noCapture))
        // A counter that starts over is not a picture.
        XCTAssertEqual(watch.observe(sample(3, 100), now: at(13)), .fault(.noCapture))
        XCTAssertEqual(watch.observe(sample(33, 4_100), now: at(15)), .flowing)

        // The camera hands frames over and the encoder produces none: the video was never taken into the call.
        var unencoded = LiveVideoFlowWatch(window: .seconds(6))
        for second in stride(from: 0, through: 10, by: 2) {
            let verdict = unencoded.observe(
                LiveVideoFlowSample(captured: second * 15, encoded: 0, sentBytes: 0), now: at(second))
            XCTAssertEqual(verdict, second > 6 ? .fault(.notEncoded) : .checking, "at \(second) s")
        }

        // Encoded and nothing leaves the phone.
        var unsent = LiveVideoFlowWatch(window: .seconds(6))
        for second in stride(from: 0, through: 10, by: 2) {
            let verdict = unsent.observe(
                LiveVideoFlowSample(captured: second * 15, encoded: second * 15, sentBytes: 0), now: at(second))
            XCTAssertEqual(verdict, second > 6 ? .fault(.notSent) : .checking, "at \(second) s")
        }

        // A camera that gives no frames at all.
        var dark = LiveVideoFlowWatch(window: .seconds(6))
        _ = dark.observe(sample(0, 0), now: at(0))
        XCTAssertEqual(dark.observe(sample(0, 0), now: at(7)), .fault(.noCapture))

        // No reading is no evidence, however long: the clock starts with the first reading that can be taken.
        var unreadable = LiveVideoFlowWatch(window: .seconds(6))
        XCTAssertEqual(unreadable.observe(nil, now: at(0)), .checking)
        XCTAssertEqual(unreadable.observe(nil, now: at(60)), .checking)
        XCTAssertEqual(unreadable.observe(sample(0, 0), now: at(62)), .checking)
    }

    func testASenderWithoutALiveTrackIsNamedBeforeAnyCountEvenWhileBytesStillMove() {
        let start = ContinuousClock.now
        func at(_ seconds: Int) -> ContinuousClock.Instant { start.advanced(by: .seconds(seconds)) }
        func reading(_ track: LiveVideoTrackState, _ n: Int = 0) -> LiveVideoFlowSample {
            LiveVideoFlowSample(captured: n * 15, encoded: n * 15, sentBytes: n * 1_000, track: track)
        }

        let faults: [(LiveVideoTrackState, LiveVideoFault)] = [(.detached, .noTrack), (.ended, .noTrack), (.disabled, .trackOff)]
        for (track, fault) in faults {
            var watch = LiveVideoFlowWatch(window: .seconds(6))
            XCTAssertEqual(watch.observe(reading(track), now: at(0)), .checking)
            XCTAssertEqual(watch.observe(reading(track), now: at(5)), .checking, "\(track) is not blamed before the window")
            XCTAssertEqual(watch.observe(reading(track), now: at(8)), .fault(fault), "\(track)")
        }

        // A switched-off track still sends black frames, so every count moves and the picture is still not there.
        var black = LiveVideoFlowWatch(window: .seconds(6))
        for second in stride(from: 0, through: 4, by: 2) { _ = black.observe(reading(.disabled, second), now: at(second)) }
        XCTAssertEqual(black.observe(reading(.disabled, 10), now: at(8)), .fault(.trackOff))
        XCTAssertEqual(black.observe(reading(.live, 12), now: at(10)), .flowing, "switched on again, the picture counts")

        // A track that was attached in time is never blamed.
        var attached = LiveVideoFlowWatch(window: .seconds(6))
        _ = attached.observe(reading(.detached), now: at(0))
        _ = attached.observe(reading(.live), now: at(3))
        XCTAssertEqual(attached.observe(reading(.live), now: at(8)), .fault(.noCapture))
    }

    func testTheHostsAnswerIsReadForItsVideoDirectionAndNothingOfItIsKept() {
        let audio = "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=sendrecv\r\n"
        func answer(_ video: String) -> LiveAnswerVideo { LiveAnswerVideo(sdp: audio + video) }

        XCTAssertEqual(answer("m=video 9 UDP/TLS/RTP/SAVPF 96\r\na=recvonly\r\n"), .receiving)
        XCTAssertEqual(answer("m=video 9 UDP/TLS/RTP/SAVPF 96\r\na=sendrecv\r\n"), .receiving)
        XCTAssertEqual(answer("m=video 9 UDP/TLS/RTP/SAVPF 96\n"), .receiving, "no direction: the session's applies, sendrecv")
        XCTAssertEqual(answer("m=video 0 UDP/TLS/RTP/SAVPF 96\r\na=recvonly\r\n"), .notReceiving, "port 0 is a refused section")
        XCTAssertEqual(answer("m=video 9 UDP/TLS/RTP/SAVPF 96\r\na=sendonly\r\n"), .notReceiving)
        XCTAssertEqual(answer("m=video 9 UDP/TLS/RTP/SAVPF 96\r\na=inactive\r\n"), .notReceiving)
        XCTAssertEqual(LiveAnswerVideo(sdp: "v=0\r\na=recvonly\r\nm=video 9 RTP/SAVPF 96\r\n"), .receiving)
        XCTAssertEqual(LiveAnswerVideo(sdp: "v=0\r\na=sendonly\r\nm=video 9 RTP/SAVPF 96\r\n"), .notReceiving)
        // The audio section's direction is not the video section's.
        XCTAssertEqual(LiveAnswerVideo(sdp: "m=audio 9 RTP/SAVPF 111\r\na=inactive\r\nm=video 9 RTP/SAVPF 96\r\na=recvonly\r\n"), .receiving)
        XCTAssertEqual(LiveAnswerVideo(sdp: audio), .missing)
        XCTAssertEqual(answer("m=video x RTP/SAVPF 96\r\n"), .unknown)
        XCTAssertEqual(LiveAnswerVideo(sdp: "v=0"), .unknown)
        XCTAssertEqual(LiveAnswerVideo(sdp: ""), .unknown)

        XCTAssertTrue(LiveAnswerVideo.notReceiving.refusesVideo)
        XCTAssertTrue(LiveAnswerVideo.missing.refusesVideo)
        XCTAssertFalse(LiveAnswerVideo.receiving.refusesVideo)
        XCTAssertFalse(LiveAnswerVideo.unknown.refusesVideo, "an answer that cannot be read is no evidence against the video")
    }

    func testAnAnswerThatDoesNotReceiveVideoIsNamedAtOnceAndKeepsTheLastCountsForThePage() async {
        let start = ContinuousClock.now
        let refused = await Rig.live(
            video: true, offerVideo: true, declaring: .camera,
            answer: "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\nm=video 0 UDP/TLS/RTP/SAVPF 96\r\na=inactive\r\n")
        XCTAssertEqual(refused.session.answerVideo, .notReceiving)
        refused.media.flowSamples = [sample(10, 1_000)]
        await refused.session.checkCameraFlow(now: start)
        XCTAssertEqual(refused.session.cameraFlow, .fault(.notAccepted))
        XCTAssertEqual(refused.media.flowReads, 0, "no count can make a refused section receive")

        let open = await Rig.live(video: true, offerVideo: true, declaring: .camera)
        XCTAssertEqual(open.session.answerVideo, .receiving)
        open.media.flowSamples = [
            LiveVideoFlowSample(captured: 10, encoded: 9, sentBytes: 1_000, track: .live), sample(40, 9_000),
        ]
        XCTAssertNil(open.session.cameraReading)
        await open.session.checkCameraFlow(now: start)
        XCTAssertEqual(
            open.session.cameraReading, LiveVideoFlowSample(captured: 10, encoded: 9, sentBytes: 1_000, track: .live))
        await open.session.checkCameraFlow(now: start.advanced(by: .seconds(2)))
        XCTAssertEqual(open.session.cameraFlow, .flowing)
        XCTAssertEqual(open.session.cameraReading?.sentBytes, 9_000)
        open.session.stopShare(.camera)
        XCTAssertNil(open.session.cameraReading, "the counts of one share say nothing about the next")

        let audioOnly = await Rig.live(video: false, offerVideo: false)
        XCTAssertEqual(audioOnly.session.answerVideo, .unknown)
    }

    func testTheSessionReadsTheCameraOnceASecondOnlyWhileItIsSharedAndForgetsItWhenItStops() async {
        let start = ContinuousClock.now
        let rig = await Rig.live(video: true, offerVideo: true, declaring: .camera)
        XCTAssertEqual(rig.session.activeShare, .camera)
        XCTAssertEqual(rig.session.cameraFlow, .checking)

        rig.media.flowSamples = [sample(10, 1_000), sample(40, 9_000)]
        await rig.session.checkCameraFlow(now: start)
        await rig.session.checkCameraFlow(now: start.advanced(by: .milliseconds(300)))
        XCTAssertEqual(rig.media.flowReads, 1, "the screen refreshes every 300 ms, the library is asked once a second")
        await rig.session.checkCameraFlow(now: start.advanced(by: .seconds(2)))
        XCTAssertEqual(rig.session.cameraFlow, .flowing)

        rig.session.stopShare(.camera)
        XCTAssertEqual(rig.session.cameraFlow, .checking, "a reading of one share says nothing about the next")
        await rig.session.checkCameraFlow(now: start.advanced(by: .seconds(9)))
        XCTAssertEqual(rig.media.flowReads, 2, "nothing is read while the camera is not shared")

        let screen = await Rig.live(video: true, offerVideo: true, declaring: .screen)
        await screen.session.checkCameraFlow(now: start)
        XCTAssertEqual(screen.media.flowReads, 0, "a still screen sends no frames and is never read as a fault")
        XCTAssertEqual(screen.session.cameraFlow, .checking)
    }

    func testARefusedShareSaysWhyAndALateRefusalOfACancelledShareSaysNothing() async {
        let rig = await Rig.live(video: false, offerVideo: true, declaring: .screen)
        var view = VideoView()
        view.update(rig)
        view.state.requested(.screen)
        view.state.asked(.screen)
        rig.session.startShare(.screen)
        rig.answerLastControl(#"{"status":"rejected","reason":"video_not_permitted"}"#)
        view.update(rig)
        XCTAssertEqual(view.state.screen, .problem(.notAllowed))

        let audioOnly = await Rig.live(video: false, offerVideo: true, declaring: .camera)
        var noVideo = VideoView()
        noVideo.update(audioOnly)
        noVideo.state.requested(.camera)
        noVideo.state.asked(.camera)
        audioOnly.session.startShare(.camera)
        audioOnly.answerLastControl(#"{"status":"rejected","reason":"video_not_negotiated"}"#)
        noVideo.update(audioOnly)
        XCTAssertEqual(noVideo.state.camera, .problem(.noVideo))

        var cancelled = LiveVideoState()
        cancelled.requested(.camera)
        cancelled.stopped(.camera)
        cancelled.apply(.shareRefused(.camera, .videoNotPermitted))
        XCTAssertEqual(cancelled.camera, .off)
    }

    func testDanStoppingTheDeclaredSourceIsNeverAProblemAndACaptureFailureIs() async {
        let rig = await Rig.live(video: true, offerVideo: true, declaring: .camera)
        var view = VideoView()
        view.state.requested(.camera)
        view.update(rig)
        XCTAssertEqual(view.state.camera, .starting)
        await showPicture(rig, from: .now)
        view.update(rig)
        XCTAssertEqual(view.state.camera, .on)

        // Dan stops the camera: it ends at once, and its release is his doing, not the host's.
        view.state.stopped(.camera)
        rig.session.stopShare(.camera)
        view.update(rig)
        XCTAssertEqual(view.state.camera, .off)
        XCTAssertNil(view.state.busySource)

        // The native capture says the screen could not start; the session's release that follows keeps the reason.
        view.state.requested(.screen)
        view.state.asked(.screen)
        view.state.captureFailed(.screen)
        view.state.apply(.releaseShare(.screen))
        XCTAssertEqual(view.state.screen, .problem(.captureFailed))

        view.state.requested(.screen)
        view.state.apply(.ended(LiveEnd(reason: .hangup, reconnectable: false), handoff: nil))
        XCTAssertEqual(view.state, LiveVideoState())
    }

    func testACameraOrScreenStoppedByLeavingOrLockingSaysSoAndALateReleaseKeepsTheReason() {
        var state = LiveVideoState()
        state.requested(.camera)
        state.asked(.camera)
        state.blocked(.camera, .leftApp)
        state.apply(.releaseShare(.camera))
        state.sending(nil)
        XCTAssertEqual(state.camera, .problem(.leftApp))

        state.requested(.screen)
        state.asked(.screen)
        state.sending(.screen)
        state.blocked(.screen, .phoneLocked)
        state.apply(.releaseShare(.screen))
        XCTAssertEqual(state.screen, .problem(.phoneLocked))
        XCTAssertNil(state.busySource)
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
        let rig = await Rig.live(video: true, offerVideo: true, declaring: .camera)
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
        let rig = await Rig.live(video: true, offerVideo: true, declaring: .camera)
        rig.workStarted()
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

    // MARK: Host lookups for typed messages (SIMULATED host written from the broker source at 7ad4ddd9c and d7609e19f)

    private let lookup = LiveWork(delegationId: nil, callId: "typed_m-7", tool: "ask_jarvis", epoch: 1)
    private let providerSharingTheLookupsCallID = LiveWork(delegationId: "d9", callId: "typed_m-7", tool: "ask_jarvis", epoch: 1)
    private let lookupTarget = LiveStopTarget.retainedWork(epoch: 1, callId: "typed_m-7")

    private func lookupFailures(_ rig: Rig) -> [LivePeerEvent] {
        rig.events.filter { if case .lookupFailed = $0 { true } else { false } }
    }

    private func effects(_ rig: Rig) -> [LivePeerEvent] {
        rig.events.filter { if case .workEffect = $0 { true } else { false } }
    }

    func testALookupIsFollowedBesideProviderWorkUnderItsOwnIdentityAndOnlyItsOwnFinishClearsIt() async {
        let rig = await Rig.live()
        rig.workStarted("d_watch", callId: "c_watch")
        rig.lookupStarted()
        rig.workStarted("d9", callId: "typed_m-7")
        XCTAssertEqual(rig.session.hostLookups, [lookup])
        XCTAssertEqual(Set(rig.session.work.keys), ["d_watch", "d9"], "no delegation id is made up, and a typed_ call id alone never turns provider work into a lookup")
        XCTAssertTrue(rig.events.contains(.workStarted(lookup)))
        XCTAssertTrue(rig.events.contains(.workStarted(providerSharingTheLookupsCallID)))

        rig.lookupStarted()
        XCTAssertEqual(rig.events.filter { $0 == .workStarted(lookup) }.count, 1, "a repeated start is not new work")

        rig.workFinished("completed", delegationId: "d9", callId: "typed_m-7")
        XCTAssertEqual(rig.session.hostLookups, [lookup], "the provider call's finish never ends the lookup with the same call id")
        rig.lookupFinished("answered")
        XCTAssertTrue(rig.session.hostLookups.isEmpty)
        XCTAssertEqual(Array(rig.session.work.keys), ["d_watch"], "and the lookup's finish never ended other work")
        XCTAssertTrue(rig.events.contains(.workFinished(lookup, outcome: "answered")))
        XCTAssertTrue(lookupFailures(rig).isEmpty, "answered alone is not a failure, and not a reply or an effect either")
        XCTAssertTrue(effects(rig).isEmpty)

        let count = rig.events.count
        rig.lookupFinished("failed")
        XCTAssertEqual(rig.events.count, count, "a finish for a lookup that is gone changes nothing")
    }

    func testAWatchRegisteredByTheModelIsBriefWorkThatNeverEndsTheCallOrTouchesALookup() async {
        let rig = await Rig.live()
        rig.lookupStarted()
        rig.workStarted("d9", callId: "c_ask")
        let watch = LiveWork(delegationId: "d_watch", callId: "c_watch", tool: "watch_for_change", epoch: 1)
        let sentBefore = rig.broker.sent.count
        let eventsBefore = rig.events.count

        rig.receive("work.started", #""delegationId":"d_watch","callId":"c_watch","tool":"watch_for_change""#)
        XCTAssertTrue(rig.events.contains(.workStarted(watch)))
        XCTAssertEqual(rig.session.phase, .live)
        XCTAssertEqual(rig.session.hostLookups, [lookup], "the lookup is still running and still listed")
        XCTAssertEqual(Set(rig.session.work.keys), ["d9", "d_watch"])

        for outcome in ["answered", "share_ended", "stopped", "an_outcome_added_later"] {
            rig.receive("work.finished", #""delegationId":"d_watch","callId":"c_watch","outcome":"\#(outcome)""#)
            XCTAssertEqual(rig.session.phase, .live, outcome)
            XCTAssertEqual(rig.session.hostLookups, [lookup], outcome)
            XCTAssertEqual(Set(rig.session.work.keys), ["d9"], "only the watch left: \(outcome)")
            rig.receive("work.started", #""delegationId":"d_watch","callId":"c_watch","tool":"watch_for_change""#)
        }
        rig.receive("work.finished", #""delegationId":"d_watch","callId":"c_watch","outcome":"answered""#)

        XCTAssertEqual(rig.broker.sent.count, sentBefore, "a watch never asks the host to stop anything or sends anything of its own")
        XCTAssertTrue(lookupFailures(rig).isEmpty)
        XCTAssertTrue(effects(rig).isEmpty)
        let newEvents = rig.events.dropFirst(eventsBefore)
        XCTAssertFalse(newEvents.contains { if case .ended = $0 { true } else { false } })
        XCTAssertFalse(newEvents.contains { if case .fellBack = $0 { true } else { false } })

        rig.lookupFinished("answered")
        XCTAssertTrue(rig.session.hostLookups.isEmpty, "the lookup's own finish still ends it")
        XCTAssertEqual(Array(rig.session.work.keys), ["d9"])
        XCTAssertEqual(rig.session.phase, .live)
    }

    func testAFailedLookupIsToldOnceAndNotAgainWhenDanWasToldBySomethingElse() async {
        func typingRig() async -> Rig {
            let rig = await Rig.live()
            rig.typedReady()
            rig.session.setDraft("is the pharmacy open?")
            await rig.sendTyped()
            rig.flushReceipts()
            return rig
        }
        let failed = LiveWork(delegationId: nil, callId: "typed_m1", tool: "ask_jarvis", epoch: 1)

        let first = await typingRig()
        first.lookupStarted("m1")
        first.lookupFinished("failed", messageID: "m1")
        XCTAssertEqual(lookupFailures(first), [.lookupFailed(failed, messageID: "m1")], "one brief failure, for that message")
        XCTAssertTrue(first.events.contains(.workFinished(failed, outcome: .failed)))
        first.deliverTyped(SimulatedConversation.replyUnavailable("m1"))
        XCTAssertNil(first.session.typed.notice, "Dan was told; a second notice for the same message would only repeat it")
        XCTAssertTrue(first.session.typedReplyNotices.isEmpty)
        XCTAssertFalse(first.events.contains { if case .replyUnavailable = $0 { true } else { false } })

        let timedOut = await typingRig()
        timedOut.lookupStarted("m1")
        timedOut.deliverTyped(SimulatedConversation.replyUnavailable("m1"))
        XCTAssertEqual(timedOut.session.typed.notice, .unanswered)
        timedOut.lookupFinished("failed", messageID: "m1")
        XCTAssertTrue(lookupFailures(timedOut).isEmpty, "the timeout notice already told him")
        XCTAssertEqual(timedOut.session.typedReplyNotices.count, 1)
        XCTAssertTrue(timedOut.events.contains(.workFinished(failed, outcome: .failed)), "the lookup still ends")

        let answered = await typingRig()
        answered.lookupStarted("m1")
        answered.reachedLive("m1")
        answered.lookupFinished("failed", messageID: "m1")
        XCTAssertTrue(lookupFailures(answered).isEmpty, "Live already has the message: no second notice")
    }

    func testANamedStopOfALookupNamesItsEpochAndCallAndTheLookupLeavesOnlyByItsOwnFinish() async {
        let rig = await Rig.live()
        rig.lookupStarted()
        XCTAssertTrue(rig.session.stopRetainedWork(lookup))
        XCTAssertEqual(rig.broker.sent.last?.control, .stop(lookupTarget))
        rig.answerLastControl(#"{"status":"applied","stoppedCallIds":["typed_m-7"],"receipt":{"scope":"work","workTouched":true,"calls":[{"epoch":1,"callId":"typed_m-7","tool":"ask_jarvis","effect":"never_started"}]}}"#)
        XCTAssertEqual(
            rig.events.last,
            .stopResult(lookupTarget, .applied(
                stoppedCallIds: ["typed_m-7"],
                receipt: LiveStopReceipt(
                    scope: .work, workTouched: true,
                    calls: [.init(epoch: 1, callId: "typed_m-7", delegationId: nil, tool: "ask_jarvis", effect: .neverStarted)]))))
        XCTAssertEqual(rig.session.hostLookups, [lookup], "an applied stop is not a finish")
        XCTAssertTrue(effects(rig).isEmpty, "never_started is the broker's account; no effect is derived from it")

        rig.lookupFinished("stopped")
        XCTAssertTrue(rig.session.hostLookups.isEmpty)
        XCTAssertTrue(rig.events.contains(.workFinished(lookup, outcome: "stopped")))
        XCTAssertTrue(lookupFailures(rig).isEmpty, "a stop is not a failure")
    }

    func testANameThatTwoCallsAnswerToIsRefusedHereAndNeverReadAsAStop() async {
        let rig = await Rig.live()
        rig.workStarted("d9", callId: "typed_m-7")
        rig.lookupStarted()
        let frames = rig.broker.sent.count
        XCTAssertFalse(rig.session.stopRetainedWork(lookup))
        XCTAssertEqual(rig.broker.sent.count, frames, "nothing is sent: the broker would stop neither")
        XCTAssertEqual(rig.events.last, .stopResult(lookupTarget, .rejected(.ambiguousWork)))
        XCTAssertEqual(rig.session.hostLookups, [lookup])
        XCTAssertEqual(Array(rig.session.work.keys), ["d9"])
    }

    func testStopAllIsOneFrameAndItsReceiptKeepsBothCallsThatShareACallID() async {
        let rig = await Rig.live()
        rig.workStarted("d9", callId: "typed_m-7")
        rig.lookupStarted()
        rig.lookupStarted("m-8")
        let frames = rig.broker.sent.count
        rig.session.stopAllWork()
        XCTAssertEqual(rig.broker.sent.count, frames + 1)
        XCTAssertEqual(rig.broker.sent.last?.control, .stop(.allWork))
        rig.answerLastControl(#"{"status":"applied","stoppedCallIds":["typed_m-7","typed_m-8"],"receipt":{"scope":"all_work","workTouched":true,"calls":[{"epoch":1,"callId":"typed_m-7","delegationId":"d9","tool":"ask_jarvis","effect":"unconfirmed"},{"epoch":1,"callId":"typed_m-7","tool":"ask_jarvis","effect":"never_started"},{"epoch":1,"callId":"typed_m-8","tool":"ask_jarvis","effect":"unconfirmed"}]}}"#)

        guard case let .stopResult(target, .applied(ids, receipt?))? = rig.events.last else { return XCTFail("no receipt was relayed") }
        XCTAssertEqual(target, .allWork)
        XCTAssertEqual(ids, ["typed_m-7", "typed_m-8"], "the shared call id is listed once")
        XCTAssertEqual(receipt.calls.count, 3, "and both of its calls are in the receipt")
        XCTAssertEqual(receipt.line(for: lookup)?.effect, .neverStarted, "queued: never started")
        XCTAssertEqual(receipt.line(for: providerSharingTheLookupsCallID)?.effect, .unconfirmed)
        XCTAssertEqual(receipt.line(for: LiveWork(delegationId: nil, callId: "typed_m-8", tool: "ask_jarvis", epoch: 1))?.effect, .unconfirmed, "dispatched: unconfirmed")

        XCTAssertEqual(rig.session.hostLookups.count, 2, "the receipt alone finishes nothing")
        XCTAssertEqual(Array(rig.session.work.keys), ["d9"])
        XCTAssertTrue(effects(rig).isEmpty)
        rig.lookupFinished("stopped")
        rig.lookupFinished("session_ended", messageID: "m-8")
        rig.workFinished("stopped", delegationId: "d9", callId: "typed_m-7")
        XCTAssertTrue(rig.session.hostLookups.isEmpty)
        XCTAssertTrue(rig.session.work.isEmpty)
    }

    func testALookupOutlivesALostSessionAndItsFollowingOneConfirmsItAndItReportsUnderItsOwnEpoch() async {
        let rig = await Rig.live()
        rig.lookupStarted()
        rig.workStarted("d1", callId: "c1")
        rig.receive("session.ended", #""reason":"peer_lost","reconnectable":true,"retainedCallIds":["c1"]"#)
        XCTAssertTrue(rig.events.contains(.workDetached(lookup)), "the broker's ended frame never lists a lookup, and the broker keeps it")
        XCTAssertFalse(rig.events.contains(.workFinished(lookup, outcome: .sessionEnded)))
        XCTAssertEqual(rig.session.retainedWork.map(\.callId), ["c1", "typed_m-7"])

        rig.broker.holdsReplies = true
        let reconnect = Task { await rig.session.start() }
        await rig.settle { rig.broker.waitingCount == 1 }
        rig.receive(
            "session.resumed",
            #""retained":[{"epoch":1,"callId":"c1","delegationId":"d1","tool":"ask_jarvis","state":"running"},{"epoch":1,"callId":"typed_m-7","tool":"ask_jarvis","state":"running"}]"#,
            epoch: 2)
        rig.broker.reply(Rig.ready(epoch: 2))
        await reconnect.value
        rig.broker.holdsReplies = false
        XCTAssertEqual(rig.session.retainedWork.map(\.callId), ["c1", "typed_m-7"], "confirmed by the broker, each once")
        XCTAssertEqual(rig.events.filter { $0 == .workDetached(lookup) }.count, 1)

        rig.lookupStarted("m-9", epoch: 2)
        XCTAssertEqual(rig.session.hostLookups.map(\.callId), ["typed_m-9"], "a new call's lookup is current work; the resumed one is kept work")

        let frames = rig.broker.sent.count
        XCTAssertTrue(rig.session.stopRetainedWork(lookup))
        XCTAssertEqual(rig.broker.sent.count, frames + 1)
        XCTAssertEqual(rig.broker.sent.last?.control, .stop(lookupTarget))
        XCTAssertEqual(rig.broker.sent.last?.epoch, 2, "the stop rides the new session; the target names the lookup's own epoch")
        XCTAssertEqual(rig.broker.sent.last?.grantId, "grant-1")

        rig.lookupFinished("stopped", epoch: 1)
        XCTAssertTrue(rig.events.contains(.workFinished(lookup, outcome: "stopped")), "a late finish under its own epoch and grant")
        XCTAssertEqual(rig.session.retainedWork.map(\.callId), ["c1"])
        XCTAssertEqual(rig.session.hostLookups.map(\.callId), ["typed_m-9"], "and it ended that lookup only")
    }

    func testALookupTheNextSessionDoesNotListIsNoLongerRunningWithItsOutcomeUnknownNeitherEndedNorFailed() async {
        let rig = await Rig.live()
        rig.lookupStarted()
        rig.workStarted("d1", callId: "c1")
        rig.receive("session.ended", #""reason":"peer_lost","reconnectable":true,"retainedCallIds":["c1"]"#)
        rig.broker.replies = [Rig.ready(epoch: 2)]
        await rig.session.start()
        XCTAssertTrue(rig.events.contains(.lookupOutcomeUnknown(lookup)))
        XCTAssertTrue(rig.events.contains(.workFinished(keptWork, outcome: .sessionEnded)), "an unlisted provider call is over")
        XCTAssertFalse(rig.events.contains(.workFinished(lookup, outcome: .sessionEnded)), "a lookup's end is not known")
        XCTAssertTrue(rig.session.retainedWork.isEmpty)
        XCTAssertEqual(rig.session.outcomeUnknownLookups, [lookup])
        XCTAssertTrue(lookupFailures(rig).isEmpty, "its real outcome is in the host's store, not in a frame")

        rig.lookupFinished("answered", epoch: 1)
        XCTAssertTrue(rig.session.outcomeUnknownLookups.isEmpty)
        XCTAssertTrue(rig.events.contains(.workFinished(lookup, outcome: "answered")), "its own finish still says how it ended")
        XCTAssertTrue(rig.session.retainedWork.isEmpty, "and puts nothing back")
    }

    // MARK: A lookup whose finish never came

    private func typedLookupRig() async -> Rig {
        let rig = await Rig.live()
        rig.typedReady()
        rig.session.setDraft("is the pharmacy open?")
        await rig.sendTyped()
        rig.flushReceipts()
        rig.workStarted("d_watch", callId: "c_watch")
        rig.lookupStarted("m1")
        return rig
    }

    private let pharmacy = LiveWork(delegationId: nil, callId: "typed_m1", tool: "ask_jarvis", epoch: 1)
    private let pharmacyTarget = LiveStopTarget.retainedWork(epoch: 1, callId: "typed_m1")
    private let nothingRunning = #"{"status":"nothing_running"}"#

    private func unknownOutcomes(_ rig: Rig) -> [LivePeerEvent] {
        rig.events.filter { if case .lookupOutcomeUnknown = $0 { true } else { false } }
    }

    func testANamedNothingRunningForAStopOfOneLookupTakesOnlyThatLookupOffTheListAsOutcomeUnknown() async {
        let rig = await typedLookupRig()
        rig.lookupStarted("m2")
        XCTAssertTrue(rig.session.stopRetainedWork(pharmacy))
        XCTAssertEqual(rig.broker.sent.last?.control, .stop(pharmacyTarget))
        XCTAssertEqual(rig.session.hostLookups.count, 2, "the stop itself removes nothing")

        rig.answerLastControl(nothingRunning)
        XCTAssertEqual(rig.events.last, .lookupOutcomeUnknown(pharmacy))
        XCTAssertTrue(rig.events.contains(.stopResult(pharmacyTarget, .nothingRunning)))
        XCTAssertEqual(rig.session.hostLookups.map(\.callId), ["typed_m2"], "the other lookup keeps running")
        XCTAssertEqual(Array(rig.session.work.keys), ["d_watch"], "and so does unrelated provider work")
        XCTAssertEqual(rig.session.outcomeUnknownLookups, [pharmacy])
        XCTAssertFalse(rig.events.contains { if case .workFinished = $0 { true } else { false } }, "no outcome is claimed")
        XCTAssertTrue(lookupFailures(rig).isEmpty)
        XCTAssertTrue(effects(rig).isEmpty)
        XCTAssertEqual(rig.session.phase, .live)
        XCTAssertEqual(rig.typedSavedEvents.count, 1, "the press and its history stay as they were")
        XCTAssertEqual(rig.session.typedSpeech(messageID: "m1"), .unknown, "nothing is said about speech or delivery")
        rig.reachedLive("m1")
        XCTAssertEqual(rig.reachedLiveEvents.count, 1, "and the proof that Live received the words still counts")

        let count = rig.events.count
        rig.receive("control.result", #""for":"jarvis.live.stop","requestId":"\#(rig.broker.sent.last!.requestId!)","result":\#(nothingRunning)"#)
        XCTAssertEqual(rig.events.count, count, "a duplicate result changes nothing")
        XCTAssertEqual(unknownOutcomes(rig).count, 1)
    }

    func testTheLookupsOwnLateFinishRefinesTheOutcomeOnceAndNeverBringsItBackOrDoublesTheNotice() async {
        let rig = await typedLookupRig()
        XCTAssertTrue(rig.session.stopRetainedWork(pharmacy))
        rig.answerLastControl(nothingRunning)

        rig.lookupFinished("failed", messageID: "m1")
        XCTAssertTrue(rig.events.contains(.workFinished(pharmacy, outcome: .failed)))
        XCTAssertEqual(lookupFailures(rig), [.lookupFailed(pharmacy, messageID: "m1")], "the failure is told once")
        XCTAssertTrue(rig.session.hostLookups.isEmpty)
        XCTAssertTrue(rig.session.outcomeUnknownLookups.isEmpty)
        XCTAssertTrue(rig.session.retainedWork.isEmpty, "it is not resurrected")

        let count = rig.events.count
        rig.lookupFinished("failed", messageID: "m1")
        rig.lookupFinished("answered", messageID: "m1")
        XCTAssertEqual(rig.events.count, count, "a second terminal event refines nothing")

        let answered = await typedLookupRig()
        XCTAssertTrue(answered.session.stopRetainedWork(pharmacy))
        answered.answerLastControl(nothingRunning)
        answered.lookupFinished("answered", messageID: "m1")
        XCTAssertTrue(answered.events.contains(.workFinished(pharmacy, outcome: "answered")))
        XCTAssertTrue(lookupFailures(answered).isEmpty)
        XCTAssertTrue(answered.session.hostLookups.isEmpty)
    }

    func testAResultForAnotherStopOrAnotherLookupOrAnotherCallNamesNothing() async {
        let rig = await typedLookupRig()
        rig.lookupStarted("m2")
        let other = LiveWork(delegationId: nil, callId: "typed_m2", tool: "ask_jarvis", epoch: 1)
        XCTAssertTrue(rig.session.stopRetainedWork(pharmacy))
        XCTAssertTrue(rig.session.stopRetainedWork(other))
        let first = rig.broker.sent.count - 2

        // The later lookup's answer arrives first, beside the earlier lookup's pending stop: only that one leaves.
        rig.answerLastControl(nothingRunning)
        XCTAssertEqual(rig.session.hostLookups.map(\.callId), ["typed_m1"])
        XCTAssertEqual(rig.session.outcomeUnknownLookups, [other])
        rig.answerLastControl(nothingRunning)
        XCTAssertEqual(unknownOutcomes(rig).count, 1, "a repeat of the same answer is nothing")
        rig.answerLastControl(nothingRunning, epoch: 0, controlAt: first)
        XCTAssertEqual(rig.session.hostLookups.map(\.callId), ["typed_m1"], "a result of an earlier epoch is stale")
        rig.answerLastControl(nothingRunning, controlAt: first, operation: "jarvis.live.share")
        XCTAssertEqual(rig.session.hostLookups.map(\.callId), ["typed_m1"], "an answer to another kind of control is not this stop's")
        rig.answerLastControl(nothingRunning, controlAt: first)
        XCTAssertEqual(rig.session.hostLookups.map(\.callId), ["typed_m1"], "and that request was settled by it: no second reading")

        let late = await typedLookupRig()
        XCTAssertTrue(late.session.stopRetainedWork(pharmacy))
        late.answerLastControl(nothingRunning, epoch: 0)
        XCTAssertEqual(late.session.hostLookups, [pharmacy], "a stale-epoch answer names nothing")
        late.answerLastControl(nothingRunning)
        XCTAssertEqual(late.session.outcomeUnknownLookups, [pharmacy], "the pending request still answers once, to a fresh result")
    }

    func testNothingRunningFromAnythingButANamedStopOfAKnownLookupLeavesEverythingAsItWas() async {
        let bulk = await typedLookupRig()
        bulk.session.stopAllWork()
        bulk.answerLastControl(nothingRunning)
        XCTAssertEqual(bulk.session.hostLookups, [pharmacy], "a bulk stop speaks for no lookup in particular")
        XCTAssertEqual(Array(bulk.session.work.keys), ["d_watch"])

        let unknown = await typedLookupRig()
        XCTAssertTrue(unknown.session.stopRetainedWork(pharmacy))
        unknown.answerLastControl(#"{"status":"rejected","reason":"unknown_work"}"#)
        XCTAssertEqual(unknown.session.hostLookups, [pharmacy], "unknown_work says nothing about whether it runs")

        let provider = await typedLookupRig()
        XCTAssertTrue(provider.session.stopRetainedWork(pharmacy))
        provider.workStarted("d9", callId: "typed_m1")
        provider.answerLastControl(nothingRunning)
        XCTAssertEqual(provider.session.hostLookups, [pharmacy], "a provider call now shares the name: the answer could be about either")
        XCTAssertEqual(Set(provider.session.work.keys), ["d_watch", "d9"])
        XCTAssertTrue(provider.session.outcomeUnknownLookups.isEmpty)

        let other = await typedLookupRig()
        XCTAssertTrue(other.session.stopRetainedWork(pharmacy))
        other.lookupFinished("answered", messageID: "m1")
        other.lookupStarted("m2")
        other.answerLastControl(nothingRunning)
        XCTAssertEqual(other.session.hostLookups.map(\.callId), ["typed_m2"], "a new lookup is not the one the stop was for")
        XCTAssertTrue(other.session.outcomeUnknownLookups.isEmpty)

        let ended = await typedLookupRig()
        XCTAssertTrue(ended.session.stopRetainedWork(pharmacy))
        let requestID = ended.broker.sent.last!.requestId!
        ended.receive("session.ended", #""reason":"peer_lost","reconnectable":true"#)
        ended.broker.holdsReplies = true
        let reconnect = Task { await ended.session.start() }
        await ended.settle { ended.broker.waitingCount == 1 }
        ended.receive(
            "session.resumed", #""retained":[{"epoch":1,"callId":"typed_m1","tool":"ask_jarvis","state":"running"}]"#, epoch: 2)
        ended.broker.reply(Rig.ready(epoch: 2))
        await reconnect.value
        ended.broker.holdsReplies = false
        ended.receive(
            "control.result", #""for":"jarvis.live.stop","requestId":"\#(requestID)","result":\#(nothingRunning)"#, epoch: 2)
        XCTAssertEqual(ended.session.retainedWork, [pharmacy], "a stop made in the call that ended is not answered by the next one")
        XCTAssertTrue(ended.session.outcomeUnknownLookups.isEmpty)
        XCTAssertTrue(unknownOutcomes(ended).isEmpty)
    }

    func testAFailedLookupIsOneBriefNoticeAndASessionEndOrAStopIsNeverOne() async {
        let rig = await typedLookupRig()
        rig.lookupStarted("m2")
        rig.lookupFinished("session_ended", messageID: "m1")
        XCTAssertTrue(lookupFailures(rig).isEmpty, "abandoned or superseded work is not a failure")
        XCTAssertEqual(rig.session.hostLookups.map(\.callId), ["typed_m2"])
        XCTAssertEqual(Array(rig.session.work.keys), ["d_watch"], "unrelated work goes on")
        XCTAssertEqual(rig.session.phase, .live, "and so does the call")

        rig.lookupFinished("stopped", messageID: "m2")
        XCTAssertTrue(lookupFailures(rig).isEmpty, "a deliberate stop is not a failure")
        XCTAssertNil(rig.session.typed.notice)

        let provider = await typedLookupRig()
        provider.workStarted("d9", callId: "typed_m1")
        provider.workFinished("failed", delegationId: "d9", callId: "typed_m1")
        XCTAssertTrue(lookupFailures(provider).isEmpty, "a provider call that shares the id is not the lookup")
        XCTAssertEqual(provider.session.hostLookups, [pharmacy])
        provider.lookupFinished("failed", messageID: "m1")
        XCTAssertEqual(lookupFailures(provider), [.lookupFailed(pharmacy, messageID: "m1")])
    }

    func testALateFailedFinishFromAnEndedGrantNeverAddsASecondNoticeToTheTimeout() async {
        let rig = await typedLookupRig()
        rig.deliverTyped(SimulatedConversation.replyUnavailable("m1"))
        XCTAssertEqual(rig.session.typedReplyNotices.map(\.messageID), ["m1"])
        rig.receive("session.ended", #""reason":"revoked","reconnectable":false"#)
        let count = rig.events.count

        rig.lookupFinished("failed", messageID: "m1")
        XCTAssertEqual(rig.events.count, count, "a late finish of an ended grant is not this call's")
        XCTAssertTrue(lookupFailures(rig).isEmpty)

        rig.broker.replies = [Rig.ready(epoch: 2, grantId: "grant-2")]
        await rig.session.start()
        let later = rig.events.count
        rig.lookupFinished("failed", messageID: "m1", epoch: 1)
        XCTAssertEqual(rig.events.count, later, "nor is it the next grant's")
        XCTAssertEqual(rig.events.filter { if case .replyUnavailable = $0 { true } else { false } }.count, 1)
    }

    func testAHangupLeavesALookupRunningButARevokedGrantEndsItAndCarriesNothingForward() async {
        let hungUp = await Rig.live()
        hungUp.lookupStarted()
        hungUp.workStarted("d1", callId: "c1")
        hungUp.session.hangUp()
        XCTAssertTrue(hungUp.events.contains(.workDetached(lookup)), "a hangup stops the broker's provider calls, not a host lookup")
        XCTAssertTrue(hungUp.events.contains(.workFinished(LiveWork(delegationId: "d1", callId: "c1", tool: "ask_jarvis", epoch: 1), outcome: .sessionEnded)))
        XCTAssertEqual(hungUp.session.retainedWork, [lookup])

        let revoked = await Rig.live()
        revoked.lookupStarted()
        revoked.receive("session.ended", #""reason":"revoked","reconnectable":false"#)
        XCTAssertTrue(revoked.events.contains(.workFinished(lookup, outcome: .sessionEnded)))
        XCTAssertTrue(revoked.session.retainedWork.isEmpty)
        XCTAssertTrue(lookupFailures(revoked).isEmpty)

        revoked.broker.replies = [Rig.ready(epoch: 2, grantId: "grant-2")]
        await revoked.session.start()
        let frames = revoked.broker.sent.count
        let events = revoked.events.count
        XCTAssertFalse(revoked.session.stopRetainedWork(lookup), "a revoked grant's lookup is never named again")
        revoked.lookupFinished("answered", epoch: 1)
        XCTAssertEqual(revoked.broker.sent.count, frames)
        XCTAssertEqual(revoked.events.count, events, "a late frame under the revoked grant is not this call's")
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

import Foundation
@testable import JarvisCore
import XCTest
@testable import LivePeerPrototype

// Typed text during a Live call, on JarvisCore's real `VoiceTypedInput`, `VoiceTypedHandoff` and wire messages. The
// relay and the Live model are SIMULATED (`SimulatedConversation`, written from the relay's source), so these tests
// prove the device's rules and ordering, not that a real relay, a real Live model or a real network behave this way.
// They hold no clock: they prove order, never latency. A saved receipt proves persistence only.

@MainActor
final class LiveTypedTests: XCTestCase {
    private func typingRig(
        maxChars: Int = 4_000, video: Bool = false, interrupt: Bool = true
    ) async -> Rig {
        let rig = await Rig.live(video: video, offerVideo: video)
        rig.typedReady(maxChars: maxChars, interruptResponse: interrupt)
        return rig
    }

    private func moved(_ binding: LiveBinding, session: String? = nil, epoch: Int = 0, call: Int = 0) -> LiveBinding {
        LiveBinding(sessionId: session ?? binding.sessionId, epoch: binding.epoch + epoch, call: binding.call + call)
    }

    /// What an end hands over for presses in doubt: each press is its own `VoiceTypedHandoff.Press`, never the box's words,
    /// carrying the identity it was made with: the shell's signed-in epoch (none when the shell gave none), the call's
    /// conversation and its own press id.
    private func assertPressesInDoubt(
        _ handoff: VoiceTypedHandoff?, pressed: [String], _ notice: VoiceTypedInput.Notice?, ids: [String]? = nil,
        epoch: Int? = nil, conversation: String = "js-1", _ message: String = "",
        file: StaticString = #filePath, line: UInt = #line
    ) {
        XCTAssertEqual(handoff?.text, "", message, file: file, line: line)
        XCTAssertEqual(handoff?.pressTexts, pressed, message, file: file, line: line)
        XCTAssertEqual(handoff?.notice, notice, message, file: file, line: line)
        if let ids {
            XCTAssertEqual(handoff?.presses.compactMap { $0.held?.clientMessageID }, ids, message, file: file, line: line)
        }
        let scopes = handoff?.presses.compactMap { $0.held?.scope }
        let expected = epoch.flatMap { LivePressScope(epoch: $0, sessionID: conversation) }
        XCTAssertEqual(scopes, expected.map { scope in pressed.map { _ in scope } } ?? [], message, file: file, line: line)
    }

    // MARK: Wire

    func testTheTypedFrameIsTheRealVoiceFrameWithThreeKeysAndNoSessionEpochOrGrant() async throws {
        let rig = await typingRig()
        rig.session.setDraft("no flights before 9")
        let id = try await rig.send()
        let wire = try XCTUnwrap(rig.typedPath.wire.first)
        let object = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(wire.utf8)) as? [String: Any])
        XCTAssertEqual(Set(object.keys), ["type", "clientMessageId", "text"])
        XCTAssertEqual(object["type"] as? String, "jarvis.voice.input_text")
        XCTAssertEqual(object["clientMessageId"] as? String, id)
        XCTAssertEqual(object["text"] as? String, "no flights before 9")
        XCTAssertEqual(id, id.lowercased())
        XCTAssertNotNil(UUID(uuidString: id))
    }

    // MARK: Offered only when it can work

    func testTypingIsOfferedOnlyAfterReadyOnTheCurrentBinding() async {
        let rig = await Rig.live()
        rig.session.setDraft("x")
        XCTAssertFalse(rig.session.canSendTyped)
        let notReady = await rig.sendTyped()
        XCTAssertNil(notReady)
        XCTAssertEqual(rig.session.typed.notice, .notReady)
        XCTAssertTrue(rig.typedPath.attempts.isEmpty)

        let binding = rig.binding
        rig.typedReady(binding: moved(binding, session: "js-9"))
        rig.typedReady(binding: moved(binding, epoch: 1))
        rig.typedReady(binding: moved(binding, call: 1))
        XCTAssertFalse(rig.session.typed.isAvailable, "an announcement made under another binding is not this call's")

        rig.typedReady()
        XCTAssertTrue(rig.session.canSendTyped)
        XCTAssertNil(rig.session.typed.notice)
    }

    func testTypingIsNotOfferedWithoutALiveCall() async {
        let ended = await typingRig()
        let old = ended.binding
        ended.session.setDraft("x")
        ended.session.hangUp()
        ended.typedReady(binding: old)
        XCTAssertFalse(ended.session.canSendTyped)
        XCTAssertNil(ended.session.sendTyped())

        let fellBack = Rig()
        fellBack.broker.replies = [.fallback("create_failed")]
        await fellBack.session.start()
        fellBack.session.setDraft("x")
        fellBack.session.receiveTyped(
            VoiceServerMessage.decode(#"{"type":"jarvis.voice.input_text.ready","maxChars":4000}"#), binding: old)
        XCTAssertFalse(fellBack.session.canSendTyped)
        XCTAssertNil(fellBack.session.sendTyped())
        XCTAssertTrue(fellBack.typedPath.attempts.isEmpty)
    }

    // MARK: Separate from the broker and the media

    func testTypedTextNeverTouchesTheBrokerTheMicrophoneOrThePeer() async {
        let rig = await typingRig(interrupt: false)
        let brokerFrames = rig.broker.sent.count
        let micCalls = rig.media.microphoneCalls
        rig.session.setDraft("keep it under 100 kr")
        await rig.sendTyped()
        rig.flushReceipts()
        XCTAssertEqual(rig.broker.sent.count, brokerFrames)
        XCTAssertEqual(rig.media.microphoneCalls, micCalls)
        XCTAssertEqual(rig.broker.offers.count, 1)
        XCTAssertEqual(rig.medias.count, 1)
        XCTAssertTrue(rig.media.isPlaybackEnabled, "the relay did not announce interruption, so nothing is cut")
        XCTAssertEqual(rig.typedPath.relay.saved.map(\.text), ["keep it under 100 kr"])
    }

    // MARK: Saving and the draft

    func testASavedReceiptClearsTheDraftOnlyIfDanHasNotChangedItAndLaterEditsSurvive() async {
        let rig = await typingRig()
        rig.session.setDraft("no flights before 9")
        await rig.sendTyped()
        XCTAssertEqual(rig.session.draft, "no flights before 9", "Send does not clear the draft; only a receipt can")
        rig.session.setDraft("no flights before 9, and a window seat")
        rig.flushReceipts()
        XCTAssertEqual(rig.session.draft, "no flights before 9, and a window seat")
        XCTAssertEqual(rig.typedSavedEvents, [.typedSaved(text: "no flights before 9", messageID: "m1")])

        rig.session.setDraft("and a window seat")
        await rig.sendTyped()
        rig.flushReceipts()
        XCTAssertEqual(rig.session.draft, "")
        XCTAssertEqual(rig.typedPath.relay.saved.map(\.text), ["no flights before 9", "and a window seat"])
    }

    func testARejectionKeepsTheDraftAndTheNextSendUsesANewId() async throws {
        let rig = await typingRig()
        rig.typedPath.relay.refuseNext = "busy"
        rig.session.setDraft("no flights before 9")
        let first = try await rig.send()
        rig.flushReceipts()
        XCTAssertEqual(rig.session.typed.notice, .rejected(.busy))
        XCTAssertEqual(rig.session.draft, "no flights before 9")
        XCTAssertFalse(rig.session.typed.isSending)
        XCTAssertTrue(rig.typedSavedEvents.isEmpty)

        let second = try await rig.send()
        XCTAssertNotEqual(first, second, "a refusal changed nothing on the server, so this is a new message")
        rig.flushReceipts()
        XCTAssertEqual(rig.session.draft, "")
        XCTAssertEqual(rig.typedPath.relay.saved.count, 1)
    }

    // MARK: Duplicate, stale and late receipts

    func testADuplicateReceiptIsIgnored() async throws {
        let rig = await typingRig()
        rig.session.setDraft("no flights before 9")
        let id = try await rig.send()
        rig.flushReceipts()
        rig.session.setDraft("a newer thought")
        rig.deliverTyped(SimulatedConversation.accepted(id))
        rig.deliverTyped(SimulatedConversation.rejected(id, "conflict"))
        XCTAssertEqual(rig.session.draft, "a newer thought")
        XCTAssertEqual(rig.typedSavedEvents.count, 1)
        XCTAssertNil(rig.session.typed.notice)
    }

    func testReceiptsStampedWithAnotherBindingOrIdAreIgnored() async throws {
        let rig = await typingRig()
        rig.session.setDraft("no flights before 9")
        let id = try await rig.send()
        let binding = rig.binding

        rig.deliverTyped(SimulatedConversation.accepted(id), binding: moved(binding, session: "js-0"))
        rig.deliverTyped(SimulatedConversation.accepted(id), binding: moved(binding, epoch: 1))
        rig.deliverTyped(SimulatedConversation.accepted(id), binding: moved(binding, call: 1))
        rig.deliverTyped(SimulatedConversation.accepted("another-call-id"))
        XCTAssertTrue(rig.session.typed.isSending, "nothing of another call or id may settle this message")
        XCTAssertTrue(rig.typedSavedEvents.isEmpty)
        XCTAssertEqual(rig.session.draft, "no flights before 9")

        rig.flushReceipts()
        XCTAssertEqual(rig.typedSavedEvents.count, 1)
    }

    func testAReceiptFromAnEndedCallNeverLandsOnTheNextOne() async throws {
        let rig = await typingRig()
        let old = rig.binding
        rig.session.setDraft("no flights before 9")
        let id = try await rig.send()
        rig.session.hangUp()
        rig.deliverTyped(SimulatedConversation.accepted(id), binding: old)
        XCTAssertTrue(rig.typedSavedEvents.isEmpty, "nothing is applied once the call is over")

        rig.broker.replies = [Rig.ready(epoch: 2)]
        await rig.session.start()
        rig.deliverTyped(SimulatedConversation.accepted(id), binding: old)
        rig.typedReady()
        rig.deliverTyped(SimulatedConversation.accepted(id))
        XCTAssertTrue(rig.typedSavedEvents.isEmpty, "the new call never sent this id")
        XCTAssertFalse(rig.session.typed.isSending)
    }

    // MARK: Uncertain delivery

    func testAFailedWriteIsUnconfirmedNeverResentAndALateReceiptSettlesIt() async throws {
        let rig = await typingRig()
        rig.typedPath.behaviour = .writesThenFails
        rig.session.setDraft("no flights before 9")
        let id = try await rig.send()
        XCTAssertEqual(rig.session.typed.notice, .unconfirmed)
        XCTAssertFalse(rig.session.typed.isSending)
        XCTAssertEqual(rig.session.draft, "no flights before 9", "uncertain, so the words stay")
        await rig.settle(until: { false })
        XCTAssertEqual(rig.typedPath.attempts.count, 1, "no blind retry")
        XCTAssertTrue(rig.typedSavedEvents.isEmpty, "a failed write is not a receipt")

        rig.deliverTyped(SimulatedConversation.accepted(id))
        XCTAssertEqual(rig.typedSavedEvents.count, 1)
        XCTAssertEqual(rig.session.draft, "")
        XCTAssertNil(rig.session.typed.notice)
    }

    func testATimedOutReceiptIsUnconfirmedAndADeliberateResendReusesTheIdSoItIsSavedOnce() async throws {
        let rig = await typingRig()
        rig.session.setDraft("no flights before 9")
        let id = try await rig.send()
        rig.session.typedReceiptTimedOut(id)
        XCTAssertEqual(rig.session.typed.notice, .unconfirmed)
        XCTAssertEqual(rig.typedPath.attempts.count, 1)

        let again = try await rig.send()
        XCTAssertEqual(again, id)
        rig.flushReceipts()
        XCTAssertEqual(rig.typedSavedEvents.count, 1)
        XCTAssertEqual(rig.typedPath.relay.saved.count, 1)
        XCTAssertEqual(rig.session.draft, "")
    }

    func testARefusedWriteIsNotUncertainBecauseNothingLeftThePhone() async {
        let rig = await typingRig()
        rig.typedPath.behaviour = .refuses
        rig.session.setDraft("no flights before 9")
        await rig.sendTyped()
        XCTAssertEqual(rig.session.typed.notice, .notReady)
        XCTAssertFalse(rig.session.typed.isSending)
        XCTAssertTrue(rig.typedPath.relay.received.isEmpty)
        XCTAssertNil(rig.session.typed.uncertaintyNotice)
        rig.session.hangUp()
        XCTAssertEqual(rig.lastHandoff, VoiceTypedHandoff(draft: "no flights before 9", notice: nil))
    }

    func testAWriteLostBeforeTheRelayIsNotSavedNotRetriedAndAnswersWithoutTheConstraint() async throws {
        let rig = await typingRig()
        rig.typedPath.behaviour = .lostBeforeTheRelay
        rig.session.setDraft("no flights before 9")
        let id = try await rig.send()
        XCTAssertEqual(rig.session.typed.notice, .unconfirmed)
        XCTAssertEqual(rig.typedPath.attempts.count, 1)
        XCTAssertTrue(rig.typedPath.relay.saved.isEmpty)
        XCTAssertTrue(rig.typedSavedEvents.isEmpty)
        XCTAssertFalse(rig.typedPath.relay.liveAnswer(to: "which flight?").contains("no flights before 9"))

        rig.typedPath.behaviour = .delivers
        let again = try await rig.send()
        XCTAssertEqual(again, id)
        rig.flushReceipts()
        XCTAssertEqual(rig.typedPath.relay.saved.map(\.text), ["no flights before 9"])
        XCTAssertTrue(rig.typedPath.relay.liveAnswer(to: "which flight?").contains("no flights before 9"))
    }

    func testLosingTheVoicePathLeavesTheCallWorkShareAndMuteAloneAndResendNeedsASecondPress() async throws {
        let rig = await typingRig(video: true)
        rig.workStarted()
        rig.session.startShare(.camera)
        rig.answerLastControl(#"{"status":"applied","stoppedCallIds":[]}"#)
        rig.session.setMuted(true)
        let brokerFrames = rig.broker.sent.count
        rig.session.setDraft("no flights before 9")
        let first = try await rig.send()

        rig.voicePathDrops()
        XCTAssertEqual(rig.session.phase, .live)
        XCTAssertEqual(Array(rig.session.work.keys), ["d_watch"])
        XCTAssertEqual(rig.media.attached, .camera)
        XCTAssertFalse(rig.media.isClosed)
        XCTAssertTrue(rig.session.isMuted)
        XCTAssertFalse(rig.media.isMicrophoneEnabled)
        XCTAssertEqual(rig.broker.sent.count, brokerFrames)
        XCTAssertNil(rig.session.typed.maxChars)
        XCTAssertFalse(rig.session.canSendTyped)
        XCTAssertEqual(rig.session.typed.notice, .unconfirmed)
        XCTAssertEqual(rig.session.draft, "no flights before 9")

        rig.typedReady()
        XCTAssertNil(rig.session.sendTyped(), "the first press only warns: the relay forgot the first attempt")
        XCTAssertEqual(rig.session.typed.notice, .mayBeSent)
        XCTAssertEqual(rig.typedPath.attempts.count, 1)

        let second = try await rig.send()
        XCTAssertNotEqual(second, first)
        rig.flushReceipts()
        XCTAssertEqual(rig.session.draft, "")
        XCTAssertEqual(rig.typedPath.relay.saved.count, 2, "both attempts were saved: that is why the second press is deliberate")
    }

    // MARK: The call ends with a message in doubt

    func testACallEndingWithAnUnconfirmedMessageOffersItAndTheNextCallStartsCleanOnceChatTookIt() async throws {
        let rig = await typingRig()
        rig.session.setDraft("no flights before 9")
        await rig.sendTyped()
        rig.session.hangUp()
        assertPressesInDoubt(rig.lastHandoff, pressed: ["no flights before 9"], .unconfirmed)
        XCTAssertEqual(rig.session.draft, "no flights before 9", "the offer is not the handoff: Chat has not taken the words yet")
        XCTAssertEqual(rig.session.typedHolds.count, 1)

        rig.confirmLastHandoff()
        XCTAssertEqual(rig.session.draft, "")
        XCTAssertTrue(rig.session.typedHolds.isEmpty)

        rig.broker.replies = [Rig.ready(epoch: 2)]
        await rig.session.start()
        rig.typedReady()
        XCTAssertNil(rig.session.typed.notice)
        XCTAssertNil(rig.session.typed.uncertaintyNotice, "the warning travelled with the handoff, not into the next call")
        XCTAssertFalse(rig.session.typed.isSending)
        XCTAssertEqual(rig.typedPath.attempts.count, 1, "nothing was resent by the new call")
    }

    func testASavedMessageLeavesNothingToHandOver() async {
        let rig = await typingRig()
        rig.session.setDraft("no flights before 9")
        await rig.sendTyped()
        rig.flushReceipts()
        rig.session.hangUp()
        XCTAssertNil(rig.lastHandoff)
    }

    func testALostTransportKeepsTheUnsentWordsUntilTheHostGivesUpResuming() async {
        let rig = await typingRig()
        rig.session.setDraft("no flights before 9, and")
        rig.session.transportLost()
        XCTAssertEqual(rig.session.phase, .ended)
        XCTAssertNil(rig.lastHandoff, "the same conversation may still resume")
        rig.session.abandonResumption()
        XCTAssertEqual(rig.lastHandoff, VoiceTypedHandoff(draft: "no flights before 9, and", notice: nil))
        XCTAssertEqual(rig.lastOffer?.conversationID, "js-1")
    }

    // MARK: Reconnecting the same conversation

    func testAReconnectableEndKeepsAMessageInDoubtSoTheResumedCallWarnsBeforeResending() async throws {
        let rig = await typingRig()
        rig.typedPath.behaviour = .writesThenFails
        rig.session.setDraft("no flights before 9")
        let first = try await rig.send()
        XCTAssertEqual(rig.session.typed.notice, .unconfirmed)

        rig.session.transportLost()
        rig.typedPath.drop()
        XCTAssertTrue(rig.handoffOffers.isEmpty, "a resumable end hands nothing over")
        XCTAssertEqual(rig.session.draft, "no flights before 9", "a reconnect does not take the words out of the box")
        XCTAssertEqual(rig.session.typedHolds.map(\.clientMessageID), [first], "the press keeps its original id")

        rig.typedPath.behaviour = .delivers
        rig.broker.replies = [Rig.ready(epoch: 2)]
        await rig.session.start()
        XCTAssertFalse(rig.session.canSendTyped, "typing needs a fresh ready on the resumed call")
        rig.typedReady()
        XCTAssertNil(rig.session.sendTyped(), "the same conversation: the first press only warns")
        XCTAssertEqual(rig.session.typed.notice, .mayBeSent)
        XCTAssertEqual(rig.typedPath.attempts.count, 1)

        let second = try await rig.send()
        XCTAssertNotEqual(second, first)
        rig.flushReceipts()
        XCTAssertEqual(rig.session.draft, "")
        XCTAssertEqual(rig.typedPath.relay.saved.count, 2, "the first attempt was saved after all: that is why the second press is deliberate")
        XCTAssertEqual(rig.session.typedHolds.map(\.clientMessageID), [first], "a resend under a fresh id is not proof about the first press")
        rig.session.hangUp()
        assertPressesInDoubt(rig.lastHandoff, pressed: ["no flights before 9"], .unconfirmed, ids: [first], "the first press is still in doubt at the end")
    }

    func testAReceiptOrReadyStampedWithTheEndedCallsBindingIsDroppedAfterTheReconnect() async throws {
        let rig = await typingRig()
        let ended = rig.binding
        rig.session.setDraft("no flights before 9")
        let first = try await rig.send()
        rig.session.transportLost()

        rig.broker.replies = [Rig.ready(epoch: 2)]
        await rig.session.start()
        rig.typedReady(binding: ended)
        XCTAssertFalse(rig.session.typed.isAvailable, "the ended call's announcement does not open typing on the new one")
        rig.typedReady()
        rig.deliverTyped(SimulatedConversation.accepted(first), binding: ended)
        XCTAssertTrue(rig.typedSavedEvents.isEmpty)
        XCTAssertEqual(rig.session.draft, "no flights before 9", "a replayed receipt for the old call clears nothing")
        XCTAssertEqual(rig.typedPath.attempts.count, 1, "and resends nothing")
    }

    func testAnotherConversationStartsTheTypedSideCleanButKeepsTheDraft() async throws {
        let rig = await typingRig()
        rig.typedPath.behaviour = .writesThenFails
        rig.session.setDraft("no flights before 9")
        try await rig.send()
        rig.session.transportLost()

        rig.typedPath.behaviour = .delivers
        rig.broker.replies = [Rig.ready(epoch: 1, session: "js-2")]
        await rig.session.start()
        rig.typedReady()
        XCTAssertNil(rig.session.typed.uncertaintyNotice, "a message in doubt in an earlier conversation does not gate this one")
        XCTAssertEqual(rig.session.draft, "no flights before 9")
        try await rig.send()
        XCTAssertEqual(rig.typedPath.attempts.count, 2, "sent on the first press, with no warning")
    }

    // MARK: The Chat a call started from, and what the server holds

    /// A signed-in call (owner 1, session 7) whose Chat has named itself, or none, before Voice opens. The conversation id is
    /// the server's own kind: a positive decimal number, the only kind the exact lookup can ask about.
    private func staged(_ origin: VoiceHeldPress.LaunchOrigin?, conversation: String = "12") async -> Rig {
        let rig = Rig(typedOwner: "owner-1", typedOwnerEpoch: 7)
        rig.session.stageLaunchOrigin(origin)
        rig.broker.replies = [Rig.ready(session: conversation)]
        await rig.session.start()
        rig.typedReady()
        return rig
    }

    func testTheChatTheCallStartedFromRidesOnEveryPressAndIsNeverInferred() async throws {
        let chat = try XCTUnwrap(VoiceHeldPress.LaunchOrigin(epoch: 7, chatSessionID: "5"))
        let rig = await staged(chat)
        rig.typedPath.behaviour = .writesThenFails
        rig.session.setDraft("no flights before 9")
        let first = try await rig.send()
        rig.session.setDraft("and a window seat")
        let second = try await rig.send()
        rig.session.hangUp()
        let held = try XCTUnwrap(rig.lastHandoff).presses.compactMap(\.held)
        XCTAssertEqual(held.map(\.clientMessageID), [first, second])
        XCTAssertEqual(held.map { $0.originChatSessionID(epoch: 7) }, ["5", "5"], "both presses go back to the Chat the call began in")
        XCTAssertEqual(held.map { $0.originChatSessionID(epoch: 8) }, [nil, nil], "another sign-in names no Chat")

        // Home, an Intent, another sign-in and a Chat named after the call began all name no Chat: the one open at the end is never taken.
        let otherSignIn = try XCTUnwrap(VoiceHeldPress.LaunchOrigin(epoch: 8, chatSessionID: "5"))
        let midCall = await Rig.live(typedOwner: "owner-1", typedOwnerEpoch: 7)
        midCall.typedReady()
        midCall.session.stageLaunchOrigin(chat)
        let calls = [("nothing staged", await staged(nil)), ("another sign-in", await staged(otherSignIn)), ("staged mid-call", midCall)]
        for (name, call) in calls {
            call.typedPath.behaviour = .writesThenFails
            call.session.setDraft("no flights before 9")
            try await call.send()
            call.session.hangUp()
            let press = try XCTUnwrap(call.lastHandoff?.presses.compactMap(\.held).first, name)
            XCTAssertNil(press.originChatSessionID(epoch: 7), name)
            XCTAssertNil(press.originChatSessionID(epoch: 8), name)
        }
    }

    func testAResumedCallKeepsItsChatAndANewConversationTakesOnlyTheOneStagedForIt() async throws {
        let chat = try XCTUnwrap(VoiceHeldPress.LaunchOrigin(epoch: 7, chatSessionID: "5"))
        let next = try XCTUnwrap(VoiceHeldPress.LaunchOrigin(epoch: 7, chatSessionID: "6"))
        let rig = await staged(chat)
        rig.typedPath.behaviour = .writesThenFails
        rig.session.setDraft("no flights before 9")
        try await rig.send()
        rig.session.transportLost()
        rig.typedPath.drop()
        rig.session.stageLaunchOrigin(next)

        rig.broker.replies = [Rig.ready(epoch: 2, session: "12")]
        await rig.session.start()
        rig.typedReady()
        rig.session.setDraft("and a window seat")
        try await rig.send()
        XCTAssertEqual(rig.session.typedHolds.map(\.launchOrigin), [chat, chat], "the same conversation, resumed, is still the one begun from that Chat")

        rig.session.hangUp()
        rig.session.stageLaunchOrigin(next)
        rig.broker.replies = [Rig.ready(epoch: 1, session: "13")]
        await rig.session.start()
        rig.typedReady()
        rig.session.setDraft("a different question")
        try await rig.send()
        XCTAssertEqual(rig.session.typedHolds.last?.launchOrigin, next)
        XCTAssertEqual(rig.session.typedHolds.last?.conversationID, "13")
    }

    private func jarvisMessage(_ id: String, conversation: String = "12") throws -> ChatHistoryMessage {
        let row: [String: Any] = [
            "id": id, "sessionId": conversation, "channel": "voice", "language": "en", "role": "jarvis", "text": "Done",
            "at": "2026-11-22T12:00:00Z", "interrupted": false, "toolCalls": [], "attachments": [],
        ]
        let body = try JSONSerialization.data(withJSONObject: ["messages": [row]])
        return try JSONDecoder().decode(ChatHistoryPage.self, from: body).messages[0]
    }

    func testTheServersOwnRecordSettlesOnlyThePressItNamesAndReadingNothingNeverDoes() async throws {
        let rig = await staged(VoiceHeldPress.LaunchOrigin(epoch: 7, chatSessionID: "5"))
        rig.typedPath.behaviour = .writesThenFails
        rig.session.setDraft("no flights before 9")
        let first = try await rig.send()
        rig.session.setDraft("and a window seat")
        let second = try await rig.send()
        rig.session.hangUp()
        let attempts = rig.typedPath.attempts.count

        func record(
            _ id: String, conversation: String = "12", answer: String? = nil, dispatch: ChatStoredSubmissionDispatch? = nil
        ) throws -> StoredSubmission {
            StoredSubmission(
                submissionID: try XCTUnwrap(ChatSubmissionID(id)), kind: .voice, channel: .voice, sessionID: conversation,
                messageID: "88", sourceTurnID: "88", answerMessageID: answer, dispatch: dispatch)
        }
        func check(
            _ lookup: @escaping @Sendable (StoredSubmissionExpectation) -> StoredSubmissionLookup, answer: ChatHistoryMessage? = nil
        ) async -> [String: VoicePressOutcome] {
            await rig.session.reconcileTyped(
                checking: lookup, readPage: { _, _ in nil }, readMessage: { _, id in answer?.id == id ? answer : nil })
        }
        let both = [first, second]

        let unanswered: [StoredSubmissionLookup.Reason] = [.notFound, .conflict, .unavailable, .refused, .unreadable, .failed]
        for reason in unanswered {
            let outcomes = await check { _ in .unknown(reason) }
            XCTAssertTrue(outcomes.isEmpty, "\(reason)")
            XCTAssertEqual(rig.session.typedHolds.map(\.clientMessageID), both, "\(reason): reading nothing never means nothing was stored")
        }

        // The server's own "stored, never handed to the model" is not a settled press either: the owner's Retry in Chat decides.
        let never = try record(second, dispatch: .undispatched)
        var outcomes = await check { $0.submissionID.rawValue == second ? .stored(never) : .unknown(.notFound) }
        XCTAssertEqual(outcomes[second], .neverHandedToModel(never.voiceReceipt))
        XCTAssertEqual(rig.session.typedHolds.map(\.clientMessageID), both)

        // A record of another conversation is not this press's.
        let elsewhere = try record(first, conversation: "13")
        outcomes = await check { $0.submissionID.rawValue == first ? .stored(elsewhere) : .unknown(.notFound) }
        XCTAssertEqual(rig.session.typedHolds.map(\.clientMessageID), both)

        // What the server holds for the first press settles that one only, finds its answer by id, and sends nothing.
        let found = try record(first, answer: "89")
        outcomes = await check({ $0.submissionID.rawValue == first ? .stored(found) : .unknown(.notFound) }, answer: try jarvisMessage("89"))
        XCTAssertEqual(outcomes[first], .stored(found.voiceReceipt, answerMessageID: "89"))
        XCTAssertNil(outcomes[second])
        XCTAssertEqual(rig.session.typedHolds.map(\.clientMessageID), [second])
        XCTAssertEqual(rig.typedSavedEvents, [.typedSaved(text: "no flights before 9", messageID: "88")])
        XCTAssertEqual(rig.session.draft, "and a window seat", "the words still held are still in the box")
        XCTAssertEqual(rig.typedPath.attempts.count, attempts, "reading the server resends nothing")
        XCTAssertTrue(rig.reachedLiveEvents.isEmpty, "and is never evidence for cutting speech")
    }

    // MARK: Held presses, authoritative proof and the timeout notice

    func testAHoldKeepsItsOriginalIdWordsAndCallAndAnOldGrantsDelayedReceiptSettlesNothing() async throws {
        let rig = await typingRig()
        rig.typedPath.behaviour = .writesThenFails
        rig.session.setDraft("no flights before 9")
        let first = try await rig.send()
        let oldCall = rig.binding
        rig.session.transportLost()

        // The broker replaced the grant on the same epoch: a new call, so typing needs a fresh ready.
        rig.broker.replies = [Rig.ready(epoch: 1, grantId: "grant-2")]
        await rig.session.start()
        XCTAssertNotEqual(rig.binding, oldCall)
        XCTAssertFalse(rig.session.canSendTyped)
        rig.typedReady()

        let hold = try XCTUnwrap(rig.session.typedHolds.first)
        XCTAssertEqual(hold.clientMessageID, first)
        XCTAssertEqual(hold.text, "no flights before 9")
        XCTAssertEqual(hold.conversationID, "js-1")
        XCTAssertEqual(hold.binding, oldCall)

        rig.deliverTyped(SimulatedConversation.accepted(first), binding: oldCall)
        rig.deliverTyped(SimulatedConversation.accepted(first))
        XCTAssertTrue(rig.typedSavedEvents.isEmpty, "a receipt of the replaced grant, however it is stamped, settles nothing")
        XCTAssertEqual(rig.session.draft, "no flights before 9")
        XCTAssertEqual(rig.session.typedHolds.count, 1)
    }

    func testALateReceiptOfTheOriginalPressOnTheSameCallSettlesItAndClearsOnlyAMatchingDraft() async throws {
        let rig = await typingRig()
        rig.session.setDraft("no flights before 9")
        let first = try await rig.send()
        rig.voicePathDrops()
        rig.session.setDraft("no flights before 9, and a window seat")

        rig.deliverTyped(SimulatedConversation.accepted(first))
        XCTAssertEqual(rig.typedSavedEvents, [.typedSaved(text: "no flights before 9", messageID: "m1")])
        XCTAssertEqual(rig.session.draft, "no flights before 9, and a window seat", "Dan's later edit stays")
        XCTAssertTrue(rig.session.typedHolds.isEmpty)
        XCTAssertNil(rig.session.typed.notice)
        XCTAssertEqual(rig.session.typedSpeech(messageID: "m1"), .unknown, "saved, and nothing says it was voiced")
    }

    func testOnlyAuthoritativeProofOfTheOriginalPressSettlesAHoldAndANewIdOrIdenticalWordsNever() async throws {
        let rig = await Rig.live(typedOwner: "owner-1", typedOwnerEpoch: 7)
        rig.typedReady()
        rig.typedPath.behaviour = .lostBeforeTheRelay
        rig.session.setDraft("no flights before 9")
        let first = try await rig.send()
        rig.voicePathDrops()
        rig.typedReady()
        rig.typedPath.behaviour = .delivers
        XCTAssertNil(rig.session.sendTyped(), "warns first")
        let second = try await rig.send()
        rig.flushReceipts()
        XCTAssertNotEqual(second, first)
        XCTAssertEqual(rig.typedPath.relay.saved.map(\.text), ["no flights before 9"], "the same words were saved once, under the second id")
        XCTAssertEqual(rig.session.typedHolds.map(\.clientMessageID), [first], "a resend under a fresh id proves nothing about the first press")
        let attempts = rig.typedPath.attempts.count

        func proof(
            owner: String = "owner-1", conversation: String = "js-1", id: String? = nil, root: String? = "turn-1", epoch: Int? = 7
        ) -> LiveTypedProof {
            LiveTypedProof(
                owner: owner, conversationID: conversation, clientMessageID: id ?? first, messageID: "m0", sourceTurnID: root, epoch: epoch)
        }
        XCTAssertFalse(rig.session.reconcileTyped(proof(owner: "owner-2")))
        XCTAssertFalse(rig.session.reconcileTyped(proof(conversation: "js-2")))
        XCTAssertFalse(rig.session.reconcileTyped(proof(id: second)), "the second press is not the first")
        XCTAssertFalse(rig.session.reconcileTyped(proof(id: "never-pressed")))
        XCTAssertFalse(rig.session.reconcileTyped(proof(root: nil)), "storage must say which turn it stored the press under")
        XCTAssertFalse(rig.session.reconcileTyped(proof(root: "")))
        XCTAssertFalse(rig.session.reconcileTyped(proof(epoch: nil)), "a proof read for no signed-in session proves nothing")
        XCTAssertFalse(rig.session.reconcileTyped(proof(epoch: 8)), "a proof read for another signed-in session is stale")
        XCTAssertEqual(rig.session.typedHolds.count, 1)

        rig.session.setDraft("no flights before 9")
        XCTAssertTrue(rig.session.reconcileTyped(proof(id: first.uppercased())), "the id is the press's own in any letter case")
        XCTAssertFalse(rig.session.reconcileTyped(proof()), "proof counts once")
        XCTAssertTrue(rig.session.typedHolds.isEmpty)
        XCTAssertEqual(rig.session.draft, "no flights before 9", "the same words typed again are a new message that the first press's proof does not own")
        XCTAssertEqual(rig.typedSavedEvents.last, .typedSaved(text: "no flights before 9", messageID: "m0"))
        XCTAssertEqual(rig.session.typedSpeech(messageID: "m0"), .unknown)
        XCTAssertEqual(rig.typedPath.attempts.count, attempts, "proof sends and replays nothing")
        XCTAssertTrue(rig.reachedLiveEvents.isEmpty, "and it is never evidence for cutting speech")

        let unowned = await Rig.live()
        unowned.typedReady()
        unowned.typedPath.behaviour = .writesThenFails
        unowned.session.setDraft("x")
        let id = try await unowned.send()
        XCTAssertFalse(unowned.session.reconcileTyped(
            LiveTypedProof(owner: "owner-1", conversationID: "js-1", clientMessageID: id, messageID: "m0", sourceTurnID: "turn-1", epoch: 7)),
            "no signed-in owner, no proof")
    }

    func testProofThatArrivesWhileThePressIsStillWaitingIsKeptAndAppliedOnlyWhenThePressStopsWaiting() async throws {
        func pressed() async throws -> (Rig, String) {
            let rig = await Rig.live(typedOwner: "owner-1", typedOwnerEpoch: 7)
            rig.typedReady()
            rig.session.setDraft("no flights before 9")
            return (rig, try await rig.send())
        }
        func proof(_ id: String) -> LiveTypedProof {
            LiveTypedProof(owner: "owner-1", conversationID: "js-1", clientMessageID: id, messageID: "m-9", sourceTurnID: "turn-9", epoch: 7)
        }

        for stops in ["the receipt timer runs out", "the voice path drops"] {
            let (rig, id) = try await pressed()
            XCTAssertEqual(rig.session.typedPendingMessageID, id)
            XCTAssertTrue(rig.session.reconcileTyped(proof(id)), "taken, and kept for the moment the press stops waiting")
            XCTAssertEqual(rig.session.typedHolds.count, 1, "the press still owns its timer: \(stops)")
            XCTAssertEqual(rig.session.draft, "no flights before 9")
            XCTAssertEqual(rig.session.typedPendingMessageID, id)
            XCTAssertTrue(rig.typedSavedEvents.isEmpty)

            if stops == "the voice path drops" { rig.voicePathDrops() } else { rig.session.typedReceiptTimedOut(id) }
            XCTAssertTrue(rig.session.typedHolds.isEmpty, stops)
            XCTAssertEqual(rig.session.draft, "")
            XCTAssertEqual(rig.typedSavedEvents, [.typedSaved(text: "no flights before 9", messageID: "m-9")])
            XCTAssertEqual(rig.session.typedSpeech(messageID: "m-9"), .unknown, "stored, and nothing says it was voiced")
            XCTAssertEqual(rig.typedPath.attempts.count, 1, "proof resends nothing")
            XCTAssertTrue(rig.reachedLiveEvents.isEmpty)
        }

        // The relay's own receipt answering first makes the kept proof unnecessary: it settles once.
        let (rig, id) = try await pressed()
        XCTAssertTrue(rig.session.reconcileTyped(proof(id)))
        rig.flushReceipts()
        XCTAssertEqual(rig.typedSavedEvents, [.typedSaved(text: "no flights before 9", messageID: "m1")])
        rig.session.typedReceiptTimedOut(id)
        rig.voicePathDrops()
        XCTAssertEqual(rig.typedSavedEvents.count, 1)
        XCTAssertTrue(rig.session.typedHolds.isEmpty)
    }

    func testAnEarlierPressesLateReceiptSettlesOnlyThatPressAndNeverEndsALaterPressesTimer() async throws {
        let rig = await typingRig()
        rig.session.setDraft("no flights before 9")
        let a = try await rig.send()
        rig.session.typedReceiptTimedOut(a)
        rig.session.setDraft("a window seat")
        let b = try await rig.send()
        XCTAssertNotEqual(a, b)
        XCTAssertEqual(rig.session.typedPendingMessageID, b)

        let receipts = rig.typedPath.takeReceipts()
        XCTAssertEqual(receipts.count, 2)
        rig.deliverTyped(receipts[0])
        XCTAssertEqual(rig.typedSavedEvents, [.typedSaved(text: "no flights before 9", messageID: "m1")])
        XCTAssertEqual(rig.session.draft, "a window seat", "B's words are not A's draft")
        XCTAssertEqual(rig.session.typedPendingMessageID, b, "A's receipt does not stop B's timer")
        XCTAssertEqual(rig.session.typedHolds.map(\.clientMessageID), [b])

        rig.deliverTyped(receipts[1])
        XCTAssertEqual(rig.session.draft, "")
        XCTAssertNil(rig.session.typedPendingMessageID)
        XCTAssertTrue(rig.session.typedHolds.isEmpty)
        XCTAssertEqual(rig.typedSavedEvents.count, 2)
    }

    func testAnUntouchedRetryReusesItsIdAndEditingAwayAndBackIsANewMessageThatLeavesTheFirstInDoubt() async throws {
        let rig = await typingRig()
        rig.session.setDraft("no flights before 9")
        let a = try await rig.send()
        rig.session.typedReceiptTimedOut(a)
        let retry = try await rig.send()
        XCTAssertEqual(retry, a, "the draft is exactly as the press left it: Dan's deliberate retry")
        XCTAssertEqual(rig.session.typedHolds.count, 1)
        rig.session.typedReceiptTimedOut(retry)

        rig.session.setDraft("no flights before 9, or")
        rig.session.setDraft("no flights before 9")
        let b = try await rig.send()
        XCTAssertNotEqual(b, a, "the same words after an edit are a new message, not the press that was sent")
        XCTAssertEqual(rig.session.typedHolds.map(\.clientMessageID), [a, b])
        XCTAssertEqual(rig.typedPath.relay.saved.map(\.text), ["no flights before 9", "no flights before 9"])

        // B's receipt settles B only. A stays in doubt with its own identity, and a later draft is untouched by it.
        let receipts = rig.typedPath.takeReceipts()
        let forA = try XCTUnwrap(receipts.first)
        let forB = try XCTUnwrap(receipts.last)
        rig.deliverTyped(forB)
        XCTAssertEqual(rig.session.draft, "")
        XCTAssertEqual(rig.session.typedHolds.map(\.clientMessageID), [a])
        rig.session.setDraft("something else")
        rig.deliverTyped(forA)
        XCTAssertEqual(rig.session.draft, "something else")
        XCTAssertTrue(rig.session.typedHolds.isEmpty)
        XCTAssertEqual(rig.typedSavedEvents.count, 2, "each press was saved by its own receipt")
    }

    func testAnEndHandsEachPressInDoubtOverUnderItsOwnIdAndNeverAsTheBoxsWords() async throws {
        let rig = await typingRig()
        rig.typedPath.behaviour = .writesThenFails
        rig.session.setDraft("no flights before 9")
        let a = try await rig.send()
        rig.session.setDraft("no flights before 9, or")
        rig.session.setDraft("no flights before 9")
        let b = try await rig.send()
        rig.session.hangUp()

        let offer = try XCTUnwrap(rig.lastOffer)
        XCTAssertEqual(offer.holds.map(\.clientMessageID), [a, b])
        assertPressesInDoubt(offer.handoff, pressed: ["no flights before 9", "no flights before 9"], .unconfirmed, ids: [a, b])
        XCTAssertEqual(offer.handoff.text, "", "the presses travel as presses, so a second press is not merged into the first one's words")
    }

    func testAPressInAnEarlierConversationStaysThereAndOnlyItsOwnConversationAndSignedInSessionSettleIt() async throws {
        let rig = await Rig.live(typedOwner: "owner-1", typedOwnerEpoch: 7)
        rig.typedReady()
        rig.typedPath.behaviour = .writesThenFails
        rig.session.setDraft("no flights before 9")
        let a = try await rig.send()
        rig.session.transportLost()

        rig.typedPath.behaviour = .delivers
        rig.broker.replies = [Rig.ready(epoch: 1, session: "js-2")]
        await rig.session.start()
        rig.typedReady()
        let b = try await rig.send()
        XCTAssertNotEqual(a, b, "another conversation is never the first press's retry")
        XCTAssertEqual(rig.session.typedHolds.map(\.conversationID), ["js-1", "js-2"])

        func proof(conversation: String = "js-1", epoch: Int = 7) -> LiveTypedProof {
            LiveTypedProof(owner: "owner-1", conversationID: conversation, clientMessageID: a, messageID: "m-9", sourceTurnID: "turn-9", epoch: epoch)
        }
        XCTAssertFalse(rig.session.reconcileTyped(proof(conversation: "js-2")), "this id was pressed in js-1")
        XCTAssertFalse(rig.session.reconcileTyped(proof(epoch: 8)), "another signed-in session")
        XCTAssertEqual(rig.session.typedHolds.count, 2)

        XCTAssertTrue(rig.session.reconcileTyped(proof()))
        XCTAssertEqual(rig.session.typedHolds.map(\.clientMessageID), [b])
        XCTAssertEqual(rig.session.draft, "no flights before 9", "the draft is the second press's, which has no receipt yet")
        rig.deliverTyped(try XCTUnwrap(rig.typedPath.takeReceipts().last))
        XCTAssertEqual(rig.session.draft, "")
        XCTAssertTrue(rig.session.typedHolds.isEmpty)
        XCTAssertEqual(rig.typedSavedEvents.count, 2)
    }

    func testNoNumberOfPressesInDoubtOrSavedMessagesStopsANewPressOrLosesEarlierEvidence() async throws {
        let rig = await Rig.live(typedOwner: "owner-1", typedOwnerEpoch: 7)
        rig.typedReady()
        rig.typedPath.behaviour = .writesThenFails
        var ids: [String] = []
        for number in 0..<40 {
            rig.session.setDraft("press \(number)")
            XCTAssertTrue(rig.session.canSendTyped, "press \(number) is offered however many earlier ones have no outcome")
            ids.append(try await rig.send())
        }
        XCTAssertEqual(rig.session.typedHolds.map(\.clientMessageID), ids, "none was dropped to make room, oldest first")

        // Another owner's session has its own presses: it is neither blocked by these nor able to settle them.
        let other = await Rig.live(typedOwner: "owner-2", typedOwnerEpoch: 9)
        other.typedReady()
        other.session.setDraft("hello")
        XCTAssertTrue(other.session.canSendTyped)
        XCTAssertTrue(other.session.typedHolds.isEmpty)
        let proof = LiveTypedProof(
            owner: "owner-1", conversationID: "js-1", clientMessageID: ids[0], messageID: "m-9", sourceTurnID: "turn-9", epoch: 7)
        XCTAssertFalse(other.session.reconcileTyped(proof), "another owner's session takes no proof of these presses")
        XCTAssertEqual(rig.session.typedHolds.count, 40)

        // The earliest press can still be settled by its own proof, and only it leaves.
        XCTAssertTrue(rig.session.reconcileTyped(proof))
        XCTAssertEqual(rig.session.typedHolds.map(\.clientMessageID), Array(ids.dropFirst()))
        rig.session.hangUp()
        XCTAssertEqual(rig.lastOffer?.holds.map(\.clientMessageID), Array(ids.dropFirst()), "the end hands over every one that is left")
        XCTAssertEqual(rig.lastOffer?.handoff.presses.count, 39)

        let saved = await typingRig()
        for number in 0..<70 {
            saved.session.setDraft("saved \(number)")
            _ = try await saved.send()
            saved.flushReceipts()
        }
        XCTAssertEqual(saved.typedSavedEvents.count, 70)
        saved.deliverTyped(SimulatedConversation.replyUnavailable("m1", "ambiguous"))
        XCTAssertEqual(saved.session.typedReplyNotices.map(\.messageID), ["m1"], "the oldest message's notice is not lost to the newer ones")
        saved.reachedLive("m2")
        XCTAssertEqual(saved.reachedLiveEvents.count, 1, "nor is the proof that Live received the second message")
        saved.session.setDraft("one more")
        XCTAssertTrue(saved.session.canSendTyped)
    }

    func testAnEndOffersTheUncertaintyEvenWithTheBoxEditedAndConfirmingKeepsALaterEdit() async throws {
        let rig = await typingRig()
        rig.typedPath.behaviour = .writesThenFails
        rig.session.setDraft("no flights before 9")
        _ = try await rig.send()
        rig.session.setDraft("")
        rig.session.hangUp()
        assertPressesInDoubt(rig.lastHandoff, pressed: ["no flights before 9"], .unconfirmed, "the press is in doubt whatever the box says")

        rig.session.setDraft("a later thought")
        rig.confirmLastHandoff()
        XCTAssertEqual(rig.session.draft, "a later thought")
        XCTAssertTrue(rig.session.typedHolds.isEmpty)
        rig.session.abandonResumption()
        XCTAssertEqual(rig.handoffOffers.count, 1)
    }

    func testAReplyNoticeBelongsToTheMessageItNamesEvenWhenALaterOneWasAcceptedFirst() async throws {
        let rig = await typingRig()
        rig.session.setDraft("one")
        await rig.sendTyped()
        rig.flushReceipts()
        rig.session.setDraft("two")
        await rig.sendTyped()
        rig.flushReceipts()
        XCTAssertEqual(rig.typedSavedEvents.map { if case let .typedSaved(_, id) = $0 { id } else { "" } }, ["m1", "m2"])
        rig.workStarted()
        rig.lookupStarted("m2")

        rig.deliverTyped(SimulatedConversation.replyUnavailable("m1", "ambiguous"))
        XCTAssertEqual(
            rig.session.typedReplyNotices, [LiveReplyNotice(messageID: "m1", reason: .ambiguous, conversationID: "js-1")],
            "A's notice is A's, in A's conversation, although B was accepted since")
        XCTAssertNil(rig.session.typed.notice, "ambiguous is uncertainty about the reply, never the core's definite no reply")
        XCTAssertTrue(rig.session.typedUnanswered.isEmpty)
        XCTAssertEqual(rig.session.typedSpeech(messageID: "m1"), .unknown)
        XCTAssertEqual(rig.session.typedSpeech(messageID: "m2"), .unknown, "B's own state is untouched")
        XCTAssertEqual(rig.session.hostLookups.map(\.callId), ["typed_m2"], "and so is its running lookup")
        XCTAssertEqual(Array(rig.session.work.keys), ["d_watch"])

        // Once per message, whichever reason says it, and never a notice for a message this connection did not accept.
        rig.deliverTyped(SimulatedConversation.replyUnavailable("m1", "ambiguous"))
        rig.deliverTyped(SimulatedConversation.replyUnavailable("m1", "timeout"))
        rig.deliverTyped(SimulatedConversation.replyUnavailable("m9", "ambiguous"))
        XCTAssertEqual(rig.session.typedReplyNotices.map(\.messageID), ["m1"])
        XCTAssertNil(rig.session.typed.notice)

        rig.deliverTyped(SimulatedConversation.replyUnavailable("m2", "ambiguous"))
        XCTAssertEqual(rig.session.typedReplyNotices.map(\.messageID), ["m1", "m2"])
        XCTAssertNil(rig.session.typed.notice, "even the newest message's ambiguous notice is not a no reply")
        XCTAssertEqual(rig.events.filter { if case .replyUnavailable = $0 { true } else { false } }.count, 2)
    }

    func testATimeoutNoticeForAnEarlierMessageIsItsOwnAndTheNewestMessageKeepsItsState() async throws {
        let rig = await typingRig()
        rig.session.setDraft("one")
        await rig.sendTyped()
        rig.flushReceipts()
        rig.session.setDraft("two")
        await rig.sendTyped()
        rig.flushReceipts()

        rig.deliverTyped(SimulatedConversation.replyUnavailable("m1", "timeout"))
        XCTAssertNil(rig.session.typed.notice, "the core reads a notice for the newest accepted message only")
        XCTAssertEqual(rig.session.typedUnanswered, ["m1"], "A's no reply is recorded under A")
        XCTAssertEqual(rig.session.typedSpeech(messageID: "m1"), LiveTypedSpeech.none)
        XCTAssertEqual(rig.session.typedSpeech(messageID: "m2"), .unknown)

        rig.deliverTyped(SimulatedConversation.replyUnavailable("m2", "timeout"))
        XCTAssertEqual(rig.session.typed.notice, .unanswered)
        XCTAssertEqual(rig.session.typedUnanswered, ["m1", "m2"])

        rig.session.dismissTypedNotice()
        rig.deliverTyped(SimulatedConversation.replyUnavailable("m2", "timeout"))
        XCTAssertNil(rig.session.typed.notice, "a repeat is ignored")
        XCTAssertEqual(rig.session.typedUnanswered, ["m1", "m2"])
        XCTAssertEqual(rig.session.typedReplyNotices.count, 2)
    }

    func testALaterExactLinkedAnswerRetiresTheNoticeAndNothingElseDoes() async throws {
        let rig = await Rig.live(typedOwner: "owner-1", typedOwnerEpoch: 7)
        rig.typedReady()
        rig.session.setDraft("one")
        await rig.sendTyped()
        rig.flushReceipts()
        rig.session.setDraft("two")
        await rig.sendTyped()
        rig.flushReceipts()
        rig.deliverTyped(SimulatedConversation.replyUnavailable("m1", "ambiguous"))

        // An edit, a later press, speech, the stored request and an adjacent message are not an answer.
        rig.session.setDraft("three")
        rig.reachedLive("m1")
        XCTAssertEqual(rig.session.typedReplyNotices.map(\.messageID), ["m1"])

        func supersede(
            message: String = "m1", answer: String = "a1", conversation: String = "js-1", owner: String = "owner-1", epoch: Int = 7
        ) -> Bool {
            rig.session.supersedeReplyNotice(
                messageID: message, answerMessageID: answer, conversationID: conversation, owner: owner, epoch: epoch)
        }
        XCTAssertFalse(supersede(owner: "owner-2"), "another account")
        XCTAssertFalse(supersede(epoch: 8), "another signed-in session")
        XCTAssertFalse(supersede(conversation: "js-2"), "another conversation")
        XCTAssertFalse(supersede(answer: "m1"), "the request itself is not its answer")
        XCTAssertFalse(supersede(answer: ""))
        XCTAssertFalse(supersede(message: "m2"), "a message with no notice")
        XCTAssertEqual(rig.session.typedReplyNotices.map(\.messageID), ["m1"])

        XCTAssertTrue(supersede())
        XCTAssertTrue(rig.session.typedReplyNotices.isEmpty)
        XCTAssertFalse(supersede(), "once")
        XCTAssertEqual(rig.session.draft, "three", "it touches no draft")

        rig.deliverTyped(SimulatedConversation.replyUnavailable("m1", "ambiguous"))
        XCTAssertTrue(rig.session.typedReplyNotices.isEmpty, "the message was told once; a repeat never brings it back")
    }

    func testATimeoutNoticeIsTheOnlyEvidenceOfNoSpeechAndAReadyWithABadCapIsIgnored() async throws {
        let rig = await typingRig()
        rig.session.setDraft("one")
        await rig.sendTyped()
        rig.flushReceipts()
        rig.deliverTyped(SimulatedConversation.replyUnavailable("m1", "timeout"))
        XCTAssertEqual(rig.session.typedSpeech(messageID: "m1"), LiveTypedSpeech.none)
        XCTAssertNil(rig.session.typedSpeech(messageID: "never-saved"))

        let capped = await Rig.live()
        for cap in [0, -1, 4_001] {
            capped.typedReady(maxChars: cap)
            XCTAssertFalse(capped.session.typed.isAvailable, "maxChars \(cap) is not an announcement")
        }
        capped.typedReady(maxChars: 4_000)
        XCTAssertTrue(capped.session.typed.isAvailable)
    }

    // MARK: Whether capture is held

    func testCaptureHeldIsReadAtEachPressAndIsNeverTheMute() async throws {
        let rig = await typingRig()
        rig.typedReady(acceptsMicrophoneSuspended: true)
        let presses: [(interrupted: Bool, maps: Bool, muted: Bool)] = [
            (true, false, false), (false, true, false), (true, true, false), (false, false, false), (true, false, true),
        ]
        for (index, press) in presses.enumerated() {
            rig.session.setMuted(press.muted)
            rig.session.setAudioInterrupted(press.interrupted)
            rig.session.setMapsSpeaking(press.maps)
            rig.session.setDraft("word \(index)")
            try await rig.send()
            rig.flushReceipts()
        }
        XCTAssertEqual(rig.typedPath.captureReadings, [true, true, true, false, false],
                       "an interruption or Maps holds capture; running does not; Dan's own mute is a different thing")
        XCTAssertTrue(rig.session.isMuted, "typing never changes the mute")
        XCTAssertTrue(rig.session.isInterrupted, "or lifts an interruption")
    }

    func testTheMicrophoneClaimIsOnTheWireOnlyWhenAdvertisedHeldAndNotMuted() async throws {
        let rig = await typingRig()
        func claimed() -> Bool { rig.typedPath.wire.last!.contains("microphoneSuspended") }

        rig.session.setAudioInterrupted(true)
        rig.session.setDraft("not advertised")
        try await rig.send()
        XCTAssertFalse(claimed(), "this relay's ready did not advertise it")
        rig.flushReceipts()

        rig.typedReady(acceptsMicrophoneSuspended: true)
        rig.session.setDraft("advertised and held")
        try await rig.send()
        #if JARVISCORE_MICROPHONE_CLAIM
        XCTAssertTrue(claimed())
        #else
        XCTAssertFalse(claimed(), "a JarvisCore without the claim cannot carry the key at all")
        #endif
        rig.flushReceipts()

        rig.session.setMuted(true)
        rig.session.setDraft("muted")
        try await rig.send()
        XCTAssertFalse(claimed(), "Dan's mute wins and the claim never carries it")
        rig.flushReceipts()

        rig.session.setMuted(false)
        rig.voicePathDrops()
        rig.session.setDraft("after the drop")
        rig.typedReady()
        try await rig.send()
        XCTAssertFalse(claimed(), "a new connection's ready replaces what the old one advertised")
    }

    // MARK: Nothing on the Live side settles a typed message

    func testNothingOnTheLiveSideSettlesATypedMessage() async {
        let rig = await typingRig(video: true)
        rig.workStarted()
        rig.session.startShare(.screen)
        rig.answerLastControl(#"{"status":"applied","stoppedCallIds":[]}"#)
        rig.session.setDraft("no flights before 9")
        await rig.sendTyped()

        rig.session.cutSpeech()
        rig.answerLastControl(#"{"status":"applied","stoppedCallIds":[]}"#)
        rig.session.stopWork(delegationId: "d_watch")
        rig.answerLastControl(#"{"status":"applied","stoppedCallIds":["c_watch"]}"#)
        rig.workFinished("completed")
        rig.receive("state", #""state":"degraded""#)
        rig.receive("share.revoke", #""source":"screen","reason":"revoked""#)

        XCTAssertTrue(rig.session.typed.isSending, "still waiting: silence and control results are not a receipt")
        XCTAssertTrue(rig.typedSavedEvents.isEmpty)
        XCTAssertEqual(rig.session.draft, "no flights before 9")
        XCTAssertEqual(rig.session.typed.uncertaintyNotice, .unconfirmed)
    }

    // MARK: A saved message with no spoken reply

    func testReplyUnavailableForTheSavedMessageIsShownAndChangesNothingElse() async throws {
        let rig = await typingRig()
        rig.workStarted()
        rig.session.setDraft("no flights before 9")
        await rig.sendTyped()
        rig.flushReceipts()
        let brokerFrames = rig.broker.sent.count

        rig.deliverTyped(SimulatedConversation.replyUnavailable("m1"))
        XCTAssertEqual(rig.session.typed.notice, .unanswered, "saved, but no spoken reply is coming")
        XCTAssertEqual(rig.typedSavedEvents.count, 1, "it stays saved")
        XCTAssertEqual(rig.session.phase, .live)
        XCTAssertEqual(Array(rig.session.work.keys), ["d_watch"])
        XCTAssertEqual(rig.broker.sent.count, brokerFrames)
    }

    func testReplyUnavailableForAnotherMessageOrBindingIsIgnored() async throws {
        let rig = await typingRig()
        rig.session.setDraft("no flights before 9")
        await rig.sendTyped()
        rig.flushReceipts()
        let binding = rig.binding

        rig.deliverTyped(SimulatedConversation.replyUnavailable("m9"))
        rig.deliverTyped(SimulatedConversation.replyUnavailable("m1"), binding: moved(binding, epoch: 1))
        rig.deliverTyped(SimulatedConversation.replyUnavailable("m1"), binding: moved(binding, call: 1))
        rig.deliverTyped(SimulatedConversation.replyUnavailable("m1", "ambiguous"), binding: moved(binding, epoch: 1))
        rig.deliverTyped(SimulatedConversation.replyUnavailable("m1", "ambiguous"), binding: moved(binding, session: "js-2"))
        XCTAssertNil(rig.session.typed.notice)
        XCTAssertTrue(rig.session.typedReplyNotices.isEmpty, "a stale call, epoch, account or message tells nothing")
        XCTAssertTrue(rig.events.filter { if case .replyUnavailable = $0 { true } else { false } }.isEmpty)
    }

    func testReplyUnavailableBeforeAnyMessageWasSavedIsIgnored() async {
        let rig = await typingRig()
        rig.deliverTyped(SimulatedConversation.replyUnavailable("m1"))
        XCTAssertNil(rig.session.typed.notice, "a notice proves nothing without a saved message of this call")
    }

    // MARK: Interrupting the speech that was playing, by identity

    func testSavedWordsCutTheSpeechThatWasPlayingOnlyOnceLiveHasThemAndNothingElseChanges() async throws {
        let rig = await typingRig()
        rig.workStarted()
        rig.session.setMuted(true)
        rig.session.setAudioInterrupted(true)
        let brokerFrames = rig.broker.sent.count
        let micCalls = rig.media.microphoneCalls
        rig.session.setDraft("no flights before 9")
        await rig.sendTyped()
        XCTAssertTrue(rig.media.isPlaybackEnabled, "sending alone silences nothing")
        rig.flushReceipts()

        XCTAssertEqual(rig.typedSavedEvents.count, 1)
        XCTAssertEqual(rig.session.draft, "", "saved is real: the draft is cleared")
        XCTAssertTrue(rig.media.isPlaybackEnabled, "a receipt proves persistence only: Live has not been shown to have the words")
        XCTAssertTrue(rig.reachedLiveEvents.isEmpty)

        rig.reachedLive()
        XCTAssertEqual(rig.reachedLiveEvents, [.typedReachedLive(messageID: "m1")])
        XCTAssertFalse(rig.media.isPlaybackEnabled)
        XCTAssertTrue(rig.session.isPlaybackCut)
        XCTAssertEqual(rig.broker.sent.count, brokerFrames, "a local cut: no broker frame, so no work is touched")
        XCTAssertEqual(Array(rig.session.work.keys), ["d_watch"])
        XCTAssertTrue(rig.session.isMuted)
        XCTAssertTrue(rig.session.isInterrupted)
        XCTAssertEqual(rig.media.microphoneCalls, micCalls, "the microphone holds are not Live playback's to change")

        rig.session.speechStarted()
        XCTAssertTrue(rig.media.isPlaybackEnabled, "the next speech plays")
        XCTAssertTrue(rig.session.isMuted, "playing again does not lift Dan's mute")
        XCTAssertFalse(rig.media.isMicrophoneEnabled)
    }

    func testEvidenceCutsOnlyTheSpeechThatWasPlayingAtSendNeverLaterSpeech() async throws {
        let rig = await typingRig()
        rig.session.setDraft("no flights before 9")
        await rig.sendTyped()
        rig.session.speechStarted()
        rig.flushReceipts()
        rig.reachedLive()
        XCTAssertEqual(rig.reachedLiveEvents.count, 1, "Live did receive the words")
        XCTAssertTrue(rig.media.isPlaybackEnabled, "the answer to a spoken follow-up opened after Send")
        XCTAssertFalse(rig.session.isPlaybackCut)

        rig.session.setDraft("and a window seat")
        _ = try await rig.send()
        rig.flushReceipts()
        rig.session.speechStarted()
        rig.reachedLive("m2")
        XCTAssertTrue(rig.media.isPlaybackEnabled, "evidence that arrives after newer speech began cuts nothing")

        rig.session.setDraft("and an aisle seat")
        await rig.sendTyped()
        rig.flushReceipts()
        rig.reachedLive("m3")
        XCTAssertFalse(rig.media.isPlaybackEnabled, "the speech playing at Send is cut")
    }

    func testEvidenceThatDoesNotMatchASavedMessageOfThisCallIsIgnoredAndCountsOnce() async throws {
        let rig = await typingRig()
        rig.reachedLive("m1")
        XCTAssertTrue(rig.reachedLiveEvents.isEmpty, "nothing was saved yet")

        rig.session.setDraft("no flights before 9")
        let id = try await rig.send()
        rig.reachedLive("m1")
        XCTAssertTrue(rig.reachedLiveEvents.isEmpty, "Send is not a receipt: nothing is saved yet")
        rig.flushReceipts()
        let binding = rig.binding
        rig.reachedLive("m9")
        rig.reachedLive("m1", binding: moved(binding, session: "js-9"))
        rig.reachedLive("m1", binding: moved(binding, epoch: 1))
        rig.reachedLive("m1", binding: moved(binding, call: 1))
        rig.reachedLive(id)
        XCTAssertTrue(rig.reachedLiveEvents.isEmpty, "another message, another binding or the client id is not this evidence")
        XCTAssertTrue(rig.media.isPlaybackEnabled)

        rig.voicePathDrops()
        rig.reachedLive("m1")
        XCTAssertEqual(rig.reachedLiveEvents.count, 1, "Live got the words however the voice socket fared since")
        XCTAssertFalse(rig.media.isPlaybackEnabled)
        rig.session.speechStarted()
        rig.reachedLive("m1")
        XCTAssertEqual(rig.reachedLiveEvents.count, 1, "a duplicate is not counted and cuts nothing")
        XCTAssertTrue(rig.media.isPlaybackEnabled)

        let old = rig.binding
        rig.session.hangUp()
        rig.broker.replies = [Rig.ready(epoch: 2)]
        await rig.session.start()
        rig.reachedLive("m1", binding: old)
        rig.reachedLive("m1")
        XCTAssertEqual(rig.reachedLiveEvents.count, 1, "evidence is never replayed onto the next call")
    }

    func testNothingIsCutWhenTheRelayDoesNotAnnounceInterruption() async {
        let rig = await typingRig(interrupt: false)
        rig.session.setDraft("no flights before 9")
        await rig.sendTyped()
        rig.flushReceipts()
        rig.reachedLive()
        XCTAssertTrue(rig.media.isPlaybackEnabled)
        XCTAssertEqual(rig.typedSavedEvents.count, 1)
        XCTAssertEqual(rig.reachedLiveEvents.count, 1, "Live still has the words; only the cut is the relay's opt-in")
    }

    func testAfterTheVoicePathReconnectsTheNextSendStillInterruptsTheSpeechPlayingThen() async throws {
        let rig = await typingRig()
        rig.voicePathDrops()
        rig.typedReady()
        rig.session.setDraft("no flights before 9")
        await rig.sendTyped()
        rig.flushReceipts()
        rig.reachedLive()
        XCTAssertFalse(rig.media.isPlaybackEnabled, "the connection forgot the speech; the call did not")
    }

    func testADuplicateReceiptDoesNotCutTheNextSpeech() async throws {
        let rig = await typingRig()
        rig.session.setDraft("no flights before 9")
        let id = try await rig.send()
        rig.flushReceipts()
        rig.reachedLive()
        rig.session.speechStarted()
        rig.deliverTyped(SimulatedConversation.accepted(id))
        rig.reachedLive()
        XCTAssertTrue(rig.media.isPlaybackEnabled)
        XCTAssertEqual(rig.typedSavedEvents.count, 1)
        XCTAssertEqual(rig.reachedLiveEvents.count, 1)
    }

    // MARK: One at a time, and size

    func testASecondSendWhileOneIsWaitingIsHeldBackAsAConfirmation() async {
        let rig = await typingRig()
        rig.session.setDraft("no flights before 9")
        await rig.sendTyped()
        rig.session.setDraft("and a window seat")
        let second = await rig.sendTyped()
        XCTAssertNil(second)
        XCTAssertEqual(rig.session.typed.notice, .confirming)
        XCTAssertEqual(rig.typedPath.attempts.count, 1)
        XCTAssertEqual(rig.session.draft, "and a window seat")
    }

    func testEmptyAndTooLongDraftsAreNotSent() async {
        let rig = await typingRig(maxChars: 5)
        rig.session.setDraft("   ")
        XCTAssertFalse(rig.session.canSendTyped)
        let empty = await rig.sendTyped()
        XCTAssertNil(empty)
        XCTAssertNil(rig.session.typed.notice)

        rig.session.setDraft("123456")
        let tooLong = await rig.sendTyped()
        XCTAssertNil(tooLong)
        XCTAssertEqual(rig.session.typed.notice, .tooLong)
        XCTAssertTrue(rig.typedPath.attempts.isEmpty)
        XCTAssertEqual(rig.session.draft, "123456")
    }

    // MARK: A follow-up that uses the constraint (SIMULATED provider acknowledgement)

    func testInterruptTypeAConstraintThenFollowUpAloudInTheSameCallWhileALookupIsStillBusy() async throws {
        let rig = await typingRig()
        rig.workStarted("d1", callId: "c1")
        let binding = rig.binding
        let brokerFrames = rig.broker.sent.count

        rig.session.setDraft("no flights before 9")
        let id = try await rig.send()
        rig.flushReceipts()
        rig.deliverTyped(SimulatedConversation.accepted(id))
        XCTAssertEqual(rig.typedSavedEvents, [.typedSaved(text: "no flights before 9", messageID: "m1")])
        XCTAssertEqual(rig.typedPath.relay.saved.count, 1, "one saved message, however many receipts arrive")
        XCTAssertTrue(rig.media.isPlaybackEnabled, "saved is not heard: the speech goes on until Live has the words")
        rig.reachedLive()
        XCTAssertFalse(rig.media.isPlaybackEnabled, "the speech that was playing stopped")

        rig.session.speechStarted()
        XCTAssertTrue(rig.media.isPlaybackEnabled, "Dan's spoken follow-up is answered")
        XCTAssertTrue(rig.typedPath.relay.liveAnswer(to: "which flight do you suggest?").contains("no flights before 9"))

        XCTAssertEqual(rig.session.phase, .live)
        XCTAssertEqual(rig.session.binding, binding)
        XCTAssertEqual(rig.broker.offers.count, 1, "the same conversation: no new offer")
        XCTAssertEqual(Array(rig.session.work.keys), ["d1"], "the lookup that was busy is untouched")
        XCTAssertEqual(rig.broker.sent.count, brokerFrames, "no stop and no hangup was sent for the typed message")
        XCTAssertFalse(rig.events.contains { if case .ended = $0 { true } else { false } })

        rig.workFinished("completed", delegationId: "d1", callId: "c1")
        XCTAssertTrue(rig.session.work.isEmpty)
        XCTAssertTrue(rig.events.contains(.workFinished(
            LiveWork(delegationId: "d1", callId: "c1", tool: "ask_jarvis", epoch: 1), outcome: "completed")))
    }
}

#if JARVISCORE_MICROPHONE_CLAIM
// The same press through JarvisCore's real `VoiceSessionClient` and its real encoder, over a fake socket. Only a
// JarvisCore that carries `microphoneSuspended` (00ff77641 and later) can be asked, so this is compiled out against
// the older base. SIMULATED: the socket is a local actor and no relay answers.

private actor FakeVoiceSocket: WebSocketTransport {
    private var continuation: AsyncThrowingStream<String, any Error>.Continuation?
    private var pending: [String] = []
    private var sent: [String] = []

    func connect(url: URL, subprotocols: [String]) async throws {}
    func send(text: String) async throws { sent.append(text) }
    func receive() async -> AsyncThrowingStream<String, any Error> {
        AsyncThrowingStream { continuation in
            self.continuation = continuation
            for text in self.pending { continuation.yield(text) }
            self.pending.removeAll()
        }
    }
    func close(code: UInt16) async {}
    func drop() {
        continuation?.finish(throwing: URLError(.networkConnectionLost))
        continuation = nil
    }
    func emit(_ text: String) {
        if let continuation { continuation.yield(text) } else { pending.append(text) }
    }
    func typedFrames() -> [String] {
        sent.filter { $0.contains("jarvis.voice.input_text\"") && !$0.contains("\"probe\"") }
    }
}

private final class VoiceClientChannel: LiveTypedChannel {
    let client: VoiceSessionClient
    init(_ client: VoiceSessionClient) { self.client = client }

    func sendInputText(clientMessageID: String, text: String, captureSuspended: Bool) async throws {
        try await client.sendInputText(clientMessageID: clientMessageID, text: text, captureSuspended: captureSuspended)
    }
}

@MainActor
final class LiveTypedRealClientTests: XCTestCase {
    private func ready(_ capability: Bool?) -> String {
        let field = capability.map { #","acceptsMicrophoneSuspended":\#($0)"# } ?? ""
        return #"{"type":"jarvis.voice.input_text.ready","maxChars":4000"# + field + "}"
    }

    /// The client takes `ready` after `session.ready` on its own task and has no public flag for it: a probe frame, sent
    /// with no claim and filtered out of the counts, succeeds once typing is available on the connection.
    private func waitUntilTyping(_ client: VoiceSessionClient) async throws {
        let deadline = ContinuousClock.now.advanced(by: .seconds(2))
        while true {
            do {
                try await client.sendInputText(clientMessageID: "probe", text: "probe", captureSuspended: false)
                return
            } catch {
                guard ContinuousClock.now < deadline else { return XCTFail("the client never took the typed ready: \(error)") }
                try await Task.sleep(for: .milliseconds(1))
            }
        }
    }

    private func waitUntilReconnecting(_ client: VoiceSessionClient) async throws {
        let deadline = ContinuousClock.now.advanced(by: .seconds(2))
        while true {
            if case .reconnecting = await client.state() { return }
            guard ContinuousClock.now < deadline else { return XCTFail("the client never started reconnecting") }
            try await Task.sleep(for: .milliseconds(1))
        }
    }

    func testTheHeldCaptureReachesTheRealEncoderOnlyWhenAdvertisedAndNotMutedAndNotAfterAReconnect() async throws {
        let socket = FakeVoiceSocket()
        let client = VoiceSessionClient(
            baseURL: try XCTUnwrap(URL(string: "https://example.invalid/api")), transport: socket,
            reconnectPolicy: VoiceReconnectPolicy(maximumAttempts: 1, initialDelay: .zero, maximumDelay: .zero))
        try await client.start(accessToken: "a.b.c")
        await socket.emit(#"{"type":"jarvis.session.ready","sessionId":"42"}"#)
        await socket.emit(ready(true))
        try await waitUntilTyping(client)

        let rig = Rig(typed: VoiceClientChannel(client))
        rig.broker.replies = [Rig.ready()]
        await rig.session.start()
        rig.deliverTyped(ready(true)) // the session's own typed state: the host forwards what the socket announced

        func press(_ text: String, until count: Int) async throws -> String {
            rig.session.setDraft(text)
            let id = try XCTUnwrap(rig.session.sendTyped())
            let deadline = ContinuousClock.now.advanced(by: .seconds(2))
            while await socket.typedFrames().count < count, ContinuousClock.now < deadline { await Task.yield() }
            rig.deliverTyped(SimulatedConversation.accepted(id)) // settle it so the next press is a new message
            return await socket.typedFrames().last ?? ""
        }

        rig.session.setAudioInterrupted(true)
        let held = try await press("held", until: 1)
        XCTAssertTrue(held.contains(#""microphoneSuspended":true"#), "advertised and held: \(held)")

        rig.session.setAudioInterrupted(false)
        let running = try await press("running", until: 2)
        XCTAssertFalse(running.contains("microphoneSuspended"), "running capture sends no claim")

        rig.session.setAudioInterrupted(true)
        rig.session.setMuted(true)
        let muted = try await press("muted", until: 3)
        XCTAssertFalse(muted.contains("microphoneSuspended"), "Dan's mute wins and the claim never carries it")
        rig.session.setMuted(false)

        // The connection drops and comes back from a relay that does not offer it: the old capability is gone.
        await socket.drop()
        try await waitUntilReconnecting(client)
        await socket.emit(#"{"type":"jarvis.session.ready","sessionId":"42"}"#)
        await socket.emit(ready(nil))
        try await waitUntilTyping(client)
        rig.deliverTyped(ready(nil))
        let after = try await press("after the reconnect", until: 4)
        XCTAssertFalse(after.contains("microphoneSuspended"), "a new connection's ready replaces what the old one advertised")
        await socket.emit(#"{"type":"jarvis.session.ended"}"#)
    }
}
#endif

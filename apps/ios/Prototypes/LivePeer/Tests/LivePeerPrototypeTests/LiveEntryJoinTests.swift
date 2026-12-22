import Foundation
import JarvisCore
import XCTest
@testable import LivePeerPrototype

// A TEMPORARY LOCAL JOIN, not a production one. It runs against the JarvisCore that has the shared press receipt, the
// owner epoch and the typed handoff press (f904a2872 and later; the package refuses to build against an older one) and
// uses that core's own `VoiceHeldPress`, `VoiceHeldPress.Scope`, `receipt(in:epoch:)` and `VoiceTypedInput.settle(history:epoch:)`.
// There is no second matcher here: the proof the session takes is built from the core's receipt, field for field.
//
// What a match means. The owner's History has the words stored, in the conversation the press was made in, under the id
// it was sent with. That is storage and nothing else: it is never "Live heard it", so it marks no `typedReachedLive`,
// cuts no audio and writes nothing to the socket. A row the server marks as dispatched to a run says only that: the core's
// receipt carries it, and a press with one is not settled here.
//
// What is NOT joined: the production wire that carries owner, conversation and original id to the phone (the storage
// owner's), and the History read itself. These rows are built by hand to the shape the core's own tests use.

@MainActor
final class LiveEntryJoinTests: XCTestCase {
    private let epoch = 7

    // MARK: History rows

    private func row(
        _ id: String, session: String = "js-1", role: String = "dan", text: String = "no flights before 9",
        submissionID: String?, kind: String? = "voice", source: String? = "turn-7", dispatch: String? = nil
    ) -> [String: Any] {
        var fields: [String: Any] = [
            "id": id, "sessionId": session, "channel": "voice", "language": "en", "role": role, "text": text,
            "at": "2026-11-22T12:00:00Z", "interrupted": false, "toolCalls": [], "attachments": [],
        ]
        if let submissionID { fields["submissionId"] = submissionID }
        if let kind { fields["submissionKind"] = kind }
        if let source { fields["sourceTurnId"] = source }
        if let dispatch { fields["submissionDispatch"] = dispatch }
        return fields
    }

    private func page(_ rows: [[String: Any]]) throws -> ChatHistoryPage {
        try JSONDecoder().decode(ChatHistoryPage.self, from: JSONSerialization.data(withJSONObject: ["messages": rows]))
    }

    /// The shared matcher's answer for one hold, as the proof the session takes. Nil when the History proves nothing. The
    /// root is the one the server stored the message under (`sourceTurnId`) and the epoch the signed-in session of the read.
    private func proof(for hold: LiveTypedHold, in history: ChatHistoryPage, owner: String = "owner-1") -> LiveTypedProof? {
        let press = VoiceHeldPress(
            clientMessageID: hold.clientMessageID, scope: VoiceHeldPress.Scope(epoch: epoch, sessionID: hold.conversationID))
        guard let receipt = press.receipt(in: history, epoch: epoch) else { return nil }
        return LiveTypedProof(
            owner: owner, conversationID: receipt.sessionID, clientMessageID: hold.clientMessageID, messageID: receipt.messageID,
            sourceTurnID: receipt.sourceTurnID, epoch: epoch, dispatch: receipt.dispatch)
    }

    /// A press whose receipt never came. The host's receipt timer has fired, so the core holds it as unconfirmed unless
    /// `waiting` keeps it pending.
    private func pressWithoutAReceipt(_ rig: EntryRig, _ words: String = "no flights before 9", waiting: Bool = false) async throws -> LiveTypedHold {
        _ = try await rig.press(words, on: rig.sockets[0])
        let hold = try XCTUnwrap(rig.session.typedHolds.last)
        if !waiting { rig.session.typedReceiptTimedOut(hold.clientMessageID) }
        return hold
    }

    // MARK: Tests

    func testAStoredVoiceRowOfThePressSettlesItsHoldAsSavedAndNeverAsHeard() async throws {
        let rig = await EntryRig.live()
        let socket = rig.sockets[0]
        let hold = try await pressWithoutAReceipt(rig)
        XCTAssertEqual(hold.conversationID, "js-1")
        let written = socket.sent.count
        let microphone = rig.media.microphoneCalls

        let history = try page([row("m-9", submissionID: hold.clientMessageID)])
        let taken = try XCTUnwrap(proof(for: hold, in: history))
        XCTAssertEqual(taken.messageID, "m-9")
        XCTAssertTrue(rig.session.reconcileTyped(taken))

        XCTAssertTrue(rig.session.typedHolds.isEmpty)
        XCTAssertEqual(rig.session.draft, "", "the words are stored, so the box is cleared")
        XCTAssertEqual(rig.typedSaved.count, 1)
        XCTAssertEqual(rig.session.typedSpeech(messageID: "m-9"), .unknown, "stored says nothing of speech")
        XCTAssertFalse(rig.events.contains { if case .typedReachedLive = $0 { true } else { false } }, "storage is not Live hearing it")
        XCTAssertEqual(socket.sent.count, written, "settling from History writes nothing")
        XCTAssertEqual(rig.media.microphoneCalls, microphone, "and touches no capture")
        XCTAssertEqual(rig.session.phase, .live)
    }

    func testProofForAPressStillWaitingForItsReceiptWaitsForItsTimerAndThenSettlesThroughTheCoresOwnSettle() async throws {
        let rig = await EntryRig.live()
        let socket = rig.sockets[0]
        let hold = try await pressWithoutAReceipt(rig, waiting: true)
        XCTAssertEqual(rig.session.typedPendingMessageID, hold.clientMessageID)
        let written = socket.sent.count

        let taken = try XCTUnwrap(proof(for: hold, in: try page([row("m-9", submissionID: hold.clientMessageID)])))
        XCTAssertTrue(rig.session.reconcileTyped(taken), "kept")
        XCTAssertEqual(rig.session.typedHolds.count, 1, "the core is still waiting for the relay's receipt, so nothing settles yet")
        XCTAssertEqual(rig.session.draft, "no flights before 9")
        XCTAssertTrue(rig.typedSaved.isEmpty)

        rig.session.typedReceiptTimedOut(hold.clientMessageID)
        XCTAssertTrue(rig.session.typedHolds.isEmpty, "the press stopped waiting, so the kept proof applies")
        XCTAssertEqual(rig.session.draft, "")
        XCTAssertEqual(rig.typedSaved.count, 1)
        XCTAssertEqual(rig.session.typedSpeech(messageID: "m-9"), .unknown)
        XCTAssertNil(rig.session.typed.notice, "the core's warning for that press went with it")
        XCTAssertEqual(socket.sent.count, written, "nothing was resent")
    }

    func testTheHostsStoredRowOfATypedLivePressIsMatchedByItsFullBindingAndEveryOtherKindOrRootIsNot() async throws {
        let rig = await EntryRig.live()
        let socket = rig.sockets[0]
        let hold = try await pressWithoutAReceipt(rig)
        let id = hold.clientMessageID
        let written = socket.sent.count

        // live-entry.ts at b02dbd236 stores a typed Live press through `saveVoicePress`: kind `voice`, the press's own
        // lowercased id, the conversation it was made in, and the root the receipt names, which is not the message's own id.
        let stored = row("m-9", submissionID: id, kind: "voice", source: "turn-7")
        let taken = try XCTUnwrap(proof(for: hold, in: try page([stored])))
        XCTAssertEqual(taken.messageID, "m-9")
        XCTAssertEqual(taken.conversationID, "js-1")
        XCTAssertEqual(taken.sourceTurnID, "turn-7")
        XCTAssertNotNil(
            proof(for: hold, in: try page([row("m-9", submissionID: id.uppercased(), source: "turn-7")])), "either letter case of the id")

        // The matcher stays strict: the earlier host's kind `turn`, a kind this client does not know and a row with no root
        // each leave the press uncertain, and none of them sends anything.
        let misses: [(String, [String: Any])] = [
            ("kind turn", row("m-2", submissionID: id, kind: "turn")),
            ("a kind this client does not know", row("m-3", submissionID: id, kind: "dictation")),
            ("no sourceTurnId", row("m-4", submissionID: id, source: nil)),
        ]
        for (what, miss) in misses {
            XCTAssertNil(proof(for: hold, in: try page([miss])), what)
        }
        XCTAssertEqual(rig.session.typedHolds.map(\.clientMessageID), [id], "a miss never settles")
        XCTAssertTrue(rig.typedSaved.isEmpty)

        // The same row read for another account settles nothing here, and the owner's own read settles that one press.
        let foreign = LiveTypedProof(
            owner: "owner-2", conversationID: "js-1", clientMessageID: id, messageID: "m-9", sourceTurnID: "turn-7", epoch: epoch)
        XCTAssertFalse(rig.session.reconcileTyped(foreign))
        XCTAssertTrue(rig.session.reconcileTyped(taken))
        XCTAssertTrue(rig.session.typedHolds.isEmpty)
        XCTAssertEqual(socket.sent.count, written, "nothing was resent")
    }

    func testOnlyTheOwnersOwnRowOfThisPressInItsOwnConversationAndSessionIsEverMatched() async throws {
        let rig = await EntryRig.live()
        let hold = try await pressWithoutAReceipt(rig)
        let id = hold.clientMessageID

        let others: [(String, [[String: Any]])] = [
            ("the same words under another id (another device)", [row("m-1", submissionID: UUID().uuidString.lowercased())]),
            ("another conversation", [row("m-2", session: "js-2", submissionID: id)]),
            ("the assistant's message", [row("m-3", role: "jarvis", submissionID: id)]),
            ("an older server with no id", [row("m-4", submissionID: nil, kind: nil)]),
            ("no root message", [row("m-5", submissionID: id, source: "")]),
        ]
        for (what, rows) in others {
            XCTAssertNil(proof(for: hold, in: try page(rows)), what)
        }

        let history = try page([row("m-9", submissionID: id)])
        let press = VoiceHeldPress(clientMessageID: id, scope: VoiceHeldPress.Scope(epoch: epoch, sessionID: "js-1"))
        XCTAssertNil(press.receipt(in: history, epoch: epoch + 1), "another signed-in session")
        XCTAssertNil(VoiceHeldPress.Scope(epoch: epoch, sessionID: nil), "no conversation, no scope, so no match")

        // And the session itself refuses a proof it was not meant to take.
        let taken = try XCTUnwrap(proof(for: hold, in: history))
        func forged(owner: String = "owner-1", conversation: String = "js-1", root: String? = "m-9", epoch: Int? = 7) -> LiveTypedProof {
            LiveTypedProof(
                owner: owner, conversationID: conversation, clientMessageID: id, messageID: "m-9", sourceTurnID: root, epoch: epoch)
        }
        XCTAssertFalse(rig.session.reconcileTyped(forged(owner: "someone-else")))
        XCTAssertFalse(rig.session.reconcileTyped(forged(conversation: "js-2")))
        XCTAssertFalse(rig.session.reconcileTyped(forged(root: nil)), "a root from the server, or no proof")
        XCTAssertFalse(rig.session.reconcileTyped(forged(epoch: nil)))
        XCTAssertFalse(rig.session.reconcileTyped(forged(epoch: epoch + 1)), "another signed-in session")
        XCTAssertEqual(rig.session.typedHolds.count, 1)
        XCTAssertTrue(rig.session.reconcileTyped(taken))
    }

    func testAPressOfADroppedCallIsSettledByItsOwnConversationOnALaterCallOnANewSocket() async throws {
        let rig = await EntryRig.live()
        let first = rig.sockets[0]
        let hold = try await pressWithoutAReceipt(rig)
        let words = hold.text

        first.drop()
        await rig.until("the call is lost") { rig.session.phase == .ended }
        XCTAssertEqual(rig.session.typedHolds.count, 1, "no receipt came: the press is still unresolved")
        XCTAssertEqual(rig.sockets.count, 1, "nothing reopened on its own")
        XCTAssertEqual(rig.medias.count, 1)

        let history = try page([row("m-9", submissionID: hold.clientMessageID)])
        let taken = try XCTUnwrap(proof(for: hold, in: history))
        let before = (rig.sockets.count, rig.medias.count, rig.media.microphoneCalls)
        XCTAssertTrue(rig.session.reconcileTyped(taken), "History answers later, with no call and no resend")
        XCTAssertTrue(rig.session.typedHolds.isEmpty)
        XCTAssertEqual(rig.typedSaved.count, 1)
        XCTAssertEqual(rig.session.draft, "", words)
        XCTAssertEqual(rig.sockets.count, before.0, "settling reopens nothing")
        XCTAssertEqual(rig.medias.count, before.1)
        XCTAssertEqual(rig.media.microphoneCalls, before.2, "and never captures")
    }

    func testTheCoresOwnSettleAgreesWithTheProofTheJoinBuilds() throws {
        let scope = VoiceHeldPress.Scope(epoch: epoch, sessionID: "js-1")
        var input = VoiceTypedInput()
        input.receive(VoiceServerMessage.decode(HostFrames.typedReady()))
        let sent = try XCTUnwrap(input.submit(draft: "no flights before 9", scope: scope))
        input.connectionLost()

        let turn = try page([row("m-9", submissionID: sent.clientMessageID, kind: "turn")])
        XCTAssertTrue(input.settle(history: turn, epoch: epoch).isEmpty, "the core reads the same kind the join does")

        let stored = try page([row("m-9", submissionID: sent.clientMessageID)])
        let hold = LiveTypedHold(clientMessageID: sent.clientMessageID, text: sent.text, conversationID: "js-1", binding: nil)
        XCTAssertEqual(proof(for: hold, in: stored)?.messageID, "m-9")
    }

    func testAPressWhoseStoredRowIsMarkedUndispatchedStaysUncertainAndIsNeverSettledOrResent() async throws {
        let rig = await EntryRig.live()
        let socket = rig.sockets[0]
        let hold = try await pressWithoutAReceipt(rig)
        let written = socket.sent.count

        let stored = try page([row("m-9", submissionID: hold.clientMessageID, dispatch: "undispatched")])
        let taken = try XCTUnwrap(proof(for: hold, in: stored))
        XCTAssertEqual(taken.dispatch, .undispatched, "the core's receipt carries the server's own record")
        XCTAssertFalse(rig.session.reconcileTyped(taken), "words stored and never handed to the model are not a press that was handled")
        XCTAssertEqual(rig.session.typedHolds.map(\.clientMessageID), [hold.clientMessageID])
        XCTAssertTrue(rig.typedSaved.isEmpty)
        XCTAssertEqual(rig.session.reconcileTyped(history: stored, owner: "owner-1", epoch: epoch), 0)
        XCTAssertEqual(rig.session.typedHolds.count, 1)
        XCTAssertEqual(socket.sent.count, written, "reading History never sends the words again")

        // The same row without the record is the ordinary stored press, and an unknown value is no record at all.
        let unknown = try page([row("m-9", submissionID: hold.clientMessageID, dispatch: "something-newer")])
        XCTAssertNil(proof(for: hold, in: unknown)?.dispatch)
        XCTAssertEqual(rig.session.reconcileTyped(history: unknown, owner: "owner-1", epoch: epoch), 1)
        XCTAssertTrue(rig.session.typedHolds.isEmpty)
    }

    /// The identity a press carries to Chat is the signed-in epoch the shell gave this call, the call's conversation and its
    /// own id: the call's wire epoch (1 here) never supplies it, and no root is made up before the owner's History names one.
    func testAPressKeepsTheShellsEpochItsConversationAndItsIdToTheEndAndTheWireEpochNeverSuppliesIt() async throws {
        let rig = await EntryRig.live()
        let hold = try await pressWithoutAReceipt(rig)
        rig.sockets[0].push(HostFrames.ended("revoked"))
        await rig.until("the call ended") { rig.session.phase == .ended }

        let offer = try XCTUnwrap(rig.ends.last?.offer)
        let press = try XCTUnwrap(offer.handoff.presses.first)
        XCTAssertEqual(offer.conversationID, "js-1")
        XCTAssertEqual(press.text, hold.text)
        XCTAssertEqual(press.held?.clientMessageID, hold.clientMessageID)
        XCTAssertEqual(press.held?.scope, VoiceHeldPress.Scope(epoch: epoch, sessionID: "js-1"))
        XCTAssertNil(press.held?.knownRoot)
    }
}

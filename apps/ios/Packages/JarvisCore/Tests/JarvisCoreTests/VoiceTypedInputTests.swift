import Foundation
import XCTest
@testable import JarvisCore

/// Typing into a live call (#2498): what goes on the wire, and what the phone owes the owner after each answer.
final class VoiceTypedInputTests: XCTestCase {
    private let ready = VoiceServerMessage.inputTextReady(maxChars: 4_000, interruptResponse: true)

    private func receipt(_ id: String, _ status: VoiceTypedInputReceiptStatus) -> VoiceServerMessage {
        .inputTextReceipt(clientMessageID: id, status: status)
    }

    private func created(_ id: String) -> VoiceServerMessage {
        .responseCreated(responseID: id, delegationID: nil)
    }

    private func typing(interrupts: Bool = true) -> VoiceTypedInput {
        var input = VoiceTypedInput()
        input.receive(.inputTextReady(maxChars: 4_000, interruptResponse: interrupts))
        return input
    }

    // MARK: Wire

    func testSendCarriesOnlyTheIdAndTheText() throws {
        let json = try VoiceClientMessage.inputText(clientMessageID: "id-1", text: "Hello").jsonString()
        let object = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(json.utf8)) as? [String: String])
        XCTAssertEqual(object, ["type": "jarvis.voice.input_text", "clientMessageId": "id-1", "text": "Hello"])
    }

    func testServerMessagesDecodeAndMalformedOnesAreIgnored() {
        XCTAssertEqual(
            VoiceServerMessage.decode(#"{"type":"jarvis.voice.input_text.ready","maxChars":4000,"interruptResponse":true}"#),
            .inputTextReady(maxChars: 4_000, interruptResponse: true)
        )
        XCTAssertEqual(
            VoiceServerMessage.decode(#"{"type":"jarvis.voice.input_text.ready","maxChars":4000}"#),
            .inputTextReady(maxChars: 4_000, interruptResponse: false)
        )
        XCTAssertEqual(
            VoiceServerMessage.decode(#"{"type":"jarvis.voice.input_text.receipt","clientMessageId":"a","status":"accepted","messageId":"m1"}"#),
            .inputTextReceipt(clientMessageID: "a", status: .accepted(messageID: "m1"))
        )
        XCTAssertEqual(
            VoiceServerMessage.decode(#"{"type":"jarvis.voice.input_text.receipt","clientMessageId":"a","status":"rejected","reason":"busy"}"#),
            .inputTextReceipt(clientMessageID: "a", status: .rejected(.busy))
        )
        XCTAssertEqual(
            VoiceServerMessage.decode(#"{"type":"jarvis.voice.reply.unavailable","messageId":"m1","reason":"timeout"}"#),
            .replyUnavailable(messageID: "m1", reason: .timeout)
        )
        let accepted = #"{"type":"jarvis.voice.input_text.receipt","clientMessageId":"a","status":"accepted"}"#
        XCTAssertEqual(VoiceServerMessage.decode(accepted), .unknown(type: "jarvis.voice.input_text.receipt", raw: accepted))
        let unknownReason = #"{"type":"jarvis.voice.input_text.receipt","clientMessageId":"a","status":"rejected","reason":"x"}"#
        XCTAssertEqual(VoiceServerMessage.decode(unknownReason), .unknown(type: "jarvis.voice.input_text.receipt", raw: unknownReason))
    }

    func testThePhoneNamesItsScopeOnTheHandshakeWithoutTouchingTheURL() async throws {
        let socket = TypedInputSocket()
        let base = try XCTUnwrap(URL(string: "https://example.invalid/api"))
        let client = VoiceSessionClient(baseURL: base, transport: socket)
        try await client.start(accessToken: "a.b.c")
        // A renamed phone is still an iPhone: the scope is declared, and a server that predates the header would
        // close a query, so the URL carries none.
        let handshakes = await socket.connectedHandshakes()
        XCTAssertEqual(handshakes, [
            .init(
                url: try XCTUnwrap(URL(string: "wss://example.invalid/api/voice")),
                subprotocols: ["jarvis.voice.v2", "jarvis.auth.a.b.c"],
                headers: ["x-jarvis-voice-scope": "iphone"]
            ),
        ])
        await socket.emit(#"{"type":"jarvis.session.ended"}"#)
    }

    func testTheClientSendsOnlyAfterThisConnectionAnnouncedTyping() async throws {
        let socket = TypedInputSocket()
        let client = VoiceSessionClient(
            baseURL: try XCTUnwrap(URL(string: "https://example.invalid/api")),
            transport: socket
        )
        try await client.start(accessToken: "a.b.c")
        await socket.emit(#"{"type":"jarvis.session.ready","sessionId":"42"}"#)
        let deadline = ContinuousClock.now.advanced(by: .seconds(2))
        while await client.state() == .connecting, ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(1))
        }

        // An older server never announces typing: nothing is written.
        do {
            try await client.sendInputText(clientMessageID: "id-1", text: "Hello")
            XCTFail("A call that did not announce typing must refuse the send")
        } catch {
            XCTAssertEqual(error as? VoiceProtocolError, .invalidState)
        }
        let before = await socket.sentTexts()
        XCTAssertFalse(before.contains { $0.contains("input_text") })

        await socket.emit(#"{"type":"jarvis.voice.input_text.ready","maxChars":4000}"#)
        var sent = false
        while !sent, ContinuousClock.now < deadline {
            do {
                try await client.sendInputText(clientMessageID: "id-1", text: "Hello")
                sent = true
            } catch {
                try await Task.sleep(for: .milliseconds(1))
            }
        }
        XCTAssertTrue(sent)
        let frames = await socket.sentTexts().filter { $0.contains("input_text") }
        XCTAssertEqual(frames, [try VoiceClientMessage.inputText(clientMessageID: "id-1", text: "Hello").jsonString()])
        await socket.emit(#"{"type":"jarvis.session.ended"}"#)
    }

    // MARK: Accepted, rejected, changed

    func testAcceptedReportsTheSavedTextOnceSoACallerCanKeepAChangedDraft() throws {
        var input = typing()
        let submission = try XCTUnwrap(input.submit(draft: "  Hello  "))
        XCTAssertEqual(submission.text, "Hello")
        XCTAssertEqual(submission.clientMessageID, submission.clientMessageID.lowercased())
        XCTAssertTrue(input.isSending)

        let outcome = input.receive(receipt(submission.clientMessageID, .accepted(messageID: "m1")))
        XCTAssertEqual(outcome, .accepted(text: "Hello"))
        XCTAssertFalse(input.isSending)
        // A repeat of the same receipt changes nothing.
        XCTAssertEqual(input.receive(receipt(submission.clientMessageID, .accepted(messageID: "m1"))), .ignored)
    }

    func testAnEmptyDraftSendsNothingAndAnOverlongOneIsRefusedWithoutSending() {
        var input = typing()
        XCTAssertNil(input.submit(draft: "  \n "))
        XCTAssertNil(input.notice)
        input.receive(.inputTextReady(maxChars: 5, interruptResponse: true))
        XCTAssertNil(input.submit(draft: "123456"))
        XCTAssertEqual(input.notice, .tooLong)
        XCTAssertFalse(input.isSending)
        XCTAssertNotNil(input.submit(draft: "12345"))
    }

    func testARejectionKeepsTheDraftShowsWhyAndTheNextSendWorks() throws {
        var input = typing()
        let first = try XCTUnwrap(input.submit(draft: "One"))
        XCTAssertEqual(input.receive(receipt(first.clientMessageID, .rejected(.busy))), .rejected)
        XCTAssertEqual(input.notice, .rejected(.busy))
        XCTAssertFalse(input.isSending)

        let second = try XCTUnwrap(input.submit(draft: "One"))
        XCTAssertNil(input.notice)
        XCTAssertNotEqual(second.clientMessageID, first.clientMessageID)
        XCTAssertEqual(input.receive(receipt(second.clientMessageID, .accepted(messageID: "m2"))), .accepted(text: "One"))
    }

    func testEveryRejectionHasItsOwnPlainNotice() {
        let reasons: [VoiceTypedInputRejection] = [.invalid, .notReady, .busy, .unavailable, .conflict]
        let keys = reasons.map { VoiceTypedInput.Notice.rejected($0).localizationKey }
        XCTAssertEqual(Set(keys).count, reasons.count)
        XCTAssertEqual(VoiceTypedInput.Notice.rejected(.notReady).localizationKey, VoiceTypedInput.Notice.notReady.localizationKey)
    }

    func testAnOldServerNeverOffersTyping() {
        var input = VoiceTypedInput()
        XCTAssertFalse(input.isAvailable)
        XCTAssertNil(input.submit(draft: "Hello"))
        XCTAssertEqual(input.notice, .notReady)
        XCTAssertFalse(input.isSending)
    }

    // MARK: Duplicate Send

    func testASecondSendWhileOneAwaitsItsReceiptIsRefusedNotDuplicated() throws {
        var input = typing()
        let first = try XCTUnwrap(input.submit(draft: "Hello"))
        XCTAssertNil(input.submit(draft: "Hello"))
        XCTAssertEqual(input.notice, .confirming)
        XCTAssertNil(input.submit(draft: "Something else"))

        XCTAssertEqual(
            input.receive(receipt(first.clientMessageID, .accepted(messageID: "m1"))),
            .accepted(text: "Hello")
        )
        XCTAssertNil(input.notice)
    }

    // MARK: Stale audio

    func testOnlyRepliesThatExistedAtSendFallSilentAndOnlyOnceAcceptedWithInterruptionOn() throws {
        var input = typing()
        input.receive(created("old"))
        let submission = try XCTUnwrap(input.submit(draft: "Stop"))
        // Typing and sending do not silence anything by themselves.
        XCTAssertFalse(input.isSilenced(responseID: "old"))
        // The receipt can arrive after the new reply's first events.
        input.receive(created("new"))
        input.receive(receipt(submission.clientMessageID, .accepted(messageID: "m1")))
        XCTAssertTrue(input.isSilenced(responseID: "old"))
        XCTAssertFalse(input.isSilenced(responseID: "new"))
    }

    func testARejectionSilencesNothing() throws {
        var input = typing()
        input.receive(created("old"))
        let submission = try XCTUnwrap(input.submit(draft: "Stop"))
        input.receive(receipt(submission.clientMessageID, .rejected(.busy)))
        XCTAssertFalse(input.isSilenced(responseID: "old"))
    }

    func testWithInterruptionDisabledTheCurrentReplyFinishesAndTheNextSendWorks() throws {
        var input = typing(interrupts: false)
        input.receive(created("old"))
        let first = try XCTUnwrap(input.submit(draft: "Hello"))
        input.receive(receipt(first.clientMessageID, .accepted(messageID: "m1")))
        XCTAssertFalse(input.isSilenced(responseID: "old"))

        input.receive(created("next"))
        let second = try XCTUnwrap(input.submit(draft: "Again"))
        XCTAssertEqual(
            input.receive(receipt(second.clientMessageID, .accepted(messageID: "m2"))),
            .accepted(text: "Again")
        )
        XCTAssertFalse(input.isSilenced(responseID: "next"))
    }

    // MARK: Unanswered

    func testTheUnansweredNoticeFollowsOnlyTheMessageThisCallAccepted() throws {
        var input = typing()
        input.receive(.replyUnavailable(messageID: "m1", reason: .timeout))
        XCTAssertNil(input.notice, "A notice for a message this call never accepted stays silent")

        let submission = try XCTUnwrap(input.submit(draft: "Hello"))
        input.receive(receipt(submission.clientMessageID, .accepted(messageID: "m1")))
        input.receive(.replyUnavailable(messageID: "m1", reason: .ambiguous))
        XCTAssertEqual(input.notice, .unanswered)

        // The next Send is a new message and clears the notice.
        XCTAssertNotNil(input.submit(draft: "Hello again"))
        XCTAssertNil(input.notice)
    }

    // MARK: Disconnect uncertainty

    func testASilentSocketLeavesTheOutcomeUnknownAndNeverResendsOnItsOwn() throws {
        var input = typing()
        let first = try XCTUnwrap(input.submit(draft: "Hello"))
        input.outcomeUnknown(first.clientMessageID)
        XCTAssertEqual(input.notice, .unconfirmed)
        XCTAssertFalse(input.isSending)

        // Pressing Send again with the same text on this connection reuses the id: the relay answers from its record.
        let again = try XCTUnwrap(input.submit(draft: "Hello"))
        XCTAssertEqual(again.clientMessageID, first.clientMessageID)
        // Other text is a new message with its own id.
        input.outcomeUnknown(again.clientMessageID)
        let other = try XCTUnwrap(input.submit(draft: "Different"))
        XCTAssertNotEqual(other.clientMessageID, first.clientMessageID)
    }

    func testALateReceiptSettlesAnUnconfirmedMessage() throws {
        var input = typing()
        let first = try XCTUnwrap(input.submit(draft: "Hello"))
        input.outcomeUnknown(first.clientMessageID)
        let outcome = input.receive(receipt(first.clientMessageID, .accepted(messageID: "m1")))
        XCTAssertEqual(outcome, .accepted(text: "Hello"))
        XCTAssertNil(input.notice)
    }

    func testADroppedConnectionNeedsAFreshAnnouncementAndANewIdBeforeTheNextSend() throws {
        var input = typing()
        input.receive(created("old"))
        let first = try XCTUnwrap(input.submit(draft: "Hello"))
        input.connectionLost()
        XCTAssertEqual(input.notice, .unconfirmed)
        XCTAssertFalse(input.isAvailable)
        XCTAssertFalse(input.isSending)
        XCTAssertNil(input.submit(draft: "Hello"), "Nothing goes out until the new connection announces typing")

        input.receive(ready)
        let second = try XCTUnwrap(input.submit(draft: "Hello"))
        XCTAssertNotEqual(second.clientMessageID, first.clientMessageID, "An id is never resent on another connection")
        // Audio of the old connection is not carried over.
        XCTAssertFalse(input.isSilenced(responseID: "old"))
    }

    func testANewCallStartsClean() throws {
        var input = typing()
        _ = input.submit(draft: "Hello")
        input.connectionLost()
        input.reset()
        XCTAssertEqual(input, VoiceTypedInput())
    }
}

private actor TypedInputSocket: WebSocketTransport {
    private var continuation: AsyncThrowingStream<String, any Error>.Continuation?
    private var pending: [String] = []
    private var sent: [String] = []
    private var handshakes: [Handshake] = []

    struct Handshake: Equatable {
        let url: URL
        let subprotocols: [String]
        let headers: [String: String]
    }

    func connect(url: URL, subprotocols: [String]) async throws {
        handshakes.append(Handshake(url: url, subprotocols: subprotocols, headers: [:]))
    }

    func connect(url: URL, subprotocols: [String], headers: [String: String]) async throws {
        handshakes.append(Handshake(url: url, subprotocols: subprotocols, headers: headers))
    }

    func connectedHandshakes() -> [Handshake] { handshakes }

    func send(text: String) async throws { sent.append(text) }

    func receive() async -> AsyncThrowingStream<String, any Error> {
        AsyncThrowingStream { continuation in
            self.continuation = continuation
            for text in self.pending { continuation.yield(text) }
            self.pending.removeAll()
        }
    }

    func close(code: UInt16) async {}

    func emit(_ text: String) {
        if let continuation {
            continuation.yield(text)
        } else {
            pending.append(text)
        }
    }

    func sentTexts() -> [String] { sent }
}

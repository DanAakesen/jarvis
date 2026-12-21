import Foundation
import XCTest
@testable import JarvisCore

/// A shared draft is sent once even when two devices act at the same time. The server refuses a revision it has already
/// sent with HTTP 409 `draft_already_sent`; the iPhone must treat that as a definite answer, never as a busy turn, never
/// replay it and never lose a distinct edit.
final class ChatDraftAlreadySentTests: XCTestCase {
    private func refusal(
        _ revision: Int, sent: Int, messageId: String? = nil, sessionId: String? = nil, turnId: String? = nil,
        code: String = "draft_already_sent"
    ) -> HTTPResponse {
        var body: [String: Any] = ["error": "Already sent.", "code": code, "draftRevision": revision, "sentRevision": sent]
        body["messageId"] = messageId
        body["sessionId"] = sessionId
        body["turnId"] = turnId
        return HTTPResponse(statusCode: 409, body: (try? JSONSerialization.data(withJSONObject: body)) ?? Data())
    }

    private func requestedRevision(_ transport: AnswerTransport) async throws -> Int? {
        let recorded = await transport.requests()
        let request = try XCTUnwrap(recorded.first)
        let body = try XCTUnwrap(JSONSerialization.jsonObject(with: try XCTUnwrap(request.body)) as? [String: Any])
        return body["draftRevision"] as? Int
    }

    private func chat(_ transport: AnswerTransport) throws -> JarvisChatClient {
        JarvisChatClient(client: try JarvisClient(
            configuration: JarvisClientConfiguration(baseURL: URL(string: "https://api.example.invalid/api")!),
            transport: transport,
            tokenStore: FixtureTokenStore(),
            accessTokenProvider: FixtureTokenProvider()
        ))
    }

    func testSendAndSteerSendTheExactRevisionAndATypedRefusalIsNeverReadAsBusy() async throws {
        let answer = refusal(4, sent: 4, messageId: "88", sessionId: "12", turnId: "88")
        let expected = DraftAlreadySent(draftRevision: 4, sentRevision: 4, messageId: "88", sessionId: "12", turnId: "88")

        let sendTransport = AnswerTransport([answer])
        do {
            _ = try await chat(sendTransport).sendTurn(sessionId: "12", text: "Ready", draftRevision: 4)
            XCTFail("A refused revision must not open a turn")
        } catch {
            XCTAssertEqual(error as? JarvisChatClientError, .draftAlreadySent(expected))
        }
        let sendRevision = try await requestedRevision(sendTransport)
        XCTAssertEqual(sendRevision, 4)

        let steerTransport = AnswerTransport([refusal(4, sent: 4, messageId: "88", sessionId: "12")])
        do {
            _ = try await chat(steerTransport).steerTurn(sessionId: "12", text: "Ready", turnId: "60", draftRevision: 4)
            XCTFail("A refused revision must not steer")
        } catch {
            XCTAssertEqual(
                error as? JarvisChatClientError,
                .draftAlreadySent(DraftAlreadySent(draftRevision: 4, sentRevision: 4, messageId: "88", sessionId: "12"))
            )
        }
        let steerRevision = try await requestedRevision(steerTransport)
        XCTAssertEqual(steerRevision, 4)
        let steerCount = await steerTransport.requests().count
        XCTAssertEqual(steerCount, 1, "A refusal is never replayed")
    }

    func testARevisionOlderThanTheSentOneNamesNoMessage() async throws {
        let transport = AnswerTransport([refusal(2, sent: 5, sessionId: "12")])
        do {
            _ = try await chat(transport).sendTurn(sessionId: "12", text: "Old", draftRevision: 2)
            XCTFail("Expected a refusal")
        } catch {
            XCTAssertEqual(
                error as? JarvisChatClientError,
                .draftAlreadySent(DraftAlreadySent(draftRevision: 2, sentRevision: 5, sessionId: "12"))
            )
        }
    }

    func testEveryOtherConflictKeepsItsOldMeaning() async throws {
        let others: [HTTPResponse] = [
            HTTPResponse(statusCode: 409, body: Data(#"{"error":"Busy.","code":"chat_turn_active"}"#.utf8)),
            HTTPResponse(statusCode: 409),
            refusal(4, sent: 4, code: "windows_tab_changed"),
            refusal(3, sent: 4, messageId: "88"),
            refusal(3, sent: 4),
            refusal(4, sent: 4, messageId: "88", sessionId: "99"),
            refusal(4, sent: 4, messageId: "0"),
            refusal(4, sent: 4, messageId: "88", turnId: "89"),
            refusal(4, sent: 3),
        ]
        for answer in others {
            let sendTransport = AnswerTransport([answer])
            do {
                _ = try await chat(sendTransport).sendTurn(sessionId: "12", text: "Ready", draftRevision: 4)
                XCTFail("A 409 must not open a turn")
            } catch {
                XCTAssertEqual(error as? JarvisClientError, .httpStatus(409), String(decoding: answer.body, as: UTF8.self))
            }
            let steerTransport = AnswerTransport([answer])
            let steered = try await chat(steerTransport).steerTurn(sessionId: "12", text: "Ready", draftRevision: 4)
            XCTAssertNil(steered, "A conflict that is not a refusal still means no turn to steer")
        }

        // Without a revision there is nothing to refuse, so even a well-formed refusal is not recognised.
        let plain = AnswerTransport([refusal(4, sent: 4, messageId: "88")])
        do {
            _ = try await chat(plain).sendTurn(sessionId: "12", text: "Ready")
            XCTFail("A 409 must not open a turn")
        } catch {
            XCTAssertEqual(error as? JarvisClientError, .httpStatus(409))
        }

        // A body that names a stored message for a revision older than the sent one contradicts itself.
        let contradictory = AnswerTransport([refusal(3, sent: 4, messageId: "88")])
        do {
            _ = try await chat(contradictory).sendTurn(sessionId: "12", text: "Ready", draftRevision: 3)
            XCTFail("A 409 must not open a turn")
        } catch {
            XCTAssertEqual(error as? JarvisClientError, .httpStatus(409))
        }
    }

    func testAReplyThatIsStillStoppingRefusesASteerWithoutStoringItAndTheRequestStaysWithItsOwner() async throws {
        let stopping = HTTPResponse(
            statusCode: 409, body: Data(#"{"error":"Stopping.","code":"turn_stopping","stopping":true}"#.utf8)
        )
        let transport = AnswerTransport([stopping])
        do {
            _ = try await chat(transport).steerTurn(sessionId: "12", text: "Wait", turnId: "60")
            XCTFail("A stopping reply must not take a Steer")
        } catch {
            XCTAssertEqual(error as? JarvisChatClientError, .turnStopping)
            // Nothing was stored, so the failure is definite and no later check may settle it as a possible delivery.
            XCTAssertEqual(ChatSteeringContinuationPolicy.steerPostFate(after: error, posted: true), .notStored)
            XCTAssertFalse(ChatSteeringContinuationPolicy.isAuthInvalidationError(error))
        }
        let recorded = await transport.requests()
        XCTAssertEqual(recorded.count, 1, "A refused Steer is never replayed or sent as a request of its own")
        XCTAssertEqual(recorded.first?.headers["X-Jarvis-Turn-Id"], "60")

        // A reply that is stopping is still running: its entry decodes with the extra flag instead of being dropped.
        let listing = AnswerTransport([HTTPResponse(
            statusCode: 200,
            body: Data(#"{"turns":[{"sessionId":"12","messageId":"60","stopping":true}]}"#.utf8)
        )])
        let turns = try await chat(listing).listActiveTurns()
        XCTAssertEqual(turns, [ActiveChatTurn(sessionId: "12", messageId: "60")])

        for key in [ChatFailedRequestPlacement.backInComposer, .keptApart].map(ChatSteerEvidencePolicy.stoppingCopyKey) {
            XCTAssertNotEqual(JarvisChatLocalization.string(key, language: .en), key.rawValue)
        }
    }

    // MARK: What the refusal means for the text that was just submitted

    private func storedMessage(
        _ id: String, text: String, attachments: [String] = [], role: String = "dan", sessionID: String = "12"
    ) throws -> ChatHistoryPage {
        let row: [String: Any] = [
            "id": id, "sessionId": sessionID, "channel": "chat", "language": "en", "role": role, "text": text,
            "at": "2026-11-22T12:00:00Z", "interrupted": false, "toolCalls": [],
            "attachments": attachments.map { ["id": $0, "name": "f.png", "contentType": "image/png", "size": 4] },
        ]
        return try JSONDecoder().decode(
            ChatHistoryPage.self, from: JSONSerialization.data(withJSONObject: ["messages": [row]])
        )
    }

    func testALostResponseIsSettledAsSentAndAnythingElseStaysWithTheOwner() throws {
        let sent = DraftAlreadySent(draftRevision: 4, sentRevision: 4, messageId: "88", sessionId: "12", turnId: "88")
        func outcome(_ text: String, _ attachments: [String] = [], history: ChatHistoryPage?) -> ChatDraftAlreadySentOutcome {
            ChatDraftAlreadySentPolicy.outcome(
                for: sent, submittedText: text, submittedAttachmentIDs: attachments, history: history
            )
        }

        // The first request got through and only its response was lost.
        XCTAssertEqual(
            outcome("Ready ", history: try storedMessage("88", text: "Ready")), .alreadySent(messageID: "88")
        )
        XCTAssertEqual(
            outcome("Ready", ["5", "6"], history: try storedMessage("88", text: "Ready", attachments: ["6", "5"])),
            .alreadySent(messageID: "88")
        )

        // A distinct edit written after the lost response carries the same revision and must not be swallowed.
        XCTAssertEqual(
            outcome("Ready, and call Anna", history: try storedMessage("88", text: "Ready")),
            .keepForOwner(.editedAfterSent)
        )
        XCTAssertEqual(
            outcome("Ready", ["5"], history: try storedMessage("88", text: "Ready")), .keepForOwner(.editedAfterSent)
        )
        XCTAssertEqual(
            outcome("Ready", history: try storedMessage("88", text: "Ready", attachments: ["5"])),
            .keepForOwner(.editedAfterSent)
        )

        // Nothing proves it was sent when the stored message cannot be read or is not Dan's message in this session.
        XCTAssertEqual(outcome("Ready", history: nil), .keepForOwner(.unconfirmed))
        XCTAssertEqual(outcome("Ready", history: try storedMessage("87", text: "Ready")), .keepForOwner(.unconfirmed))
        XCTAssertEqual(
            outcome("Ready", history: try storedMessage("88", text: "Ready", role: "jarvis")), .keepForOwner(.unconfirmed)
        )
        XCTAssertEqual(
            outcome("Ready", history: try storedMessage("88", text: "Ready", sessionID: "99")), .keepForOwner(.unconfirmed)
        )

        // A newer revision was sent elsewhere: this older text has no message of its own and is never dropped.
        let older = DraftAlreadySent(draftRevision: 2, sentRevision: 5, sessionId: "12")
        XCTAssertEqual(
            ChatDraftAlreadySentPolicy.outcome(
                for: older, submittedText: "Ready", history: try storedMessage("88", text: "Ready")
            ),
            .keepForOwner(.newerSentElsewhere)
        )
    }

    func testAJoinedDraftSentWithLocalAttachmentsIsNeverTakenForTheDraftWindowsAlreadySent() throws {
        // Windows sent the unjoined draft first. The phone then joined both drafts and sends its own text with the
        // attachments that exist only on this phone: the stored message is not that text, so it comes back.
        var draft = SharedChatDraftState()
        draft.observe(.init(text: "To: Bo Bruun", revision: 3))
        draft.edit("To: Bo Bruun, and a note from the phone")
        draft.observe(.init(text: "To: Bo Bruun\n\nSection 4.2", revision: 4))
        XCTAssertTrue(draft.merge(try XCTUnwrap(draft.mergePreview)))

        let sent = DraftAlreadySent(draftRevision: 4, sentRevision: 4, messageId: "88", sessionId: "12", turnId: "88")
        let windowsMessage = try storedMessage("88", text: "To: Bo Bruun\n\nSection 4.2")
        XCTAssertEqual(
            ChatDraftAlreadySentPolicy.outcome(
                for: sent, submittedText: draft.text, submittedAttachmentIDs: ["5"], history: windowsMessage
            ),
            .keepForOwner(.editedAfterSent)
        )
        XCTAssertEqual(draft.text, "To: Bo Bruun, and a note from the phone\n\nSection 4.2", "The joined text is still the owner's")
    }

    // MARK: The backend's own answers, replayed

    private enum ReplayFailure: Error { case notRefused }

    /// Replays one backend answer through the real client and returns the typed refusal it decodes to.
    private func replayRefusal(_ json: String, steer: Bool, revision: Int, turnId: String? = nil) async throws -> DraftAlreadySent {
        let transport = AnswerTransport([HTTPResponse(statusCode: 409, body: Data(json.utf8))])
        do {
            if steer {
                _ = try await chat(transport).steerTurn(sessionId: "7", text: "Shared draft", turnId: turnId, draftRevision: revision)
            } else {
                _ = try await chat(transport).sendTurn(sessionId: "7", text: "Shared draft", draftRevision: revision)
            }
        } catch let JarvisChatClientError.draftAlreadySent(refusal) {
            let sent = await transport.requests().count
            XCTAssertEqual(sent, 1, "A refusal is never replayed")
            return refusal
        }
        throw ReplayFailure.notRefused
    }

    /// The bodies below are copied from what the backend handler returned in its own tests ("shared draft acceptance" in
    /// `engine-selector.test.ts`, which pass), so the phone is checked against the server's real words, not its own.
    func testTheBackendsOwnRefusalsAreSettledByWhatIsStoredAndNothingIsSentAgain() async throws {
        let said = "This draft was already sent. Nothing new was sent."
        func settle(_ refusal: DraftAlreadySent, stored: String, id: String) throws -> ChatDraftAlreadySentOutcome {
            ChatDraftAlreadySentPolicy.outcome(
                for: refusal, submittedText: "Shared draft", history: try storedMessage(id, text: stored, sessionID: "7")
            )
        }

        // Simultaneous send: the loser is told which message and turn won, and shows that turn instead of starting one.
        let loser = try await replayRefusal(
            #"{"error":"\#(said)","code":"draft_already_sent","draftRevision":1,"sentRevision":1,"messageId":"1","sessionId":"7","turnId":"1"}"#,
            steer: false, revision: 1
        )
        XCTAssertEqual(loser.turnId, "1")
        XCTAssertEqual(try settle(loser, stored: "Shared draft", id: "1"), .alreadySent(messageID: "1"))

        // A lost response, or Windows repeating a steer the phone already made: the stored message has no turn.
        let lost = try await replayRefusal(
            #"{"error":"\#(said)","code":"draft_already_sent","draftRevision":1,"sentRevision":1,"messageId":"2","sessionId":"7"}"#,
            steer: true, revision: 1, turnId: "1"
        )
        XCTAssertNil(lost.turnId)
        XCTAssertEqual(try settle(lost, stored: "Shared draft", id: "2"), .alreadySent(messageID: "2"))

        // Steer race: Windows names the phone's running turn, whose draft revision that turn already took. The same
        // words are a settled send; other words in that turn are an edit the owner keeps.
        let race = try await replayRefusal(
            #"{"error":"\#(said)","code":"draft_already_sent","draftRevision":1,"sentRevision":1,"messageId":"3","sessionId":"7","turnId":"3"}"#,
            steer: true, revision: 1, turnId: "3"
        )
        XCTAssertEqual(try settle(race, stored: "Shared draft", id: "3"), .alreadySent(messageID: "3"))
        XCTAssertEqual(try settle(race, stored: "Another request", id: "3"), .keepForOwner(.editedAfterSent))

        // Stale revision: an older text than the one sent names no message, so it is kept and never dropped.
        let stale = try await replayRefusal(
            #"{"error":"\#(said)","code":"draft_already_sent","draftRevision":1,"sentRevision":3}"#,
            steer: false, revision: 1
        )
        XCTAssertNil(stale.messageId)
        XCTAssertEqual(try settle(stale, stored: "Shared draft", id: "3"), .keepForOwner(.newerSentElsewhere))
    }

    func testAnIntentionalRepeatIsANewMessageAndOnlyTheStaleRetryOfTheFirstIsRefused() async throws {
        func saved(_ id: String) -> HTTPResponse {
            let message = #"{"id":"\#(id)","sessionId":"7","channel":"chat","language":"en","role":"dan","text":"Shared draft","at":"2026-11-22T12:00:00Z","interrupted":false,"toolCalls":[],"attachments":[]}"#
            return HTTPResponse(statusCode: 202, body: Data(message.utf8))
        }
        let refused = HTTPResponse(statusCode: 409, body: Data(
            #"{"error":"This draft was already sent. Nothing new was sent.","code":"draft_already_sent","draftRevision":1,"sentRevision":1,"messageId":"2","sessionId":"7"}"#.utf8
        ))
        let transport = AnswerTransport([saved("2"), saved("4"), refused])
        let client = try chat(transport)

        // The same words typed again are the next saved revision, so the server takes them as their own message.
        let first = try await client.steerTurn(sessionId: "7", text: "Shared draft", turnId: "1", draftRevision: 1)
        let repeated = try await client.steerTurn(sessionId: "7", text: "Shared draft", turnId: "1", draftRevision: 2)
        XCTAssertEqual([first?.id, repeated?.id], ["2", "4"])
        // A retry of revision 1 that was only waiting for its answer is the one the server refuses.
        do {
            _ = try await client.steerTurn(sessionId: "7", text: "Shared draft", turnId: "1", draftRevision: 1)
            XCTFail("The stale retry must be refused")
        } catch {
            XCTAssertEqual(
                error as? JarvisChatClientError,
                .draftAlreadySent(DraftAlreadySent(draftRevision: 1, sentRevision: 1, messageId: "2", sessionId: "7"))
            )
        }
    }

    func testEveryKeptRefusalHasPlainCopyThatSaysWhereTheTextWent() {
        let plain = #"\b(409|revision|server|HTTP|API)\b"#
        for reason in [ChatDraftKeepReason.editedAfterSent, .unconfirmed, .newerSentElsewhere] {
            for placement in [ChatFailedRequestPlacement.backInComposer, .keptApart] {
                let key = reason.copyKey(placement: placement)
                let text = JarvisChatLocalization.string(key, language: .en)
                XCTAssertNotEqual(text, key.rawValue)
                XCTAssertNil(text.range(of: plain, options: [.regularExpression, .caseInsensitive]), text)
                // Text that waits apart never claims to be back in the box, and says the newer draft is unchanged.
                let apart = text.range(of: "apart", options: .caseInsensitive) != nil
                XCTAssertEqual(apart, placement == .keptApart, text)
                XCTAssertEqual(text.range(of: "unchanged", options: .caseInsensitive) != nil, placement == .keptApart, text)
                XCTAssertEqual(text.range(of: "back in the", options: .caseInsensitive) != nil, placement == .backInComposer, text)
            }
        }
        // The lost-Steer and lost-Send notices follow the same rule: where the text went, and never that it was sent.
        let lostRequest: [(JarvisChatLocalizationKey, ChatFailedRequestPlacement)] = [
            (.steerSameWords, .backInComposer), (.steerSameWordsApart, .keptApart),
            (.steerUnconfirmed, .backInComposer), (.steerUnconfirmedApart, .keptApart),
            (.steerStopping, .backInComposer), (.steerStoppingApart, .keptApart),
            (.sendSameWords, .backInComposer), (.sendSameWordsApart, .keptApart),
            (.sendActiveReply, .backInComposer), (.sendActiveReplyApart, .keptApart),
        ]
        for (key, placement) in lostRequest {
            let text = JarvisChatLocalization.string(key, language: .en)
            XCTAssertNotEqual(text, key.rawValue)
            XCTAssertNil(text.range(of: plain, options: [.regularExpression, .caseInsensitive]), text)
            XCTAssertEqual(text.range(of: "apart", options: .caseInsensitive) != nil, placement == .keptApart, text)
            XCTAssertEqual(text.range(of: "unchanged", options: .caseInsensitive) != nil, placement == .keptApart, text)
            XCTAssertEqual(text.range(of: "back in the", options: .caseInsensitive) != nil, placement == .backInComposer, text)
            XCTAssertNil(text.range(of: "already sent", options: .caseInsensitive), text)
        }
        let others: [JarvisChatLocalizationKey] = [.followUpUnavailableApart]
        for key in others {
            let text = JarvisChatLocalization.string(key, language: .en)
            XCTAssertNotEqual(text, key.rawValue)
            XCTAssertNil(text.range(of: plain, options: [.regularExpression, .caseInsensitive]), text)
        }
        XCTAssertNotEqual(
            JarvisChatLocalization.string(.draftAlreadySent, language: .en), JarvisChatLocalizationKey.draftAlreadySent.rawValue
        )
    }

    // MARK: The coordinator settles a refusal in the foreground and only there

    func testTheCoordinatorSettlesARefusalInTheForegroundAndLeavesEveryOtherCaseOnItsOldPath() {
        let refused = JarvisChatClientError.draftAlreadySent(
            DraftAlreadySent(draftRevision: 4, sentRevision: 4, messageId: "88", sessionId: "12", turnId: "88")
        )

        var foreground = ChatTurnObservationCoordinator()
        let token = foreground.beginSubmission(sessionID: "12")
        foreground.markSubmissionDispatched(sessionID: "12", token: token)
        XCTAssertEqual(
            foreground.recordSubmissionFailure(error: refused, taskCancelled: false, token: token),
            .draftAlreadySent(DraftAlreadySent(draftRevision: 4, sentRevision: 4, messageId: "88", sessionId: "12", turnId: "88"))
        )
        XCTAssertFalse(foreground.pendingSubmissionRecovery, "A definite answer is not an ambiguous drop to verify later")

        var away = ChatTurnObservationCoordinator()
        let awayToken = away.beginSubmission(sessionID: "12")
        away.markSubmissionDispatched(sessionID: "12", token: awayToken)
        _ = away.suspendObservation()
        XCTAssertEqual(
            away.recordSubmissionFailure(error: refused, taskCancelled: false, token: awayToken), .failedBeforeAcceptance
        )

        // Cancelled after dispatch is an ambiguous drop: the history check, not this refusal, settles what was stored.
        var cancelled = ChatTurnObservationCoordinator()
        let cancelledToken = cancelled.beginSubmission(sessionID: "12")
        cancelled.markSubmissionDispatched(sessionID: "12", token: cancelledToken)
        XCTAssertEqual(
            cancelled.recordSubmissionFailure(error: refused, taskCancelled: true, token: cancelledToken),
            .deferRecoveryUntilActive(sessionID: "12")
        )

        // A busy conversation is still a plain failure; the refusal path never claims it.
        var busy = ChatTurnObservationCoordinator()
        let busyToken = busy.beginSubmission(sessionID: "12")
        busy.markSubmissionDispatched(sessionID: "12", token: busyToken)
        XCTAssertEqual(
            busy.recordSubmissionFailure(error: JarvisClientError.httpStatus(409), taskCancelled: false, token: busyToken),
            .failedBeforeAcceptance
        )
    }
}

private actor AnswerTransport: HTTPTransport {
    private var answers: [HTTPResponse]
    private var recorded: [HTTPRequest] = []

    init(_ answers: [HTTPResponse]) { self.answers = answers }

    func send(_ request: HTTPRequest) async throws -> HTTPResponse {
        recorded.append(request)
        return answers.isEmpty ? HTTPResponse(statusCode: 500) : answers.removeFirst()
    }

    func requests() -> [HTTPRequest] { recorded }
}

private struct FixtureTokenStore: TokenStore {
    func read() async throws -> String? { "session.fixture.token" }
    func write(_ token: String) async throws {}
    func delete() async throws {}
}

private struct FixtureTokenProvider: AccessTokenProvider {
    func currentToken(for request: HTTPRequest) async throws -> String { "entra.fixture.token" }
    func requestSignIn() async {}
}

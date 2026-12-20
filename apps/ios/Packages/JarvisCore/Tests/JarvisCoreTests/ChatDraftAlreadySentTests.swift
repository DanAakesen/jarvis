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

    func testEveryKeptRefusalHasPlainCopyThatNamesNothingInternal() {
        for reason in [ChatDraftKeepReason.editedAfterSent, .unconfirmed, .newerSentElsewhere] {
            let text = JarvisChatLocalization.string(reason.copyKey, language: .en)
            XCTAssertNotEqual(text, reason.copyKey.rawValue)
            XCTAssertNil(text.range(of: #"\b(409|revision|server|HTTP|API)\b"#, options: [.regularExpression, .caseInsensitive]), text)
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

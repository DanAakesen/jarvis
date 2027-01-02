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

    /// The backend's refusal of a composite whose earlier draft was sent first: `sentRevision` is below the refused
    /// revision and `currentRevision` above it. It may also name the message of the older send (`sentMessageId`).
    private func supersededRefusal(
        _ revision: Int, sent: Int, current: Int?, reason: String? = "superseded_composite", sessionId: String? = "12",
        messageId: String? = nil, turnId: String? = nil, sentMessageId: String? = "77"
    ) -> HTTPResponse {
        var body: [String: Any] = [
            "error": "Already sent.", "code": "draft_already_sent", "draftRevision": revision, "sentRevision": sent,
        ]
        body["reason"] = reason
        body["currentRevision"] = current
        body["sessionId"] = sessionId
        body["messageId"] = messageId
        body["turnId"] = turnId
        body["sentMessageId"] = sentMessageId
        body["sentSessionId"] = sessionId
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

    func testASupersededCompositeIsTypedOnBothRoutesAndNeverReadAsSentOrBusy() async throws {
        // Revision 5 was made by adding a passage to revision 4, and revision 4 was sent first. The server stored
        // nothing for 5 and now holds 6. The message it names for the older send is never read.
        let expected = DraftAlreadySent(draftRevision: 5, sentRevision: 4, sessionId: "12", currentRevision: 6)
        XCTAssertTrue(expected.isSupersededComposite)
        XCTAssertNil(expected.messageId)

        let sendTransport = AnswerTransport([supersededRefusal(5, sent: 4, current: 6)])
        do {
            _ = try await chat(sendTransport).sendTurn(sessionId: "12", text: "A and P", draftRevision: 5)
            XCTFail("A superseded composite must not open a turn")
        } catch {
            XCTAssertEqual(error as? JarvisChatClientError, .draftAlreadySent(expected))
        }
        let sendCount = await sendTransport.requests().count
        XCTAssertEqual(sendCount, 1, "A refusal is never replayed")

        let steerTransport = AnswerTransport([supersededRefusal(5, sent: 4, current: 6)])
        do {
            _ = try await chat(steerTransport).steerTurn(sessionId: "12", text: "A and P", turnId: "60", draftRevision: 5)
            XCTFail("A superseded composite must not steer")
        } catch {
            XCTAssertEqual(error as? JarvisChatClientError, .draftAlreadySent(expected))
        }
        let steerCount = await steerTransport.requests().count
        XCTAssertEqual(steerCount, 1, "A refusal is never replayed")
    }

    func testASupersededRefusalThatDoesNotFitItsOwnShapeKeepsTheOldMeaningOfTheConflict() async throws {
        let notSuperseded: [HTTPResponse] = [
            supersededRefusal(5, sent: 4, current: 6, reason: nil),
            supersededRefusal(5, sent: 4, current: 6, reason: "something_else"),
            supersededRefusal(5, sent: 4, current: nil),
            supersededRefusal(5, sent: 4, current: 5),
            supersededRefusal(5, sent: 4, current: 4),
            supersededRefusal(5, sent: 4, current: 6, messageId: "88"),
            supersededRefusal(5, sent: 4, current: 6, turnId: "88"),
            supersededRefusal(5, sent: 4, current: 2_147_483_648),
            supersededRefusal(5, sent: 4, current: 6, sessionId: "99"),
            // A refusal for another revision than the one this request carried is never recognised.
            supersededRefusal(6, sent: 4, current: 7),
        ]
        for answer in notSuperseded {
            let transport = AnswerTransport([answer])
            do {
                _ = try await chat(transport).sendTurn(sessionId: "12", text: "A and P", draftRevision: 5)
                XCTFail("A 409 must not open a turn")
            } catch {
                XCTAssertEqual(error as? JarvisClientError, .httpStatus(409), String(decoding: answer.body, as: UTF8.self))
            }
        }

        // The tag only counts below the refused revision: a plain refusal that carries a stray reason stays plain.
        let stray = try await replayRefusal(
            #"{"code":"draft_already_sent","draftRevision":5,"sentRevision":5,"messageId":"88","sessionId":"7","reason":"superseded_composite","currentRevision":6}"#,
            steer: false, revision: 5
        )
        XCTAssertFalse(stray.isSupersededComposite)
        XCTAssertEqual(stray.messageId, "88")
    }

    func testAnOlderRefusalNamingASentMessageIsNeverSettledByThatMessage() async throws {
        // `sentMessageId` on an older revision names the newest sent message, not this revision's words. Even when that
        // message reads exactly like the submitted text, nothing proves it was this request, so it stays with the owner.
        let older = try await replayRefusal(
            #"{"code":"draft_already_sent","draftRevision":2,"sentRevision":5,"sessionId":"7","sentMessageId":"88","sentSessionId":"7"}"#,
            steer: false, revision: 2
        )
        XCTAssertFalse(older.isSupersededComposite)
        XCTAssertNil(older.messageId)
        XCTAssertEqual(
            ChatDraftAlreadySentPolicy.outcome(
                for: older, submittedText: "Ready", history: try storedMessage("88", text: "Ready", sessionID: "7")
            ),
            .keepForOwner(.newerSentElsewhere)
        )
    }

    func testASupersededCompositeIsSplitOnlyWhenThisDeviceSawExactlyThatCompositeAndNothingElseWasInIt() throws {
        let refused = DraftAlreadySent(draftRevision: 5, sentRevision: 4, sessionId: "12", currentRevision: 6)
        let saw = ChatSentDraftEvidence(revision: 5, savedText: "A\n\nP", passageBaseRevision: 4)
        func outcome(
            _ text: String = "A\n\nP", attachments: [String] = [], frame: Bool = false, evidence: ChatSentDraftEvidence?,
            refusal: DraftAlreadySent? = nil
        ) -> ChatDraftAlreadySentOutcome {
            ChatDraftAlreadySentPolicy.outcome(
                for: refusal ?? refused, submittedText: text, submittedAttachmentIDs: attachments, carriesFrame: frame,
                sentDraft: evidence, history: nil
            )
        }

        XCTAssertEqual(outcome(evidence: saw), .supersededComposite(provenSplit: true))
        XCTAssertEqual(outcome("  A\n\nP\n", evidence: saw), .supersededComposite(provenSplit: true))

        // Every missing or mismatching piece of evidence keeps the whole text apart. Nothing is ever settled as sent.
        let unproven = ChatDraftAlreadySentOutcome.supersededComposite(provenSplit: false)
        XCTAssertEqual(outcome(evidence: nil), unproven, "A device that never read the mark proves nothing")
        XCTAssertEqual(outcome(evidence: .init(revision: 5, savedText: "A\n\nP", passageBaseRevision: nil)), unproven)
        XCTAssertEqual(outcome(evidence: .init(revision: 5, savedText: "A\n\nP", passageBaseRevision: 3)), unproven)
        XCTAssertEqual(outcome(evidence: .init(revision: 4, savedText: "A\n\nP", passageBaseRevision: 4)), unproven)
        XCTAssertEqual(outcome("A\n\nP and more", evidence: saw), unproven, "Words the device did not save are its own")
        XCTAssertEqual(outcome(attachments: ["5"], evidence: saw), unproven)
        XCTAssertEqual(outcome(frame: true, evidence: saw), unproven)
        let sentFirstElsewhere = DraftAlreadySent(draftRevision: 5, sentRevision: 3, sessionId: "12", currentRevision: 6)
        let sawBoth = ChatSentDraftEvidence(revision: 5, savedText: "A\n\nP\n\nQ", passageBaseRevision: 4)

        // Two passages added one after another: the mark this device read names the latest (4) while the message that
        // holds A is at 3. The gap between the revisions decides nothing, the refusal's reason and this exact revision do.
        XCTAssertEqual(
            outcome("A\n\nP\n\nQ", evidence: sawBoth, refusal: sentFirstElsewhere), .supersededComposite(provenSplit: true)
        )
        XCTAssertEqual(
            outcome("A\n\nP\n\nQ", evidence: .init(revision: 5, savedText: "A\n\nP\n\nQ", passageBaseRevision: nil), refusal: sentFirstElsewhere),
            unproven, "Without the mark this device cannot tell the passages from words it typed"
        )
        XCTAssertEqual(outcome("A\n\nP\n\nQ and more", evidence: sawBoth, refusal: sentFirstElsewhere), unproven)
        XCTAssertEqual(outcome("A\n\nP\n\nQ", attachments: ["5"], evidence: sawBoth, refusal: sentFirstElsewhere), unproven)
        XCTAssertEqual(
            outcome("A\n\nP\n\nQ", evidence: .init(revision: 4, savedText: "A\n\nP\n\nQ", passageBaseRevision: 4), refusal: sentFirstElsewhere),
            unproven, "Another revision than the one the refusal names"
        )
    }

    func testSupersededCompositeCopyIsPlainAndSaysWhereTheTextWent() {
        let plain = #"\b(409|revision|server|HTTP|API)\b"#
        let sent = JarvisChatLocalization.string(.draftSupersededSent, language: .en)
        let apart = JarvisChatLocalization.string(.draftSupersededApart, language: .en)
        XCTAssertNotEqual(sent, JarvisChatLocalizationKey.draftSupersededSent.rawValue)
        XCTAssertNotEqual(apart, JarvisChatLocalizationKey.draftSupersededApart.rawValue)
        for text in [sent, apart] {
            XCTAssertNil(text.range(of: plain, options: [.regularExpression, .caseInsensitive]), text)
            XCTAssertNil(text.range(of: "back in the", options: .caseInsensitive), "It never goes back into the box")
        }
        XCTAssertNil(sent.range(of: "apart", options: .caseInsensitive))
        XCTAssertNotNil(apart.range(of: "apart", options: .caseInsensitive))
        XCTAssertNotNil(apart.range(of: "Check Chat", options: .caseInsensitive))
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
            (.submissionUnproven, .backInComposer), (.submissionUnprovenApart, .keptApart),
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

/// A press of Send or Steer carries its own id. The server names a press it already stored, and the phone takes that as
/// proof of storage only when the id, the conversation and the route it really posted to all agree; every other answer
/// keeps the words with their owner and sends nothing again.
final class ChatSubmissionPressTests: XCTestCase {
    private let id = ChatSubmissionID("2f1c1f0e-5a53-4d6c-9b8e-0c5d3f6a7b19")!

    private func json(_ fields: [String: Any]) -> HTTPResponse {
        HTTPResponse(statusCode: 409, body: (try? JSONSerialization.data(withJSONObject: fields)) ?? Data())
    }

    private func stored(
        id: String? = nil, kind: String = "turn", session: String = "12", message: String = "88", source: String? = nil,
        turn: String? = nil
    ) -> [String: Any] {
        var fields: [String: Any] = [
            "error": "Already stored.", "code": "submission_received", "submissionId": id ?? self.id.rawValue.uppercased(),
            "kind": kind, "sessionId": session, "messageId": message, "sourceTurnId": source ?? message,
        ]
        fields["turnId"] = turn
        return fields
    }

    private func sentBody(_ request: HTTPRequest) throws -> [String: Any] {
        try XCTUnwrap(JSONSerialization.jsonObject(with: try XCTUnwrap(request.body)) as? [String: Any])
    }

    func testBothRoutesCarryTheIDOfTheirPressAndOmitItWhenThereIsNone() async throws {
        let busy = HTTPResponse(statusCode: 409, body: Data(#"{"error":"Busy.","code":"chat_turn_active"}"#.utf8))
        let transport = ScriptedTransport(Array(repeating: .success(busy), count: 4))
        let client = try pressChat(transport)
        _ = try? await client.sendTurn(sessionId: "12", text: "Ready", submissionId: id)
        _ = try? await client.sendTurn(sessionId: "12", text: "Ready")
        _ = try? await client.steerTurn(sessionId: "12", text: "Ready", turnId: "60", submissionId: id)
        _ = try? await client.steerTurn(sessionId: "12", text: "Ready", turnId: "60")
        let sent = try await transport.requests().map { try sentBody($0) }
        XCTAssertEqual(sent.map { $0["submissionId"] as? String }, [id.rawValue, nil, id.rawValue, nil])
    }

    func testASelectedEmailTravelsOnlyWithItsOwnTurnAndKeepsItsRefusal() async throws {
        let selection = JarvisMailSelection(accountId: "acct", threadId: "thread", messageId: "message", revision: "rev-2")
        let press = ChatHeldPress.begin(mailSelection: selection)
            .posted(ChatHeldPress.Attempt(kind: .turn, sessionID: "12"))
        XCTAssertEqual(press.mailSelection, selection, "A retry of the same press asks about the same email")
        let renewed = try XCTUnwrap(press.renewed())
        XCTAssertEqual(renewed.mailSelection, selection, "A file added to it never drops the email")
        XCTAssertNotEqual(renewed.id, press.id)
        XCTAssertNil(ChatHeldPress.begin().mailSelection)
        XCTAssertNil(ChatHeldPress.begin().renewed())

        let refused = json(["error": "Mail selection unavailable", "code": "mail_selection_unavailable"])
        let transport = ScriptedTransport([.success(refused), .success(refused)])
        let client = try pressChat(transport)
        do {
            _ = try await client.sendTurn(sessionId: "12", text: "Summarize", mailSelection: press.mailSelection)
            XCTFail("A refused selection starts nothing")
        } catch {
            XCTAssertEqual(error as? JarvisChatClientError, .mailSelectionUnavailable)
        }
        _ = try? await client.sendTurn(sessionId: "12", text: "Ready")
        let requests = await transport.requests()
        XCTAssertEqual(requests.count, 2, "A refusal is never replayed")
        let sent = try requests.map { try sentBody($0) }
        XCTAssertEqual(sent[0]["mailSurface"] as? String, "iphone")
        XCTAssertEqual(sent[0]["mailSelection"] as? [String: String],
                       ["accountId": "acct", "threadId": "thread", "messageId": "message", "revision": "rev-2"])
        XCTAssertNil(sent[1]["mailSurface"])
        XCTAssertNil(sent[1]["mailSelection"])
    }

    func testAPressTheServerAlreadyStoredIsNamedOnBothRoutesAndNeverSentAgain() async throws {
        let turnReceipt = ChatSubmissionReceipt(
            submissionID: id, kind: .turn, sessionID: "12", messageID: "88", sourceTurnID: "88", turnID: "88"
        )
        let steerReceipt = ChatSubmissionReceipt(
            submissionID: id, kind: .steer, sessionID: "12", messageID: "90", sourceTurnID: "60", turnID: "60"
        )
        func received(
            _ transport: ScriptedTransport, steering: Bool, file: StaticString = #filePath, line: UInt = #line
        ) async throws -> JarvisChatClientError? {
            do {
                if steering {
                    _ = try await pressChat(transport).steerTurn(sessionId: "12", text: "Ready", turnId: "60", submissionId: id)
                } else {
                    _ = try await pressChat(transport).sendTurn(sessionId: "12", text: "Ready", submissionId: id)
                }
                XCTFail("A press that was stored must not start anything", file: file, line: line)
                return nil
            } catch {
                return error as? JarvisChatClientError
            }
        }

        // The id comes back in either case and is read case-insensitively; the turn id is optional.
        let sendTransport = ScriptedTransport([.success(json(stored(turn: "88")))])
        let sendAnswer = try await received(sendTransport, steering: false)
        XCTAssertEqual(sendAnswer, .submissionReceived(turnReceipt))
        let steerTransport = ScriptedTransport([.success(json(stored(kind: "steer", message: "90", source: "60", turn: "60")))])
        let steerAnswer = try await received(steerTransport, steering: true)
        XCTAssertEqual(steerAnswer, .submissionReceived(steerReceipt))
        let finished = ScriptedTransport([.success(json(stored()))])
        let finishedAnswer = try await received(finished, steering: false)
        XCTAssertEqual(finishedAnswer, .submissionReceived(ChatSubmissionReceipt(
            submissionID: id, kind: .turn, sessionID: "12", messageID: "88", sourceTurnID: "88"
        )))
        for transport in [sendTransport, steerTransport, finished] {
            let count = await transport.requests().count
            XCTAssertEqual(count, 1, "An answer about a stored press is never replayed")
        }

        // The same words under another id are another press, and the server says so.
        let conflict = json(["error": "Different words.", "code": "submission_conflict", "submissionId": id.rawValue.uppercased()])
        let conflictedSend = try await received(ScriptedTransport([.success(conflict)]), steering: false)
        let conflictedSteer = try await received(ScriptedTransport([.success(conflict)]), steering: true)
        XCTAssertEqual(conflictedSend, .submissionConflict(id))
        XCTAssertEqual(conflictedSteer, .submissionConflict(id))
    }

    func testALostAnswerIsRetriedWithTheSameIDOnTheSameOrTheOtherRoute() async throws {
        // A Steer whose answer was lost is retried as a Send of the same press: the server may have stored it as a Steer,
        // and says so, so that the retry never stores the words a second time.
        let lostSteer = ScriptedTransport([
            .failure(JarvisClientError.networkFailure),
            .success(json(stored(kind: "steer", message: "90", source: "60", turn: "60"))),
        ])
        let client = try pressChat(lostSteer)
        do {
            _ = try await client.steerTurn(sessionId: "12", text: "Ready", turnId: "60", submissionId: id)
            XCTFail("A lost answer is not an answer")
        } catch {}
        do {
            _ = try await client.sendTurn(sessionId: "12", text: "Ready", submissionId: id)
            XCTFail("A press the server stored must not start a turn")
        } catch {
            XCTAssertEqual(
                error as? JarvisChatClientError,
                .submissionReceived(ChatSubmissionReceipt(
                    submissionID: id, kind: .steer, sessionID: "12", messageID: "90", sourceTurnID: "60", turnID: "60"
                ))
            )
        }
        let requests = await lostSteer.requests()
        XCTAssertEqual(requests.map { $0.url.lastPathComponent }, ["steer", "turns"])
        let sent = try requests.map { try sentBody($0) }
        XCTAssertEqual(sent.map { $0["submissionId"] as? String }, [id.rawValue, id.rawValue])

        // A Send whose answer was lost and is pressed again comes back as the stored message.
        let lostSend = ScriptedTransport([.failure(JarvisClientError.networkFailure), .success(json(stored(turn: "88")))])
        let again = try pressChat(lostSend)
        do { _ = try await again.sendTurn(sessionId: "12", text: "Ready", submissionId: id) } catch {}
        do {
            _ = try await again.sendTurn(sessionId: "12", text: "Ready", submissionId: id)
            XCTFail("A press the server stored must not start a turn")
        } catch {
            XCTAssertEqual((error as? JarvisChatClientError)?.submissionReceipt?.messageID, "88")
        }
    }

    func testAnAnswerThatDoesNotProveThePressKeepsTheOldMeaningOfTheConflict() async throws {
        let otherID = ChatSubmissionID.mint().rawValue
        let unrecognised: [[String: Any]] = [
            stored(id: otherID),
            stored(id: "urn:uuid:" + id.rawValue),
            stored(kind: "other"),
            stored(kind: "turn", message: "88", source: "89"),
            stored(kind: "turn", message: "88", turn: "89"),
            stored(kind: "steer", message: "90", source: "60", turn: "61"),
            stored(message: "0"),
            stored(session: "x"),
            ["code": "submission_received", "submissionId": id.rawValue],
            ["code": "submission_conflict", "submissionId": otherID],
            ["code": "submission_conflict"],
            ["code": "submission_received", "submissionId": id.rawValue, "pad": String(repeating: "x", count: 17_000)],
        ]
        for fields in unrecognised {
            let answer = json(fields)
            let sendTransport = ScriptedTransport([.success(answer)])
            do {
                _ = try await pressChat(sendTransport).sendTurn(sessionId: "12", text: "Ready", submissionId: id)
                XCTFail("A 409 must not open a turn")
            } catch {
                XCTAssertEqual(error as? JarvisClientError, .httpStatus(409), String(decoding: answer.body.prefix(200), as: UTF8.self))
            }
            let steered = try await pressChat(ScriptedTransport([.success(answer)]))
                .steerTurn(sessionId: "12", text: "Ready", turnId: "60", submissionId: id)
            XCTAssertNil(steered, "A conflict that proves nothing still means no turn to steer")
        }

        // A press sent without an id is never matched, whatever the server names.
        do {
            _ = try await pressChat(ScriptedTransport([.success(json(stored()))])).sendTurn(sessionId: "12", text: "Ready")
            XCTFail("A 409 must not open a turn")
        } catch {
            XCTAssertEqual(error as? JarvisClientError, .httpStatus(409))
        }

        // An older server knows no id: its refusals mean what they always meant, with or without one sent.
        let stopping = json(["error": "Stopping.", "code": "turn_stopping"])
        do {
            _ = try await pressChat(ScriptedTransport([.success(stopping)]))
                .steerTurn(sessionId: "12", text: "Ready", turnId: "60", submissionId: id)
            XCTFail("A stopping reply takes no steering")
        } catch {
            XCTAssertEqual(error as? JarvisChatClientError, .turnStopping)
        }
        let sentRevision = json(["error": "Sent.", "code": "draft_already_sent", "draftRevision": 4, "sentRevision": 4, "messageId": "88"])
        do {
            _ = try await pressChat(ScriptedTransport([.success(sentRevision)]))
                .sendTurn(sessionId: "12", text: "Ready", draftRevision: 4, submissionId: id)
            XCTFail("A sent revision must not open a turn")
        } catch {
            let refusal = (error as? JarvisChatClientError)?.draftRefusal
            XCTAssertEqual(refusal?.sentRevision, 4)
            XCTAssertEqual(refusal?.messageId, "88")
        }

        // The press is read before the revision, so a stored press is named even when its revision was sent too.
        var both = stored(turn: "88")
        both["draftRevision"] = 4
        both["sentRevision"] = 4
        do {
            _ = try await pressChat(ScriptedTransport([.success(json(both))]))
                .sendTurn(sessionId: "12", text: "Ready", draftRevision: 4, submissionId: id)
            XCTFail("A stored press must not open a turn")
        } catch {
            XCTAssertEqual((error as? JarvisChatClientError)?.submissionReceipt?.messageID, "88")
        }
    }

    func testTheEchoOfAStoredPressIsReadLeniently() throws {
        func message(_ extra: [String: Any]) throws -> ChatMessage {
            var fields: [String: Any] = ["id": "88", "sessionId": "12", "role": "dan", "text": "Ready", "at": "2026-11-22T12:00:00Z"]
            fields.merge(extra) { $1 }
            return try JSONDecoder().decode(ChatMessage.self, from: JSONSerialization.data(withJSONObject: fields))
        }
        let echoed = try message(["submissionId": id.rawValue.uppercased(), "sourceTurnId": "60"])
        XCTAssertEqual(echoed.submissionId, id)
        XCTAssertEqual(echoed.sourceTurnId, "60")
        // An older server sends none, and a malformed echo is none: the stored message is never dropped for it.
        let older = try message([:])
        XCTAssertNil(older.submissionId)
        XCTAssertNil(older.sourceTurnId)
        let echoes: [Any] = ["not-an-id", "urn:uuid:" + id.rawValue, 7, ["x": 1]]
        for bad in echoes {
            let malformed = try message(["submissionId": bad])
            XCTAssertNil(malformed.submissionId)
            XCTAssertEqual(malformed.text, "Ready")
        }
    }

    func testAReceiptProvesStorageOnlyForAPressThatReallyPostedThereUnderItsOwnID() {
        func receipt(
            _ submission: ChatSubmissionID? = nil, kind: ChatSubmissionReceipt.Kind = .turn, session: String = "12",
            message: String = "88", source: String = "88", turn: String? = nil
        ) -> ChatSubmissionReceipt {
            ChatSubmissionReceipt(
                submissionID: submission ?? id, kind: kind, sessionID: session, messageID: message, sourceTurnID: source, turnID: turn
            )
        }
        func isProof(_ press: ChatHeldPress, _ receipt: ChatSubmissionReceipt) -> Bool {
            press.verdict(for: receipt) == .storedHere(receipt)
        }
        // The id is minted by the press, so the press under test takes it from there.
        func press(_ attempts: ChatHeldPress.Attempt...) -> ChatHeldPress {
            attempts.reduce(ChatHeldPress.begin()) { $0.posted($1) }
        }

        let send = press(.init(kind: .turn, sessionID: "12"))
        func own(_ r: ChatSubmissionReceipt, of press: ChatHeldPress) -> ChatSubmissionReceipt {
            ChatSubmissionReceipt(
                submissionID: press.id, kind: r.kind, sessionID: r.sessionID, messageID: r.messageID,
                sourceTurnID: r.sourceTurnID, turnID: r.turnID
            )
        }
        XCTAssertTrue(isProof(send, own(receipt(turn: "88"), of: send)))
        XCTAssertTrue(isProof(send, own(receipt(), of: send)), "The turn id is present only while the turn can be followed")
        // Another press, another conversation, another route, or an answer that contradicts itself proves nothing.
        XCTAssertFalse(isProof(send, receipt()))
        XCTAssertFalse(isProof(send, own(receipt(session: "99"), of: send)))
        XCTAssertFalse(isProof(send, own(receipt(kind: .steer, message: "90", source: "60", turn: "60"), of: send)))
        XCTAssertFalse(isProof(send, own(receipt(message: "88", source: "89"), of: send)))
        XCTAssertFalse(isProof(send, own(receipt(turn: "89"), of: send)))
        let blank = ChatHeldPress.begin()
        XCTAssertFalse(isProof(blank, own(receipt(), of: blank)), "A press that posted nothing owns no stored message")

        // A Steer is stored against the turn it was aimed at, and a press that never knew its turn cannot claim one.
        let steer = press(.init(kind: .steer, sessionID: "12", targetTurnID: "60"))
        XCTAssertTrue(isProof(steer, own(receipt(kind: .steer, message: "90", source: "60", turn: "60"), of: steer)))
        XCTAssertFalse(isProof(steer, own(receipt(kind: .steer, message: "90", source: "61", turn: "61"), of: steer)))
        XCTAssertFalse(isProof(steer, own(receipt(kind: .turn, message: "88", source: "88"), of: steer)))
        let blind = press(.init(kind: .steer, sessionID: "12"))
        XCTAssertFalse(isProof(blind, own(receipt(kind: .steer, message: "90", source: "60"), of: blind)))

        // A Steer whose answer was lost and was then sent as a Send may have been stored either way.
        let both = press(.init(kind: .steer, sessionID: "12", targetTurnID: "60"), .init(kind: .turn, sessionID: "12"))
        XCTAssertTrue(isProof(both, own(receipt(kind: .steer, message: "90", source: "60"), of: both)))
        XCTAssertTrue(isProof(both, own(receipt(), of: both)))
        XCTAssertEqual(both.posted(.init(kind: .turn, sessionID: "12")).attempts.count, 2)

        // A new press is a new id, even for the same words, and an unproven press tells its owner where the words are.
        XCTAssertNotEqual(ChatHeldPress.begin().id, ChatHeldPress.begin().id)
        XCTAssertEqual(ChatHeldPress.unprovenCopyKey(placement: .backInComposer), .submissionUnproven)
        XCTAssertEqual(ChatHeldPress.unprovenCopyKey(placement: .keptApart), .submissionUnprovenApart)
    }

    private func storedRow(
        _ id: String, session: String = "12", role: String = "dan", _ echo: [String: Any] = [:]
    ) -> [String: Any] {
        var fields: [String: Any] = [
            "id": id, "sessionId": session, "channel": "chat", "language": "en", "role": role, "text": "Yes, book it",
            "at": "2026-11-22T12:00:00Z", "interrupted": false, "toolCalls": [], "attachments": [],
        ]
        fields.merge(echo) { $1 }
        return fields
    }

    private func storedMessage(_ row: [String: Any]) throws -> ChatHistoryMessage {
        try JSONDecoder().decode(ChatHistoryMessage.self, from: JSONSerialization.data(withJSONObject: row))
    }

    private func runningTurn(_ message: String, session: String = "12", submission: String? = nil) throws -> ActiveChatTurn {
        var fields: [String: Any] = ["sessionId": session, "messageId": message, "language": "en"]
        fields["submissionId"] = submission
        return try JSONDecoder().decode(ActiveChatTurn.self, from: JSONSerialization.data(withJSONObject: fields))
    }

    private func echo(_ press: ChatHeldPress, _ kind: String, source: String, upper: Bool = false) -> [String: Any] {
        [
            "submissionId": upper ? press.id.rawValue.uppercased() : press.id.rawValue,
            "submissionKind": kind, "sourceTurnId": source,
        ]
    }

    func testTheHistoryNamesAPressByItsOwnIDAndProvesStorageOnly() throws {
        let send = ChatHeldPress.begin().posted(.init(kind: .turn, sessionID: "12"))
        let steer = ChatHeldPress.begin().posted(.init(kind: .steer, sessionID: "12", targetTurnID: "60"))
        let other = ChatHeldPress.begin()

        // The phone mints a lowercase id and the server may answer in either case.
        XCTAssertEqual(send.id.rawValue, send.id.rawValue.lowercased())
        for upper in [false, true] {
            XCTAssertEqual(
                send.proof(in: try storedMessage(storedRow("88", echo(send, "turn", source: "88", upper: upper)))),
                ChatSubmissionReceipt(submissionID: send.id, kind: .turn, sessionID: "12", messageID: "88", sourceTurnID: "88")
            )
            XCTAssertEqual(
                steer.proof(in: try storedMessage(storedRow("90", echo(steer, "steer", source: "60", upper: upper))))?.messageID,
                "90"
            )
        }

        // A lost Steer 202, found after the root finished and Windows began a later root with the same words.
        let page = try JSONDecoder().decode(
            ChatHistoryPage.self,
            from: JSONSerialization.data(withJSONObject: ["messages": [
                storedRow("60", echo(other, "turn", source: "60")),
                storedRow("90", echo(steer, "steer", source: "60")),
                storedRow("95", echo(other, "turn", source: "95")),
            ]])
        )
        XCTAssertEqual(steer.proof(in: page)?.messageID, "90")
        XCTAssertNil(send.proof(in: page))

        // None of these is proof: another device's press with identical words, no echo at all (an older server), the
        // id under another conversation (another account), a later root, the other route, a contradicting root,
        // another author, and an unreadable kind or target.
        let nothing: [[String: Any]] = [
            storedRow("89", echo(other, "turn", source: "89")),
            storedRow("88"),
            storedRow("88", session: "99", echo(send, "turn", source: "88")),
            storedRow("91", echo(steer, "steer", source: "70")),
            storedRow("88", echo(send, "steer", source: "60")),
            storedRow("90", echo(steer, "turn", source: "90")),
            storedRow("88", echo(send, "turn", source: "87")),
            storedRow("88", role: "jarvis", echo(send, "turn", source: "88")),
            storedRow("88", echo(send, "later", source: "88")),
            storedRow("88", echo(send, "voice", source: "88")),
            storedRow("88", ["submissionId": send.id.rawValue, "submissionKind": "turn"]),
            storedRow("88", ["submissionId": "not-an-id", "submissionKind": "turn", "sourceTurnId": "88"]),
        ]
        for row in nothing {
            let message = try storedMessage(row)
            XCTAssertNil(send.proof(in: message), "\(row)")
            XCTAssertNil(steer.proof(in: message), "\(row)")
        }
        // The same words are never looked at, so a draft with different words still names its own stored message.
        XCTAssertNotNil(
            send.proof(in: try storedMessage(storedRow("88", echo(send, "turn", source: "88")).merging(["text": "Edited"]) { $1 }))
        )

        // A Steer whose answer was lost and was sent again as a Send may be stored on either route.
        let both = steer.posted(.init(kind: .turn, sessionID: "12"))
        XCTAssertNotNil(both.proof(in: try storedMessage(storedRow("90", echo(both, "steer", source: "60")))))
        XCTAssertNotNil(both.proof(in: try storedMessage(storedRow("88", echo(both, "turn", source: "88")))))
    }

    func testTheRunningTurnsListNamesOnlyTheOpeningSendOfAPress() throws {
        let send = ChatHeldPress.begin().posted(.init(kind: .turn, sessionID: "12"))
        let steer = ChatHeldPress.begin().posted(.init(kind: .steer, sessionID: "12", targetTurnID: "60"))
        let other = ChatHeldPress.begin()

        for echoed in [send.id.rawValue, send.id.rawValue.uppercased()] {
            let turns = [try runningTurn("46", submission: other.id.rawValue), try runningTurn("88", submission: echoed)]
            XCTAssertEqual(
                send.proof(in: turns),
                ChatSubmissionReceipt(
                    submissionID: send.id, kind: .turn, sessionID: "12", messageID: "88", sourceTurnID: "88", turnID: "88"
                )
            )
            // It names the press that opened the turn, so it is never evidence of a Steer into it.
            XCTAssertNil(steer.proof(in: [try runningTurn("60", submission: steer.id.rawValue)]))
            XCTAssertNotNil(steer.posted(.init(kind: .turn, sessionID: "12")).proof(in: [try runningTurn("88", submission: steer.id.rawValue)]))
        }
        // A later root of another device with the same words, no id (an older server), another conversation and an
        // unreadable id are all only a turn to watch.
        let watched = [
            try runningTurn("46", submission: other.id.rawValue), try runningTurn("47"),
            try runningTurn("88", session: "99", submission: send.id.rawValue),
            try runningTurn("88", submission: "not-an-id"),
        ]
        XCTAssertNil(send.proof(in: watched))
        XCTAssertEqual(watched.last?.messageId, "88")
        XCTAssertNil(watched.last?.submissionId)
        // The id is evidence about a turn and not part of what the turn is.
        XCTAssertEqual(try runningTurn("88", submission: send.id.rawValue), try runningTurn("88"))
        XCTAssertEqual(Set([try runningTurn("88", submission: send.id.rawValue), try runningTurn("88")]).count, 1)
    }

    func testOnlyThisPressSendIsProvenByTheEventOfItsOwnStream() throws {
        let send = ChatHeldPress.begin().posted(.init(kind: .turn, sessionID: "12"))
        let steer = ChatHeldPress.begin().posted(.init(kind: .steer, sessionID: "12", targetTurnID: "60"))
        func event(_ id: String, _ echo: [String: Any] = [:]) throws -> ChatMessage {
            var fields: [String: Any] = ["id": id, "sessionId": "12", "role": "dan", "text": "Ready", "at": "2026-11-22T12:00:00Z"]
            fields.merge(echo) { $1 }
            return try JSONDecoder().decode(ChatMessage.self, from: JSONSerialization.data(withJSONObject: fields))
        }
        XCTAssertEqual(send.proof(inUserEvent: try event("88", ["submissionId": send.id.rawValue.uppercased()]))?.turnID, "88")
        // A followed turn's event carries another press's id or none, and a Steer is proven by its answer or the history.
        XCTAssertNil(send.proof(inUserEvent: try event("46", ["submissionId": ChatHeldPress.begin().id.rawValue])))
        XCTAssertNil(send.proof(inUserEvent: try event("46")))
        XCTAssertNil(steer.proof(inUserEvent: try event("88", ["submissionId": steer.id.rawValue])))
    }

    func testAHeldPressKeepsItsIDOnlyWhileTheComposerIsExactlyAsItLeftIt() {
        var composer = ComposerDraft(text: "Ready")
        let press = ChatHeldPress.begin()
        _ = composer.consume()
        XCTAssertTrue(composer.restore("Ready", revision: composer.revision))
        let files = [UUID()]
        let claim = ChatPressClaim(press: press, composer: composer, attachmentIDs: files)
        XCTAssertTrue(claim.holds(composer: composer, attachmentIDs: files))

        // Typing again, even back to the same words, is another press, and so is a different set of files.
        var edited = composer
        edited.replace(with: "Ready now")
        XCTAssertFalse(claim.holds(composer: edited, attachmentIDs: files))
        edited.replace(with: "Ready")
        XCTAssertFalse(claim.holds(composer: edited, attachmentIDs: files))
        XCTAssertFalse(claim.holds(composer: composer, attachmentIDs: []))
        XCTAssertFalse(claim.holds(composer: composer, attachmentIDs: files + [UUID()]))
        // A draft that was sent and typed again is a new input session.
        var next = composer
        _ = next.consume()
        next.replace(with: "Ready")
        XCTAssertFalse(claim.holds(composer: next, attachmentIDs: files))
    }

    func testASubmissionIDIsOnlyEverTheCanonicalShapeTheServerAccepts() throws {
        XCTAssertEqual(ChatSubmissionID(id.rawValue.uppercased()), id)
        XCTAssertEqual(ChatSubmissionID(id.rawValue.uppercased())?.rawValue, id.rawValue)
        let bad = [
            "", "urn:uuid:" + id.rawValue, id.rawValue + "\n", " " + id.rawValue,
            id.rawValue.replacingOccurrences(of: "-", with: ""),
            String(id.rawValue.dropLast()) + "g",
            "{" + id.rawValue + "}",
            "\u{FF12}" + id.rawValue.dropFirst(),
        ]
        for text in bad { XCTAssertNil(ChatSubmissionID(text), text) }
        XCTAssertNotEqual(ChatSubmissionID.mint(), ChatSubmissionID.mint())
        XCTAssertTrue(id.matches(id.rawValue.uppercased()))
        XCTAssertFalse(id.matches(nil))
        XCTAssertFalse(id.matches("urn:uuid:" + id.rawValue))
        XCTAssertFalse(id.matches(ChatSubmissionID.mint().rawValue))

        let encoded = try JSONEncoder().encode([id])
        XCTAssertEqual(try JSONDecoder().decode([ChatSubmissionID].self, from: encoded), [id])
        XCTAssertThrowsError(try JSONDecoder().decode([ChatSubmissionID].self, from: Data(#"["nope"]"#.utf8)))
    }

    func testTheCoordinatorSettlesAnAnswerAboutAStoredPressInTheForegroundOnly() {
        let receipt = ChatSubmissionReceipt(submissionID: id, kind: .turn, sessionID: "12", messageID: "88", sourceTurnID: "88")
        for (error, action) in [
            (JarvisChatClientError.submissionReceived(receipt), ChatTurnObservationCoordinator.SubmissionFailureAction.submissionReceived(receipt)),
            (.submissionConflict(id), .submissionConflict),
        ] {
            var foreground = ChatTurnObservationCoordinator()
            let token = foreground.beginSubmission(sessionID: "12")
            foreground.markSubmissionDispatched(sessionID: "12", token: token)
            XCTAssertEqual(foreground.recordSubmissionFailure(error: error, taskCancelled: false, token: token), action)
            XCTAssertFalse(foreground.pendingSubmissionRecovery, "A definite answer is not an ambiguous drop")

            var away = ChatTurnObservationCoordinator()
            let awayToken = away.beginSubmission(sessionID: "12")
            away.markSubmissionDispatched(sessionID: "12", token: awayToken)
            _ = away.suspendObservation()
            XCTAssertEqual(
                away.recordSubmissionFailure(error: error, taskCancelled: false, token: awayToken), .failedBeforeAcceptance
            )

            var cancelled = ChatTurnObservationCoordinator()
            let cancelledToken = cancelled.beginSubmission(sessionID: "12")
            cancelled.markSubmissionDispatched(sessionID: "12", token: cancelledToken)
            XCTAssertEqual(
                cancelled.recordSubmissionFailure(error: error, taskCancelled: true, token: cancelledToken),
                .deferRecoveryUntilActive(sessionID: "12")
            )
        }
    }

    // MARK: Exact lookup of one press

    private func lookupResponse(_ status: Int, _ fields: [String: Any]? = nil) -> HTTPResponse {
        let body = fields.flatMap { try? JSONSerialization.data(withJSONObject: $0) } ?? Data()
        return HTTPResponse(statusCode: status, body: body)
    }

    private func voiceLookup(source: String? = nil) throws -> StoredSubmissionExpectation {
        try XCTUnwrap(StoredSubmissionExpectation(
            submissionID: id, channel: .voice, kind: .voice, sessionID: "12", sourceTurnID: source
        ))
    }

    private func voiceBody(_ extra: [String: Any] = [:]) -> [String: Any] {
        var fields: [String: Any] = [
            "submissionId": id.rawValue.uppercased(), "kind": "voice", "channel": "voice", "sessionId": "12",
            "messageId": "88", "sourceTurnId": "88",
        ]
        fields.merge(extra) { $1 }
        return fields
    }

    func testTheLookupAsksReadOnlyForOnePressByItsOwnIDAndConversationAndSendsNoWords() async throws {
        let transport = ScriptedTransport([.success(lookupResponse(200, voiceBody()))])
        let client = try pressChat(transport)
        let answer = try await client.submission(try voiceLookup(source: "88"))
        guard case .stored(let found) = answer else { return XCTFail("\(answer)") }
        XCTAssertEqual([found.sessionID, found.messageID, found.sourceTurnID], ["12", "88", "88"])

        let sent = await transport.requests()
        let request = try XCTUnwrap(sent.first)
        XCTAssertEqual(request.method, .get)
        XCTAssertNil(request.body, "The lookup carries no words")
        XCTAssertEqual(request.headers["Cache-Control"], "no-store")
        let url = try XCTUnwrap(URLComponents(url: request.url, resolvingAgainstBaseURL: false))
        XCTAssertTrue(url.path.hasSuffix("/conversation/submissions/\(id.rawValue)"))
        XCTAssertEqual(
            url.queryItems?.map { "\($0.name)=\($0.value ?? "")" },
            ["sessionId=12", "channel=voice", "kind=voice", "sourceTurnId=88"]
        )
    }

    func testOnlyAValidatedStoredReplyIsEvidenceAndEveryOtherAnswerSaysNothingAboutTheWords() async throws {
        let wrongPress = voiceBody(["submissionId": ChatSubmissionID.mint().rawValue])
        let cases: [(Result<HTTPResponse, any Error>, StoredSubmissionLookup.Reason)] = [
            (.success(lookupResponse(404, ["error": "No receipt."])), .notFound),
            (.success(lookupResponse(409, ["error": "Another press."])), .conflict),
            (.success(lookupResponse(503, ["error": "Unavailable."])), .unavailable),
            (.success(lookupResponse(400, ["error": "Malformed."])), .refused),
            (.success(lookupResponse(500)), .failed),
            (.success(lookupResponse(200, ["messageId": "88"])), .unreadable),
            (.success(lookupResponse(200, wrongPress)), .unreadable),
            (.success(HTTPResponse(statusCode: 200, body: Data("not json".utf8))), .unreadable),
            (.failure(JarvisClientError.networkFailure), .failed),
        ]
        for (result, reason) in cases {
            let transport = ScriptedTransport([result])
            let answer = try await pressChat(transport).submission(try voiceLookup())
            XCTAssertEqual(answer, .unknown(reason), "\(reason)")
            let sent = await transport.requests()
            XCTAssertEqual(sent.count, 1, "A failed lookup is never retried into another request")
        }
    }

    func testAStoredAnswerIsReadThroughTheCursorOneRowAndOnlyAnExactRowIsReturned() async throws {
        func page(_ id: String) -> HTTPResponse { lookupResponse(200, ["messages": [storedRow(id, role: "jarvis")]]) }
        let transport = ScriptedTransport([.success(page("89")), .success(page("90"))])
        let client = try pressChat(transport)
        let exact = try await client.storedMessage(id: "89", sessionId: "12")
        XCTAssertEqual(exact?.id, "89")
        let first = await transport.requests().first
        let url = try XCTUnwrap(URLComponents(url: try XCTUnwrap(first).url, resolvingAgainstBaseURL: false))
        XCTAssertEqual(
            url.queryItems?.map { "\($0.name)=\($0.value ?? "")" }, ["limit=1", "before=90", "sessionId=12"],
            "One row, ending at the answer, in the conversation the press was made in"
        )
        let other = try await client.storedMessage(id: "89", sessionId: "12")
        XCTAssertNil(other, "A different row is not the answer")

        // An id with no cursor in range makes no request at all.
        let none = ScriptedTransport([])
        let unreachable = try await pressChat(none).storedMessage(id: "9223372036854775807", sessionId: "12")
        XCTAssertNil(unreachable)
        let sent = await none.requests()
        XCTAssertTrue(sent.isEmpty)
    }

    func testAHomeFollowUpSendsItsExactReferenceAndEveryRefusalStaysDistinct() async throws {
        let ref = JarvisHomeBriefingRef(id: "brief-1", revision: "r7")
        let refusals: [(Int, String, ChatHomeFollowUpRefusal)] = [
            (409, "stale_briefing", .stale), (503, "briefing_unavailable", .unavailable),
            (400, "invalid_briefing_request", .unsupported),
        ]
        for (status, code, refusal) in refusals {
            let body = Data("{\"error\":\"\(code)\"}".utf8)
            let transport = ScriptedTransport([.success(HTTPResponse(statusCode: status, body: body))])
            do {
                _ = try await pressChat(transport).sendTurn(
                    sessionId: "12", text: "Ready", submissionId: id, homeBriefingRef: ref)
                XCTFail("A refused Home message starts nothing")
            } catch {
                XCTAssertEqual(error as? JarvisChatClientError, .homeFollowUpRefused(refusal))
            }
            let requests = await transport.requests()
            XCTAssertEqual(requests.count, 1, "never sent again without the reference")
            let sent = try sentBody(requests[0])
            XCTAssertEqual(sent["homeBriefingRef"] as? [String: String], ["id": "brief-1", "revision": "r7"])
            XCTAssertNil(sent["windowsOrigin"])
        }

        let plain = ScriptedTransport([.success(HTTPResponse(statusCode: 503))])
        do {
            _ = try await pressChat(plain).sendTurn(sessionId: "12", text: "Ready")
            XCTFail("Unavailable")
        } catch {
            XCTAssertEqual(error as? JarvisClientError, .serviceUnavailable, "an ordinary turn keeps its meaning")
        }
        let requests = await plain.requests()
        XCTAssertNil(try sentBody(requests[0])["homeBriefingRef"])

        let press = ChatHeldPress.begin(homeFollowUp: ChatHomeFollowUp(ref: ref, headline: "Leave at 14:10"))
        let posted = press.posted(.init(kind: .turn, sessionID: "12"))
        XCTAssertEqual(posted.homeFollowUp?.ref, ref, "a retry of a posted press still continues the same message")

        let released = posted.releasingHomeFollowUp()
        XCTAssertNil(released.homeFollowUp, "after Dan removes the message, a retry sends the words without it")
        XCTAssertNotEqual(released.id, press.id, "without the message it is another request")
        XCTAssertTrue(released.attempts.isEmpty)
        let ordinary = ChatHeldPress.begin().posted(.init(kind: .turn, sessionID: "12"))
        XCTAssertEqual(ordinary.releasingHomeFollowUp(), ordinary)
    }

    func testAnArmedHomeSendGoesOnlyWithExactlyTheQuestionItWasPressedFor() {
        var composer = ComposerDraft()
        composer.edit("Why?", revision: composer.revision)
        var followUp = ChatHomeFollowUp(ref: JarvisHomeBriefingRef(id: "brief-1", revision: "r7"), headline: "Leave")
        XCTAssertNil(followUp.armedStep(composer: composer, attachmentIDs: [], sessionID: "12"))
        let file = UUID()
        followUp.armed = ChatHomeFollowUp.Armed(composer: composer, attachmentIDs: [file], sessionID: "12")
        func step(_ draft: ComposerDraft, files: [UUID]? = nil, session: String? = "12") -> ChatHomeFollowUp.ArmedStep? {
            followUp.armedStep(composer: draft, attachmentIDs: files ?? [file], sessionID: session)
        }
        XCTAssertEqual(step(composer), .send)
        XCTAssertEqual(step(composer, session: nil), .wait, "the conversation is not loaded yet")
        XCTAssertEqual(step(composer, session: "13"), .disarm)
        XCTAssertEqual(step(composer, files: []), .disarm, "a lost file never sends a smaller request")

        var retyped = composer
        retyped.edit("", revision: retyped.revision)
        XCTAssertEqual(step(retyped), .disarm)
        retyped.edit("Why?", revision: retyped.revision)
        XCTAssertEqual(step(retyped), .disarm, "clearing and typing the same words again never revives the Send")

        var rebuilt = ComposerDraft()
        XCTAssertEqual(step(rebuilt), .disarm, "only a question left untouched may come back")
        followUp.armed?.leftChat = true
        XCTAssertEqual(step(rebuilt), .wait, "the saved draft is not back yet")
        rebuilt.replace(with: "Why?")
        XCTAssertEqual(step(rebuilt), .send, "the saved draft brought the same question back")
        XCTAssertEqual(step(retyped), .disarm, "the same words typed again stay cancelled")
        rebuilt.replace(with: "Buy milk")
        XCTAssertEqual(step(rebuilt), .disarm)

        followUp.awaitsDraft = true
        XCTAssertEqual(step(composer), .disarm)
        XCTAssertNil(followUp.chosen.armed)
        XCTAssertEqual(JarvisChatClientError.serverEvent(code: "stale_briefing", message: "x").homeFollowUpRefusal, .stale)
        XCTAssertEqual(
            JarvisChatClientError.serverEvent(code: "briefing_unavailable", message: nil).homeFollowUpRefusal, .unavailable)
        XCTAssertNil(JarvisChatClientError.serverEvent(code: "stopped", message: nil).homeFollowUpRefusal)
    }

    /// #2690: the chosen Home message goes with his question through Send, a passing refusal and Retry, leaving Chat,
    /// a changed card, choosing it again and removing it. It is never dropped or swapped silently.
    func testTheChosenHomeMessageStaysWithItsQuestionThroughSendRefusalRetryAndReselection() async throws {
        let card = ChatHomeFollowUp(ref: JarvisHomeBriefingRef(id: "brief-1", revision: "r7"), headline: "Leave at 14:10")
        let newer = ChatHomeFollowUp(ref: JarvisHomeBriefingRef(id: "brief-1", revision: "r8"), headline: "Leave at 14:20")
        let other = ChatHomeFollowUp(ref: JarvisHomeBriefingRef(id: "brief-2", revision: "r1"), headline: "Rain")
        var composer = ComposerDraft()
        composer.edit("What is this?", revision: composer.revision)

        // Home → Chat attaches to the free composer; leaving Chat keeps it in the session.
        let line = ChatHomeFollowUp.selecting(card, over: nil, composerIsFree: true, words: "")
        XCTAssertFalse(line.awaitsDraft)
        var ledger = ChatTurnRecoveryLedger<String>()
        ledger.reset(toEpoch: 1)
        ledger.setHomeFollowUp(line, epoch: 1)
        XCTAssertEqual(ledger.homeFollowUp, line)

        func refused(_ status: Int, _ code: String) -> Result<HTTPResponse, any Error> {
            .success(HTTPResponse(statusCode: status, body: Data("{\"error\":\"\(code)\"}".utf8)))
        }
        let transport = ScriptedTransport([
            refused(503, "briefing_unavailable"), refused(409, "stale_briefing"),
            .success(HTTPResponse(statusCode: 200)), .success(HTTPResponse(statusCode: 200)),
        ])
        let client = try pressChat(transport)
        func send(_ press: ChatHeldPress) async -> ChatHomeFollowUpRefusal? {
            do {
                _ = try await client.sendTurn(
                    sessionId: "12", text: "What is this?", submissionId: press.id,
                    homeBriefingRef: press.homeFollowUp?.ref)
                return nil
            } catch {
                return (error as? JarvisChatClientError)?.homeFollowUpRefusal
            }
        }

        // Send, then Retry after the card could not be read for a moment: the same press with the same card.
        let first = ChatHeldPress.begin().sending(line)
        let unavailable = await send(first)
        XCTAssertEqual(unavailable, .unavailable)
        let retry = first.refused(.unavailable)
        XCTAssertEqual(retry, first)
        let restored = ChatPressClaim(press: retry, composer: composer, attachmentIDs: [])
        XCTAssertTrue(restored.holds(composer: composer, attachmentIDs: []))
        XCTAssertEqual(restored.press.sending(line), first, "an unchanged Send keeps its id, so nothing is stored twice")

        // The card changed: the question keeps it, marked, and Retry has nothing it may send.
        let stale = await send(retry)
        XCTAssertEqual(stale, .stale)
        let kept = retry.refused(.stale)
        XCTAssertEqual(kept.homeFollowUp?.ref, card.ref)
        XCTAssertEqual(kept.homeFollowUp?.refusal, .stale)
        XCTAssertNil(kept.choosingAgain(other), "another card never takes its place")

        // Choosing it again on Home takes the card as it is now, as a new press, both in Retry and in the composer.
        let again = try XCTUnwrap(kept.choosingAgain(newer))
        XCTAssertNotEqual(again.id, first.id)
        let sent = await send(again)
        XCTAssertNil(sent)
        var refusedLine = kept.homeFollowUp
        refusedLine?.words = "What is this?"
        let reselected = ChatHomeFollowUp.selecting(newer, over: refusedLine, composerIsFree: false, words: "What is this?")
        XCTAssertFalse(reselected.awaitsDraft)
        XCTAssertNil(reselected.refusal)
        XCTAssertEqual(kept.sending(reselected).homeFollowUp?.ref, newer.ref)
        XCTAssertNotEqual(kept.sending(card).id, kept.id, "the same card chosen again never resends the refused press")
        XCTAssertTrue(
            ChatHomeFollowUp.selecting(other, over: refusedLine, composerIsFree: false, words: "What is this?").awaitsDraft,
            "a different card waits for Add to message")

        // Only Dan's removal sends the words without it, as a new request.
        let bare = kept.releasingHomeFollowUp()
        XCTAssertNil(bare.homeFollowUp)
        XCTAssertNotEqual(bare.id, kept.id)
        let removed = await send(bare)
        XCTAssertNil(removed)

        let bodies = try await transport.requests().map { try sentBody($0) }
        XCTAssertEqual(
            bodies.map { ($0["homeBriefingRef"] as? [String: String])?["revision"] }, ["r7", "r7", "r8", nil])
        XCTAssertEqual(bodies.map { $0["submissionId"] as? String }, [first.id, first.id, again.id, bare.id].map(\.rawValue))
    }
}

private func pressChat(_ transport: ScriptedTransport) throws -> JarvisChatClient {
    JarvisChatClient(client: try JarvisClient(
        configuration: JarvisClientConfiguration(baseURL: URL(string: "https://api.example.invalid/api")!),
        transport: transport,
        tokenStore: FixtureTokenStore(),
        accessTokenProvider: FixtureTokenProvider()
    ))
}

/// Answers in order, and can lose an answer the way a dropped connection does.
private actor ScriptedTransport: HTTPTransport {
    private var script: [Result<HTTPResponse, any Error>]
    private var recorded: [HTTPRequest] = []

    init(_ script: [Result<HTTPResponse, any Error>]) { self.script = script }

    func send(_ request: HTTPRequest) async throws -> HTTPResponse {
        recorded.append(request)
        guard !script.isEmpty else { return HTTPResponse(statusCode: 500) }
        return try script.removeFirst().get()
    }

    func requests() -> [HTTPRequest] { recorded }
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

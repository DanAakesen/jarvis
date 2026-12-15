import Foundation
import XCTest
@testable import JarvisCore

final class ChatTurnEndingTests: XCTestCase {
    func testOnlyTheServerCanConfirmAStop() {
        let stopped = JarvisChatClientError.serverEvent(code: "stopped", message: "Reply stopped.")
        XCTAssertEqual(ChatTurnEnding.after(error: stopped, taskCancelled: false, accepted: true), .stopped)
        XCTAssertEqual(
            ChatTurnEnding.after(error: JarvisClientError.networkFailure, taskCancelled: false, accepted: true),
            .unconfirmed
        )
    }

    func testATurnCancelledOnThisDeviceIsNotAFailure() {
        XCTAssertEqual(
            ChatTurnEnding.after(error: JarvisClientError.networkFailure, taskCancelled: true, accepted: true),
            .detached
        )
        XCTAssertEqual(
            ChatTurnEnding.after(error: CancellationError(), taskCancelled: false, accepted: true),
            .detached
        )
    }

    func testARealFailureStaysAFailure() {
        let failed = JarvisChatClientError.serverEvent(code: nil, message: "I couldn't finish that reply.")
        XCTAssertEqual(ChatTurnEnding.after(error: failed, taskCancelled: false, accepted: true), .failed)
        XCTAssertEqual(failed.serverFailure?.message, "I couldn't finish that reply.")
        XCTAssertEqual(
            ChatTurnEnding.after(error: JarvisClientError.serviceUnavailable, taskCancelled: false, accepted: false),
            .failed
        )
    }

    func testLosingTheReplyIsUnconfirmedOnlyAfterTheRequestWasAcknowledged() {
        XCTAssertEqual(
            ChatTurnEnding.after(error: JarvisChatClientError.turnNotFound, taskCancelled: false, accepted: true),
            .unconfirmed
        )
        let lostConnection: [any Error] = [
            JarvisClientError.networkFailure, JarvisClientError.timedOut, JarvisChatClientError.streamEnded,
        ]
        for error in lostConnection {
            XCTAssertEqual(ChatTurnEnding.after(error: error, taskCancelled: false, accepted: true), .unconfirmed)
            XCTAssertEqual(ChatTurnEnding.after(error: error, taskCancelled: false, accepted: false), .failed)
        }
    }

    func testOnlyALinkedCompleteReplyClearsAnUnconfirmedTurnInNormalHistory() throws {
        let request = row("10", role: "dan")
        let proactive = row("11", role: "jarvis")
        let fragment = row("12", role: "jarvis", interrupted: true, replyToTurnID: "10")
        let otherReply = row("13", role: "jarvis", replyToTurnID: "9")
        let reply = row("14", role: "jarvis", replyToTurnID: "10")
        XCTAssertFalse(try history([request, proactive, fragment, otherReply]).confirmsReply(toTurn: "10"))
        // The originating request may no longer be in the latest page.
        XCTAssertTrue(try history([reply]).confirmsReply(toTurn: "10"))
    }

    func testTestHistoryOnlyConfirmsTheMatchingFinishedReply() throws {
        let request = row("10", role: "dan")
        let fragment = row("11", role: "jarvis", interrupted: true)
        let answer = row("12", role: "jarvis")
        let otherSession = row("13", role: "jarvis", sessionID: "8")
        let nextRequest = row("14", role: "dan")
        let nextAnswer = row("15", role: "jarvis")
        func confirms(_ rows: [[String: Any]]) throws -> Bool {
            try history(rows).confirmsTestReply(to: "10", sessionID: "7")
        }
        XCTAssertTrue(try confirms([answer, request, fragment, nextRequest, nextAnswer]))
        XCTAssertFalse(try confirms([request, fragment, otherSession, nextRequest, nextAnswer]))
        XCTAssertFalse(try confirms([answer]))
    }

    private func history(_ rows: [[String: Any]]) throws -> ChatHistoryPage {
        let data = try JSONSerialization.data(withJSONObject: ["messages": rows])
        return try JSONDecoder().decode(ChatHistoryPage.self, from: data)
    }

    private func row(_ id: String, role: String, sessionID: String = "7", interrupted: Bool = false, replyToTurnID: String? = nil) -> [String: Any] {
        var row: [String: Any] = [
            "id": id, "sessionId": sessionID, "channel": "chat", "language": "en", "role": role, "text": "Fixture",
            "at": "2026-11-22T12:00:00Z", "interrupted": interrupted, "toolCalls": [], "attachments": [],
        ]
        row["replyToTurnId"] = replyToTurnID
        return row
    }
}

final class ChatFailureWordsTests: XCTestCase {
    func testFailureWordsArePlainAndNameNothingInternal() {
        let keys: [JarvisChatLocalizationKey] = [
            .errTurn, .errTurnNotFound, .errReattach, .errGeneric, .errOffline, .errTimedOut,
            .errUnavailable, .errRateLimited, .toolError, .toolRefused,
        ]
        for key in keys {
            let text = JarvisChatLocalization.string(key, language: .en)
            XCTAssertNotEqual(text, key.rawValue, "\(key) has no text")
            XCTAssertNil(
                text.range(of: #"\b(PI|Foundry|gateway|harness|MCP|HTTP)\b|\bturn\b"#, options: [.regularExpression, .caseInsensitive]),
                text
            )
        }
    }

    func testOnlyAFailedTurnSaysFailed() {
        // A tool that did not work is not a failed turn: the reply can still be fine, so the row describes the call.
        XCTAssertEqual(JarvisChatLocalization.string(.toolError, language: .en), "Didn't work")
        XCTAssertEqual(JarvisChatLocalization.string(.toolRefused, language: .en), "Not done")
    }
}

final class ChatTurnObservationCoordinatorTests: XCTestCase {
    func testSuspendingBeforeAcknowledgementWaitsForUserEventThenDetachesImmediately() {
        var coordinator = ChatTurnObservationCoordinator()
        let token = coordinator.beginSubmission(sessionID: "12")
        coordinator.markSubmissionDispatched(sessionID: "12", token: token)

        XCTAssertEqual(coordinator.suspendObservation(), .waitForServerAcknowledgement)
        XCTAssertTrue(coordinator.isObservationSuspended)

        let turn = ActiveChatTurn(sessionId: "12", messageId: "42")
        XCTAssertEqual(
            coordinator.recordUserAcknowledgement(turn: turn, token: token),
            .detachImmediately(turn)
        )
        XCTAssertEqual(coordinator.rememberedTurn, turn)
        XCTAssertEqual(
            coordinator.recordSubmissionFailure(error: CancellationError(), taskCancelled: false, token: token),
            .detached
        )
        XCTAssertTrue(coordinator.finishObservation(token: token))
        XCTAssertEqual(coordinator.rememberedTurn, turn)
        XCTAssertFalse(coordinator.isSending)

        coordinator.resumeObservation()
        XCTAssertFalse(coordinator.isObservationSuspended)
        XCTAssertEqual(coordinator.beginActiveTurnLookup(), .remembered(turn))
        coordinator.endActiveTurnLookup()
    }

    func testAmbiguousTransportDropAfterDispatchWhileSuspendedDefersRecoveryWithoutResend() {
        var coordinator = ChatTurnObservationCoordinator()
        let token = coordinator.beginSubmission(sessionID: "12")
        coordinator.markSubmissionDispatched(sessionID: "12", token: token)
        XCTAssertEqual(coordinator.suspendObservation(), .waitForServerAcknowledgement)

        let action = coordinator.recordSubmissionFailure(
            error: JarvisClientError.networkFailure,
            taskCancelled: false,
            token: token
        )
        XCTAssertEqual(action, .deferRecoveryUntilActive(sessionID: "12"))
        XCTAssertTrue(coordinator.finishObservation(token: token))
        XCTAssertTrue(coordinator.pendingSubmissionRecovery)
        XCTAssertTrue(coordinator.needsRecoveryOnResume)

        coordinator.resumeObservation()
        XCTAssertEqual(coordinator.beginActiveTurnLookup(), .discoverActive(excluding: []))
        coordinator.endActiveTurnLookup()

        // Contrast: a failure before POST /turns is dispatched is safe to restore and retry.
        var preDispatch = ChatTurnObservationCoordinator()
        let preToken = preDispatch.beginSubmission(sessionID: "12")
        XCTAssertEqual(
            preDispatch.recordSubmissionFailure(
                error: JarvisClientError.networkFailure,
                taskCancelled: false,
                token: preToken
            ),
            .failedBeforeAcceptance
        )
    }

    func testSuspendingDuringAcceptedTurnAndRepeatedReattachesPreservesRememberedTurnAndExplicitStop() {
        var coordinator = ChatTurnObservationCoordinator()
        let sendToken = coordinator.beginSubmission(sessionID: "12")
        coordinator.markSubmissionDispatched(sessionID: "12", token: sendToken)
        let turn = ActiveChatTurn(sessionId: "12", messageId: "42")
        XCTAssertEqual(
            coordinator.recordUserAcknowledgement(turn: turn, token: sendToken),
            .continueObserving(turn)
        )

        // First background switch during running tool call.
        XCTAssertEqual(coordinator.suspendObservation(), .cancelLocalObservation(turn))
        XCTAssertEqual(
            coordinator.recordSubmissionFailure(
                error: JarvisClientError.networkFailure,
                taskCancelled: true,
                token: sendToken
            ),
            .detached
        )
        XCTAssertTrue(coordinator.finishObservation(token: sendToken))
        XCTAssertEqual(coordinator.rememberedTurn, turn)

        // Resume and reattach mid-tool.
        coordinator.resumeObservation()
        XCTAssertEqual(coordinator.beginActiveTurnLookup(), .remembered(turn))
        let reattachToken1 = coordinator.beginReattach(turn: turn)
        XCTAssertNotNil(reattachToken1)
        coordinator.endActiveTurnLookup()
        XCTAssertEqual(coordinator.rememberedTurn, turn)

        // Second background switch while reattached mid-tool.
        XCTAssertEqual(coordinator.suspendObservation(), .cancelLocalObservation(turn))
        XCTAssertEqual(
            coordinator.recordReattachFailure(
                error: CancellationError(),
                taskCancelled: true,
                token: reattachToken1!
            ),
            .detached
        )
        XCTAssertTrue(coordinator.finishObservation(token: reattachToken1!))
        XCTAssertEqual(coordinator.rememberedTurn, turn)

        // Second resume + explicit owner Stop confirmed by server clears rememberedTurn.
        coordinator.resumeObservation()
        XCTAssertEqual(coordinator.beginActiveTurnLookup(), .remembered(turn))
        let reattachToken2 = coordinator.beginReattach(turn: turn)!
        coordinator.endActiveTurnLookup()
        let stopped = JarvisChatClientError.serverEvent(code: "stopped", message: "Reply stopped.")
        XCTAssertEqual(
            coordinator.recordReattachFailure(error: stopped, taskCancelled: false, token: reattachToken2),
            .stopped
        )
        XCTAssertTrue(coordinator.finishObservation(token: reattachToken2))
        XCTAssertNil(coordinator.rememberedTurn)

        // Any other server error code (including a non-"stopped" string like "cancelled") stays .failed, not .stopped.
        let nonStopToken = coordinator.beginReattach(turn: turn)!
        let otherServerError = JarvisChatClientError.serverEvent(code: "cancelled", message: "Interrupted.")
        XCTAssertEqual(
            coordinator.recordReattachFailure(error: otherServerError, taskCancelled: false, token: nonStopToken),
            .failed
        )
        XCTAssertTrue(coordinator.finishObservation(token: nonStopToken))
        XCTAssertNil(coordinator.rememberedTurn)
    }

    func testStaleTurn404MarksTurnStaleAndExcludesItFromDiscoveryWhilePreservingSessionIsolation() {
        var coordinator = ChatTurnObservationCoordinator()
        let stale = ActiveChatTurn(sessionId: "12", messageId: "42")
        let newer = ActiveChatTurn(sessionId: "12", messageId: "46")
        let otherSession = ActiveChatTurn(sessionId: "99", messageId: "90")
        coordinator.adoptSharedRecovery(
            rememberedTurn: stale,
            pendingSubmissionRecovery: false,
            pendingSubmissionSessionID: nil
        )

        let token = coordinator.beginReattach(turn: stale)!
        XCTAssertEqual(
            coordinator.recordReattachFailure(
                error: JarvisChatClientError.turnNotFound,
                taskCancelled: false,
                token: token
            ),
            .verifyHistory(turn: stale, shouldDiscoverActive: true)
        )
        XCTAssertTrue(coordinator.finishObservation(token: token))
        XCTAssertNil(coordinator.rememberedTurn)
        XCTAssertTrue(coordinator.staleTurns.contains(stale))

        XCTAssertEqual(
            coordinator.beginActiveTurnLookup(),
            .discoverActive(excluding: [stale])
        )
        coordinator.endActiveTurnLookup()

        // Selecting active turns skips stale 404 turn and prefers current session.
        XCTAssertEqual(
            ActiveChatTurnSelection.select(
                turns: [stale, otherSession, newer],
                forSessionID: "12",
                excluding: coordinator.staleTurns
            ),
            newer
        )
        XCTAssertNil(
            ActiveChatTurnSelection.select(
                turns: [stale],
                forSessionID: "12",
                excluding: coordinator.staleTurns
            )
        )
    }

    func testStaleGenerationTokenCannotClobberFreshReattach() {
        var coordinator = ChatTurnObservationCoordinator()
        let oldToken = coordinator.beginSubmission(sessionID: "12")
        let turn = ActiveChatTurn(sessionId: "12", messageId: "42")
        _ = coordinator.recordUserAcknowledgement(turn: turn, token: oldToken)
        _ = coordinator.suspendObservation()
        XCTAssertTrue(coordinator.finishObservation(token: oldToken))
        coordinator.resumeObservation()
        let newToken = coordinator.beginReattach(turn: turn)!

        XCTAssertEqual(
            coordinator.recordSubmissionFailure(
                error: JarvisClientError.networkFailure,
                taskCancelled: false,
                token: oldToken
            ),
            .ignore
        )
        XCTAssertFalse(coordinator.finishObservation(token: oldToken))
        XCTAssertEqual(coordinator.activeToken, newToken)
        XCTAssertEqual(coordinator.activeTurn, turn)
        XCTAssertTrue(coordinator.isSending)
    }

    func testHistoryConfirmationClearsAdoptedSharedRecovery() throws {
        var coordinator = ChatTurnObservationCoordinator()
        let turn = ActiveChatTurn(sessionId: "12", messageId: "42")
        coordinator.adoptSharedRecovery(
            rememberedTurn: turn,
            pendingSubmissionRecovery: false,
            pendingSubmissionSessionID: nil
        )

        let data = try JSONSerialization.data(withJSONObject: [
            "messages": [[
                "id": "45",
                "sessionId": "12",
                "channel": "chat",
                "language": "en",
                "role": "jarvis",
                "text": "Done",
                "at": "2026-11-22T12:00:05Z",
                "interrupted": false,
                "replyToTurnId": "42",
                "toolCalls": [],
                "attachments": [],
            ]],
        ])
        let page = try JSONDecoder().decode(ChatHistoryPage.self, from: data)
        XCTAssertEqual(coordinator.reconcileHistoryConfirmation(page: page), turn)
        XCTAssertNil(coordinator.rememberedTurn)
    }

    func testAmbiguousTransportDropAfterDispatchBeforeSuspensionVerifiesWithoutPostReplay() {
        let ambiguousErrors: [any Error] = [
            JarvisClientError.networkFailure,
            JarvisClientError.timedOut,
            JarvisChatClientError.streamEnded,
        ]
        for error in ambiguousErrors {
            var coordinator = ChatTurnObservationCoordinator()
            let token = coordinator.beginSubmission(sessionID: "12")
            coordinator.markSubmissionDispatched(sessionID: "12", token: token)
            XCTAssertEqual(
                coordinator.recordSubmissionFailure(error: error, taskCancelled: false, token: token),
                .verifyDispatchedSubmission(sessionID: "12")
            )
            XCTAssertTrue(coordinator.finishObservation(token: token))
            XCTAssertTrue(coordinator.pendingSubmissionRecovery)
            XCTAssertTrue(coordinator.needsRecoveryOnResume)
        }

        // Definite server rejection after dispatch never ran the turn, so restoring the draft stays safe.
        var rejected = ChatTurnObservationCoordinator()
        let rejectedToken = rejected.beginSubmission(sessionID: "12")
        rejected.markSubmissionDispatched(sessionID: "12", token: rejectedToken)
        XCTAssertEqual(
            rejected.recordSubmissionFailure(
                error: JarvisClientError.httpStatus(400),
                taskCancelled: false,
                token: rejectedToken
            ),
            .failedBeforeAcceptance
        )
        XCTAssertFalse(rejected.pendingSubmissionRecovery)
    }

    func testRecoveryLedgerIsolatesSessionEpochsAndRejectsStaleCallbacks() {
        var ledger = ChatTurnRecoveryLedger<String>(initialEpoch: 1)
        let epoch1Turn = ActiveChatTurn(sessionId: "12", messageId: "42")
        let epoch1Submission = UUID()

        XCTAssertTrue(ledger.beginPreAckSubmission(id: epoch1Submission, epoch: 1))
        XCTAssertTrue(ledger.remember(epoch1Turn, epoch: 1))
        XCTAssertTrue(ledger.markPendingSubmission(sessionID: "12", payload: "old draft", epoch: 1))
        XCTAssertTrue(ledger.hasPreAckSubmission)
        XCTAssertTrue(ledger.hasPendingSubmissionRecovery)

        // Synchronous activation on epoch 2 clears all epoch 1 state immediately before any async reset runs.
        XCTAssertTrue(ledger.activate(epoch: 2))
        XCTAssertEqual(ledger.activeEpoch, 2)
        XCTAssertFalse(ledger.isCurrent(epoch: 1))
        XCTAssertTrue(ledger.isCurrent(epoch: 2))
        XCTAssertNil(ledger.rememberedTurn)
        XCTAssertNil(ledger.pendingSubmission)
        XCTAssertNil(ledger.pendingSubmissionSessionID)
        XCTAssertFalse(ledger.hasPreAckSubmission)

        // Epoch 2 records its own live state.
        let epoch2Turn = ActiveChatTurn(sessionId: "24", messageId: "84")
        let epoch2Submission = UUID()
        XCTAssertTrue(ledger.beginPreAckSubmission(id: epoch2Submission, epoch: 2))
        XCTAssertTrue(ledger.remember(epoch2Turn, epoch: 2))

        // Late callbacks from epoch 1 cannot overwrite or clear epoch 2.
        XCTAssertFalse(ledger.remember(epoch1Turn, epoch: 1))
        XCTAssertFalse(ledger.clearRememberedTurn(epoch: 1))
        XCTAssertFalse(ledger.markPendingSubmission(sessionID: "12", payload: "stale", epoch: 1))
        XCTAssertFalse(ledger.clearPendingSubmission(epoch: 1))
        XCTAssertFalse(ledger.beginPreAckSubmission(id: UUID(), epoch: 1))
        XCTAssertFalse(ledger.finishPreAckSubmission(id: epoch1Submission, epoch: 1))
        XCTAssertFalse(ledger.finishPreAckSubmission(id: epoch2Submission, epoch: 1))
        XCTAssertEqual(ledger.rememberedTurn, epoch2Turn)
        XCTAssertTrue(ledger.hasPreAckSubmission)

        // Releasing pre-ack on epoch 2 ends only the matching submission ID.
        XCTAssertFalse(ledger.finishPreAckSubmission(id: UUID(), epoch: 2))
        XCTAssertTrue(ledger.hasPreAckSubmission)
        XCTAssertTrue(ledger.finishPreAckSubmission(id: epoch2Submission, epoch: 2))
        XCTAssertFalse(ledger.hasPreAckSubmission)
        XCTAssertEqual(ledger.rememberedTurn, epoch2Turn)

        // Explicit reset clears epoch 2 without downgrading the active epoch.
        ledger.reset(toEpoch: 1)
        XCTAssertEqual(ledger.activeEpoch, 2)
        XCTAssertNil(ledger.rememberedTurn)
    }

    func testDispatchedSubmissionHistoryReconciliationAndStrictSessionIsolation() throws {
        func makePage(_ rows: [[String: Any]]) throws -> ChatHistoryPage {
            let data = try JSONSerialization.data(withJSONObject: ["messages": rows])
            return try JSONDecoder().decode(ChatHistoryPage.self, from: data)
        }
        func makeRow(
            _ id: String,
            sessionID: String,
            role: String,
            text: String,
            interrupted: Bool = false,
            replyToTurnID: String? = nil
        ) -> [String: Any] {
            var item: [String: Any] = [
                "id": id,
                "sessionId": sessionID,
                "channel": "chat",
                "language": "en",
                "role": role,
                "text": text,
                "at": "2026-11-22T12:00:00Z",
                "interrupted": interrupted,
                "toolCalls": [],
                "attachments": [],
            ]
            item["replyToTurnId"] = replyToTurnID
            return item
        }

        let priorIDs: Set<String> = ["10", "11"]
        let submitted = "Check my calendar tomorrow"

        // 1. Confirmed complete in target session.
        let completePage = try makePage([
            makeRow("10", sessionID: "12", role: "dan", text: submitted),
            makeRow("11", sessionID: "12", role: "jarvis", text: "Earlier reply", replyToTurnID: "10"),
            makeRow("42", sessionID: "12", role: "dan", text: submitted),
            makeRow("45", sessionID: "12", role: "jarvis", text: "You have two meetings.", replyToTurnID: "42"),
        ])
        XCTAssertEqual(
            completePage.dispatchedSubmissionStatus(
                sessionID: "12",
                submittedText: submitted,
                priorMessageIDs: priorIDs
            ),
            .confirmedComplete(userMessageID: "42")
        )

        // 2. Accepted user message without a finished reply (interrupted fragment does not confirm completion).
        let acceptedOnlyPage = try makePage([
            makeRow("42", sessionID: "12", role: "dan", text: submitted),
            makeRow("43", sessionID: "12", role: "jarvis", text: "Partial...", interrupted: true, replyToTurnID: "42"),
        ])
        XCTAssertEqual(
            acceptedOnlyPage.dispatchedSubmissionStatus(
                sessionID: "12",
                submittedText: submitted,
                priorMessageIDs: priorIDs
            ),
            .acceptedWithoutReply(userMessageID: "42")
        )

        // 3. Matching text in an unrelated session or only pre-existing prior IDs stays .absent for session "12".
        let unrelatedSessionPage = try makePage([
            makeRow("10", sessionID: "12", role: "dan", text: submitted),
            makeRow("90", sessionID: "99", role: "dan", text: submitted),
            makeRow("91", sessionID: "99", role: "jarvis", text: "Other session reply", replyToTurnID: "90"),
        ])
        XCTAssertEqual(
            unrelatedSessionPage.dispatchedSubmissionStatus(
                sessionID: "12",
                submittedText: submitted,
                priorMessageIDs: priorIDs
            ),
            .absent
        )

        // 4. Active-turn selection strictly isolates sessionID by default and never attaches an unrelated first session.
        let otherTurn = ActiveChatTurn(sessionId: "99", messageId: "90")
        XCTAssertNil(ActiveChatTurnSelection.select(turns: [otherTurn], forSessionID: "12"))
        XCTAssertEqual(ActiveChatTurnSelection.select(turns: [otherTurn], forSessionID: nil), otherTurn)

        // 5. Draft restoration after .absent never clobbers later user edits.
        var untouchedDraft = ComposerDraft()
        untouchedDraft.replace(with: submitted)
        _ = untouchedDraft.consume()
        let consumedRevision = untouchedDraft.revision
        XCTAssertTrue(untouchedDraft.restore(submitted, revision: consumedRevision))
        XCTAssertEqual(untouchedDraft.text, submitted)

        var editedDraft = ComposerDraft()
        editedDraft.replace(with: submitted)
        _ = editedDraft.consume()
        let editedConsumedRevision = editedDraft.revision
        editedDraft.replace(with: "Newer message typed while away")
        XCTAssertFalse(editedDraft.restore(submitted, revision: editedConsumedRevision))
        XCTAssertEqual(editedDraft.text, "Newer message typed while away")

        // 6. Missing session, empty payload without attachments, or truncated page not reaching prior watermark -> .unknown.
        XCTAssertEqual(
            unrelatedSessionPage.dispatchedSubmissionStatus(
                sessionID: nil,
                submittedText: submitted,
                priorMessageIDs: priorIDs
            ),
            .unknown
        )
        XCTAssertEqual(
            completePage.dispatchedSubmissionStatus(
                sessionID: "12",
                submittedText: "   ",
                submittedAttachmentIDs: [],
                priorMessageIDs: priorIDs
            ),
            .unknown
        )
        let truncatedPayload = try JSONSerialization.data(withJSONObject: [
            "messages": [
                makeRow("90", sessionID: "99", role: "dan", text: "Other session burst"),
                makeRow("91", sessionID: "99", role: "jarvis", text: "Other reply", replyToTurnID: "90"),
            ],
            "nextCursor": "cursor-older",
        ])
        let truncatedPage = try JSONDecoder().decode(ChatHistoryPage.self, from: truncatedPayload)
        XCTAssertEqual(
            truncatedPage.dispatchedSubmissionStatus(
                sessionID: "12",
                submittedText: submitted,
                priorMessageIDs: priorIDs
            ),
            .unknown,
            "A truncated page that did not reach priorMessageIDs cannot prove the turn is absent"
        )
    }

    @MainActor
    func testDispatchedSubmissionReconcilerOfflineToResumeUnrelatedRowsAndPendingOwnerRow() async throws {
        func makePage(_ rows: [[String: Any]], nextCursor: String? = nil) throws -> ChatHistoryPage {
            var payload: [String: Any] = ["messages": rows]
            if let nextCursor { payload["nextCursor"] = nextCursor }
            let data = try JSONSerialization.data(withJSONObject: payload)
            return try JSONDecoder().decode(ChatHistoryPage.self, from: data)
        }
        func makeRow(
            _ id: String,
            sessionID: String,
            channel: String = "chat",
            role: String,
            text: String,
            interrupted: Bool = false,
            replyToTurnID: String? = nil,
            attachments: [[String: Any]] = []
        ) -> [String: Any] {
            var item: [String: Any] = [
                "id": id,
                "sessionId": sessionID,
                "channel": channel,
                "language": "en",
                "role": role,
                "text": text,
                "at": "2026-11-22T12:00:00Z",
                "interrupted": interrupted,
                "toolCalls": [],
                "attachments": attachments,
            ]
            item["replyToTurnId"] = replyToTurnID
            return item
        }

        let submitted = "Check my flight status"
        let pending = PendingDispatchedSubmissionDescriptor(
            sessionID: "12",
            text: submitted,
            submittedAttachmentIDs: [],
            priorMessageIDs: ["10", "11"]
        )
        var ledger = ChatTurnRecoveryLedger<PendingDispatchedSubmissionDescriptor>(initialEpoch: 1)
        XCTAssertTrue(ledger.markPendingSubmission(sessionID: "12", payload: pending, epoch: 1))

        // Step 1: Offline active-turn lookup fails -> .unknown, history is NOT fetched, recovery stays preserved.
        var historyReads = 0
        var recordedSessionLookups: [String?] = []
        let offlineActiveResult = await ChatDispatchedSubmissionReconciler.reconcile(
            pending: ledger.pendingSubmission,
            fallbackSessionID: ledger.pendingSubmissionSessionID,
            isSending: { false },
            isSuspended: { false },
            reattachActiveTurn: { session in
                recordedSessionLookups.append(session)
                return .lookupFailed
            },
            fetchSessionHistoryPage: { _, _ in
                historyReads += 1
                return nil
            }
        )
        XCTAssertEqual(offlineActiveResult, .unknown)
        XCTAssertEqual(recordedSessionLookups, ["12"])
        XCTAssertEqual(historyReads, 0)
        XCTAssertTrue(ledger.hasPendingSubmissionRecovery)

        // Step 2: Active-turn lookup succeeds (.noActiveTurn), but history fetch fails -> .unknown, recovery preserved.
        let offlineHistoryResult = await ChatDispatchedSubmissionReconciler.reconcile(
            pending: ledger.pendingSubmission,
            fallbackSessionID: ledger.pendingSubmissionSessionID,
            isSending: { false },
            isSuspended: { false },
            reattachActiveTurn: { _ in .noActiveTurn },
            fetchSessionHistoryPage: { _, _ in
                historyReads += 1
                return nil
            }
        )
        XCTAssertEqual(offlineHistoryResult, .unknown)
        XCTAssertEqual(historyReads, 1)
        XCTAssertTrue(ledger.hasPendingSubmissionRecovery)

        // Step 3: Resume sees Voice row, other-session row with identical text, an unrelated same-session Jarvis reply
        // (replyToTurnId "10" and nil), AND our owner-only submitted row "42" without its linked reply -> .pendingReply("42").
        let ownerOnlyWithNoisePage = try makePage([
            makeRow("10", sessionID: "12", role: "dan", text: "Earlier prompt"),
            makeRow("11", sessionID: "12", role: "jarvis", text: "Earlier answer", replyToTurnID: "10"),
            makeRow("30", sessionID: "voice-1", channel: "voice", role: "dan", text: submitted),
            makeRow("31", sessionID: "voice-1", channel: "voice", role: "jarvis", text: "Voice answer", replyToTurnID: "30"),
            makeRow("35", sessionID: "99", role: "dan", text: submitted),
            makeRow("36", sessionID: "99", role: "jarvis", text: "Different session answer", replyToTurnID: "35"),
            makeRow("40", sessionID: "12", role: "jarvis", text: "Proactive or unrelated notice", replyToTurnID: nil),
            makeRow("41", sessionID: "12", role: "jarvis", text: "Follow-up to prior turn", replyToTurnID: "10"),
            makeRow("42", sessionID: "12", role: "dan", text: submitted),
        ])
        let pendingOwnerResult = await ChatDispatchedSubmissionReconciler.reconcile(
            pending: ledger.pendingSubmission,
            fallbackSessionID: ledger.pendingSubmissionSessionID,
            isSending: { false },
            isSuspended: { false },
            reattachActiveTurn: { _ in .noActiveTurn },
            fetchSessionHistoryPage: { _, _ in ownerOnlyWithNoisePage }
        )
        XCTAssertEqual(pendingOwnerResult, .pendingReply(userMessageID: "42"))
        XCTAssertFalse(
            ownerOnlyWithNoisePage.confirmsReply(toTurn: "42", inSession: "12"),
            "Unrelated same-session Jarvis rows must not dismiss an unanswered owner turn"
        )
        // Recovery remains preserved while owner row awaits its linked reply.
        XCTAssertTrue(ledger.hasPendingSubmissionRecovery)

        // Step 4: Subsequent history refresh delivers the linked Jarvis reply for turn "42" in session "12" -> confirmedComplete.
        let confirmedPage = try makePage([
            makeRow("10", sessionID: "12", role: "dan", text: "Earlier prompt"),
            makeRow("42", sessionID: "12", role: "dan", text: submitted),
            makeRow("45", sessionID: "12", role: "jarvis", text: "Flight SK1415 is on time.", replyToTurnID: "42"),
        ])
        let confirmedResult = await ChatDispatchedSubmissionReconciler.reconcile(
            pending: ledger.pendingSubmission,
            fallbackSessionID: ledger.pendingSubmissionSessionID,
            isSending: { false },
            isSuspended: { false },
            reattachActiveTurn: { _ in .noActiveTurn },
            fetchSessionHistoryPage: { _, _ in confirmedPage }
        )
        XCTAssertEqual(confirmedResult, .confirmedComplete(userMessageID: "42"))
        XCTAssertTrue(ledger.clearPendingSubmission(epoch: 1))
        XCTAssertFalse(ledger.hasPendingSubmissionRecovery)
    }

    @MainActor
    func testDispatchedSubmissionReconcilerAbsentWithUnrelatedRowsRetainsUnsentText() async throws {
        func makePage(_ rows: [[String: Any]]) throws -> ChatHistoryPage {
            let data = try JSONSerialization.data(withJSONObject: ["messages": rows])
            return try JSONDecoder().decode(ChatHistoryPage.self, from: data)
        }
        func makeRow(
            _ id: String,
            sessionID: String,
            channel: String = "chat",
            role: String,
            text: String,
            replyToTurnID: String? = nil
        ) -> [String: Any] {
            var item: [String: Any] = [
                "id": id,
                "sessionId": sessionID,
                "channel": channel,
                "language": "en",
                "role": role,
                "text": text,
                "at": "2026-11-22T12:00:00Z",
                "interrupted": false,
                "toolCalls": [],
                "attachments": [],
            ]
            item["replyToTurnId"] = replyToTurnID
            return item
        }

        let submitted = "Draft my note"
        let pending = PendingDispatchedSubmissionDescriptor(
            sessionID: "12",
            text: submitted,
            submittedAttachmentIDs: [],
            priorMessageIDs: ["10"]
        )
        // Only Voice, different-session, and unrelated same-session rows exist after prior watermark "10".
        let absentPage = try makePage([
            makeRow("10", sessionID: "12", role: "dan", text: "Earlier"),
            makeRow("20", sessionID: "voice-9", channel: "voice", role: "dan", text: submitted),
            makeRow("21", sessionID: "99", role: "dan", text: submitted),
            makeRow("22", sessionID: "12", role: "jarvis", text: "Proactive alert", replyToTurnID: nil),
        ])

        var draft = ComposerDraft()
        draft.replace(with: submitted)
        _ = draft.consume()
        let consumedRevision = draft.revision

        let result = await ChatDispatchedSubmissionReconciler.reconcile(
            pending: pending,
            fallbackSessionID: "12",
            isSending: { false },
            isSuspended: { false },
            reattachActiveTurn: { target in
                // Another session has an active turn, but strict session isolation returns .noActiveTurn.
                let selected = ActiveChatTurnSelection.select(
                    turns: [ActiveChatTurn(sessionId: "99", messageId: "21")],
                    forSessionID: target
                )
                return selected == nil ? .noActiveTurn : .attached
            },
            fetchSessionHistoryPage: { _, _ in absentPage }
        )

        XCTAssertEqual(result, .absent)
        // Untouched draft retains the unsent text without any automatic resubmission.
        XCTAssertTrue(draft.restore(submitted, revision: consumedRevision))
        XCTAssertEqual(draft.text, submitted)
    }

    @MainActor
    func testDispatchedSubmissionRequiresExactAttachmentIDsAndPagesSessionHistoryPastFiftyRows() async throws {
        func makeAttachment(_ id: String) -> [String: Any] {
            [
                "id": id,
                "name": "\(id).jpg",
                "contentType": "image/jpeg",
                "size": 128,
            ]
        }
        func makePage(_ rows: [[String: Any]], nextCursor: String? = nil) throws -> ChatHistoryPage {
            var payload: [String: Any] = ["messages": rows]
            if let nextCursor { payload["nextCursor"] = nextCursor }
            let data = try JSONSerialization.data(withJSONObject: payload)
            return try JSONDecoder().decode(ChatHistoryPage.self, from: data)
        }
        func makeRow(
            _ id: String,
            sessionID: String,
            role: String,
            text: String,
            replyToTurnID: String? = nil,
            attachmentIDs: [String] = []
        ) -> [String: Any] {
            var item: [String: Any] = [
                "id": id,
                "sessionId": sessionID,
                "channel": "chat",
                "language": "en",
                "role": role,
                "text": text,
                "at": "2026-11-22T12:00:00Z",
                "interrupted": false,
                "toolCalls": [],
                "attachments": attachmentIDs.map(makeAttachment),
            ]
            item["replyToTurnId"] = replyToTurnID
            return item
        }

        // 1. Same text + same attachment count (1) with a DIFFERENT attachment ID must NOT match.
        let unrelatedAttachmentPage = try makePage([
            makeRow("10", sessionID: "12", role: "dan", text: "Earlier"),
            makeRow("42", sessionID: "12", role: "dan", text: "Analyze this", attachmentIDs: ["att-other"]),
            makeRow("43", sessionID: "12", role: "jarvis", text: "Analyzed other", replyToTurnID: "42"),
        ])
        XCTAssertEqual(
            unrelatedAttachmentPage.dispatchedSubmissionStatus(
                sessionID: "12",
                submittedText: "Analyze this",
                submittedAttachmentIDs: ["att-mine"],
                priorMessageIDs: ["10"]
            ),
            .absent,
            "Unrelated attachment ID with identical count must never satisfy exact attachment reconciliation"
        )
        // Zero-attachment submission must NOT match a server row carrying an attachment.
        XCTAssertEqual(
            unrelatedAttachmentPage.dispatchedSubmissionStatus(
                sessionID: "12",
                submittedText: "Analyze this",
                submittedAttachmentIDs: [],
                priorMessageIDs: ["10"]
            ),
            .absent,
            "Zero-attachment submission must require zero server attachments"
        )
        // Exact attachment ID match (including attachment-only turn with empty text) confirms completion.
        let exactAttachmentPage = try makePage([
            makeRow("10", sessionID: "12", role: "dan", text: "Earlier"),
            makeRow("44", sessionID: "12", role: "dan", text: "", attachmentIDs: ["att-mine"]),
            makeRow("45", sessionID: "12", role: "jarvis", text: "Looks good", replyToTurnID: "44"),
        ])
        XCTAssertEqual(
            exactAttachmentPage.dispatchedSubmissionStatus(
                sessionID: "12",
                submittedText: "",
                submittedAttachmentIDs: ["att-mine"],
                priorMessageIDs: ["10"]
            ),
            .confirmedComplete(userMessageID: "44")
        )

        // 2. Session-scoped paging past >50 rows links a reply on page 1 to the owner row on page 2.
        var page1Rows: [[String: Any]] = (101...150).map { index in
            makeRow("\(index)", sessionID: "12", role: "jarvis", text: "Noise \(index)", replyToTurnID: nil)
        }
        page1Rows.append(makeRow("151", sessionID: "12", role: "jarvis", text: "Cross-page reply", replyToTurnID: "42"))
        let page1 = try makePage(page1Rows, nextCursor: "cursor-page-2")
        let page2 = try makePage([
            makeRow("10", sessionID: "12", role: "dan", text: "Prior watermark"),
            makeRow("42", sessionID: "12", role: "dan", text: "Analyze this", attachmentIDs: ["att-mine"]),
        ], nextCursor: nil)
        XCTAssertEqual(page1.messages.count, 51)
        XCTAssertEqual(page2.messages.last?.attachments, [
            ChatHistoryAttachment(id: "att-mine", name: "att-mine.jpg", contentType: "image/jpeg", size: 128),
        ])

        var requestedCursors: [String?] = []
        var requestedSessions: [String] = []
        let pending = PendingDispatchedSubmissionDescriptor(
            sessionID: "12",
            text: "Analyze this",
            submittedAttachmentIDs: ["att-mine"],
            priorMessageIDs: ["10"]
        )
        let pagedComplete = await ChatDispatchedSubmissionReconciler.reconcile(
            pending: pending,
            fallbackSessionID: "12",
            isSending: { false },
            isSuspended: { false },
            reattachActiveTurn: { _ in .noActiveTurn },
            fetchSessionHistoryPage: { sessionID, before in
                requestedSessions.append(sessionID)
                requestedCursors.append(before)
                return before == nil ? page1 : page2
            }
        )
        XCTAssertEqual(requestedSessions, ["12", "12"])
        XCTAssertEqual(requestedCursors, [nil, "cursor-page-2"])
        XCTAssertEqual(pagedComplete, .confirmedComplete(userMessageID: "42"))

        // 3. Paging past >50 unrelated rows down to prior watermark "10" proves genuine absence,
        // while exhausted paging without reaching prior watermark returns .unknown and keeps recovery intact.
        let absentPage1 = try makePage(
            (201...255).map { makeRow("\($0)", sessionID: "12", role: "jarvis", text: "Other \($0)") },
            nextCursor: "cursor-older"
        )
        let absentPage2 = try makePage([
            makeRow("10", sessionID: "12", role: "dan", text: "Prior watermark"),
        ], nextCursor: nil)
        let pagedAbsent = await ChatDispatchedSubmissionReconciler.reconcile(
            pending: pending,
            fallbackSessionID: "12",
            isSending: { false },
            isSuspended: { false },
            reattachActiveTurn: { _ in .noActiveTurn },
            fetchSessionHistoryPage: { _, before in before == nil ? absentPage1 : absentPage2 }
        )
        XCTAssertEqual(pagedAbsent, .absent)

        // Exhausting maxPages without reaching prior watermark stays .unknown so dismissing an offline banner
        // never clears unresolved recovery before reconnect.
        var ledger = ChatTurnRecoveryLedger<PendingDispatchedSubmissionDescriptor>(initialEpoch: 1)
        XCTAssertTrue(ledger.markPendingSubmission(sessionID: "12", payload: pending, epoch: 1))
        var pageFetchCount = 0
        let exhaustedResult = await ChatDispatchedSubmissionReconciler.reconcile(
            pending: ledger.pendingSubmission,
            fallbackSessionID: ledger.pendingSubmissionSessionID,
            maxPages: 2,
            isSending: { false },
            isSuspended: { false },
            reattachActiveTurn: { _ in .noActiveTurn },
            fetchSessionHistoryPage: { _, _ in
                pageFetchCount += 1
                return try? makePage(
                    [makeRow("\(300 + pageFetchCount)", sessionID: "12", role: "jarvis", text: "Busy session")],
                    nextCursor: "next-\(pageFetchCount)"
                )
            }
        )
        XCTAssertEqual(pageFetchCount, 2)
        XCTAssertEqual(exhaustedResult, .unknown)
        XCTAssertTrue(ledger.hasPendingSubmissionRecovery)
    }

    func testPreDispatchLeaseExpiryCancellationPreservesRetryWithoutDowngradingDispatchedRecovery() {
        var coordinator = ChatTurnObservationCoordinator()
        let token = coordinator.beginSubmission()

        // Suspend observation (e.g. backgrounding during attachment upload/session creation before POST /turns),
        // then cancel when the background handoff lease expires.
        XCTAssertEqual(coordinator.suspendObservation(), .waitForServerAcknowledgement)
        XCTAssertEqual(
            coordinator.recordSubmissionFailure(
                error: CancellationError(),
                taskCancelled: true,
                token: token
            ),
            .cancelledBeforeDispatch,
            "Pre-dispatch cancellation while suspended must preserve safe retry instead of detaching and dropping the draft"
        )

        var ledger = ChatTurnRecoveryLedger<String>(initialEpoch: 1)
        XCTAssertTrue(ledger.markUndispatchedRetry("Unsent photo message", epoch: 1))
        XCTAssertEqual(ledger.undispatchedRetry, "Unsent photo message")
        XCTAssertTrue(ledger.hasUndispatchedRetry)

        // Untouched recreated composer restores the unsent draft; a newer user edit is never clobbered.
        var recreatedDraft = ComposerDraft()
        let recreatedInitialRevision = recreatedDraft.revision
        XCTAssertTrue(recreatedDraft.restore("Unsent photo message", revision: recreatedInitialRevision))
        XCTAssertEqual(recreatedDraft.text, "Unsent photo message")

        var newerDraft = ComposerDraft()
        let newerInitialRevision = newerDraft.revision
        newerDraft.replace(with: "Newer message")
        XCTAssertFalse(newerDraft.restore("Unsent photo message", revision: newerInitialRevision))
        XCTAssertEqual(newerDraft.text, "Newer message")

        // Dispatched recovery clears any undispatched retry and refuses downgrading back to undispatched retry.
        XCTAssertTrue(ledger.markPendingSubmission(sessionID: "12", payload: "Dispatched message", epoch: 1))
        XCTAssertNil(ledger.undispatchedRetry)
        XCTAssertFalse(ledger.markUndispatchedRetry("Should not override dispatched recovery", epoch: 1))
        XCTAssertEqual(ledger.pendingSubmission, "Dispatched message")
    }

    func testChatScreenDeparturePolicyDistinguishesInChatCoversFromTrueDeparture() {
        // Staying on Chat while presenting an expanded block or in-chat camera retains observation.
        XCTAssertFalse(
            ChatScreenDeparturePolicy.shouldTeardownOnDisappear(
                isPresentingExpandedBlock: true,
                isPresentingCamera: false,
                isStillOnChatDestination: true
            )
        )
        XCTAssertFalse(
            ChatScreenDeparturePolicy.shouldTeardownOnDisappear(
                isPresentingExpandedBlock: false,
                isPresentingCamera: true,
                isStillOnChatDestination: true
            )
        )

        // True departure (notification, quick action, or tab switch) tears down even while an in-chat cover is up.
        XCTAssertTrue(
            ChatScreenDeparturePolicy.shouldTeardownOnDisappear(
                isPresentingExpandedBlock: true,
                isPresentingCamera: false,
                isStillOnChatDestination: false
            )
        )
        XCTAssertTrue(
            ChatScreenDeparturePolicy.shouldTeardownOnDisappear(
                isPresentingExpandedBlock: false,
                isPresentingCamera: true,
                isStillOnChatDestination: false
            )
        )
        XCTAssertTrue(
            ChatScreenDeparturePolicy.shouldTeardownOnDisappear(
                isPresentingExpandedBlock: false,
                isPresentingCamera: false,
                isStillOnChatDestination: true
            )
        )
        XCTAssertTrue(
            ChatScreenDeparturePolicy.shouldTeardownOnDestinationChange(isStillOnChatDestination: false)
        )
        XCTAssertFalse(
            ChatScreenDeparturePolicy.shouldTeardownOnDestinationChange(isStillOnChatDestination: true)
        )

        // Session/epoch invalidation tears down even while still on Chat with camera or expanded cover presented.
        XCTAssertTrue(
            ChatScreenDeparturePolicy.shouldTeardownOnDisappear(
                isPresentingExpandedBlock: true,
                isPresentingCamera: false,
                isStillOnChatDestination: true,
                isSessionInvalidated: true
            )
        )
        XCTAssertTrue(
            ChatScreenDeparturePolicy.shouldTeardownOnDisappear(
                isPresentingExpandedBlock: false,
                isPresentingCamera: true,
                isStillOnChatDestination: true,
                isSessionInvalidated: true
            )
        )
        XCTAssertTrue(ChatScreenDeparturePolicy.shouldTeardownOnSessionInvalidation(isSessionInvalidated: true))
        XCTAssertFalse(ChatScreenDeparturePolicy.shouldTeardownOnSessionInvalidation(isSessionInvalidated: false))
    }

    func testRecoveryLedgerInvalidateSynchronouslyBlocksOldEpochAndClearsState() {
        var ledger = ChatTurnRecoveryLedger<String>(initialEpoch: 1)
        let submissionID = UUID()
        let turn = ActiveChatTurn(sessionId: "12", messageId: "42")
        XCTAssertTrue(ledger.beginPreAckSubmission(id: submissionID, epoch: 1))
        XCTAssertTrue(ledger.remember(turn, epoch: 1))
        XCTAssertTrue(ledger.markUndispatchedRetry("Old account draft", epoch: 1))

        // Sign-out / 401 expiry synchronously invalidates all recovery state without waiting for ContentView's async task.
        ledger.invalidate()
        XCTAssertTrue(ledger.isInvalidated)
        XCTAssertFalse(ledger.isCurrent(epoch: 1))
        XCTAssertNil(ledger.rememberedTurn)
        XCTAssertNil(ledger.pendingSubmission)
        XCTAssertNil(ledger.undispatchedRetry)
        XCTAssertFalse(ledger.hasPreAckSubmission)

        // Late writes from the invalidated epoch cannot repopulate or leak old account data.
        XCTAssertFalse(ledger.remember(turn, epoch: 1))
        XCTAssertFalse(ledger.markPendingSubmission(sessionID: "12", payload: "stale", epoch: 1))
        XCTAssertFalse(ledger.markUndispatchedRetry("stale", epoch: 1))
        XCTAssertFalse(ledger.beginPreAckSubmission(id: UUID(), epoch: 1))

        // Next signed-in epoch resets cleanly and rejects the invalidated epoch.
        ledger.reset(toEpoch: 2)
        XCTAssertFalse(ledger.isInvalidated)
        XCTAssertEqual(ledger.activeEpoch, 2)
        XCTAssertTrue(ledger.isCurrent(epoch: 2))
        XCTAssertFalse(ledger.isCurrent(epoch: 1))
        XCTAssertTrue(ledger.markUndispatchedRetry("New session draft", epoch: 2))
        XCTAssertEqual(ledger.undispatchedRetry, "New session draft")
    }

    func testPrimaryHistoryLoadRespectsObservationSuspensionAndPreAckBeforeHandoff() {
        var coordinator = ChatHistoryLoadCoordinator()

        // Backgrounding during load suppresses handoff readiness and stops further post-history work.
        let suspendedGen = coordinator.beginPrimaryLoad()
        XCTAssertFalse(
            coordinator.canContinuePrimaryLoad(
                suspendedGen,
                taskCancelled: false,
                isObservationSuspended: true
            )
        )
        let suspendedCleanup = coordinator.finishPrimaryLoad(
            suspendedGen,
            completed: true,
            isObservationSuspended: true,
            hasActiveSharedPreAckSubmission: false
        )
        XCTAssertTrue(suspendedCleanup.clearLoading)
        XCTAssertFalse(suspendedCleanup.markReadyForHandoff)
        XCTAssertFalse(suspendedCleanup.allowInitialLoadRetry)

        // Active load while a shared pre-ack submission is still in flight withholds handoff readiness.
        let preAckGen = coordinator.beginPrimaryLoad()
        let preAckCleanup = coordinator.finishPrimaryLoad(
            preAckGen,
            completed: true,
            isObservationSuspended: false,
            hasActiveSharedPreAckSubmission: true
        )
        XCTAssertTrue(preAckCleanup.clearLoading)
        XCTAssertFalse(preAckCleanup.markReadyForHandoff)

        // Active unlocked load with no pending pre-ack marks handoff ready and permits continuation.
        let activeGen = coordinator.beginPrimaryLoad()
        XCTAssertTrue(
            coordinator.canContinuePrimaryLoad(
                activeGen,
                taskCancelled: false,
                isObservationSuspended: false
            )
        )
        let activeCleanup = coordinator.finishPrimaryLoad(
            activeGen,
            completed: true,
            isObservationSuspended: false,
            hasActiveSharedPreAckSubmission: false
        )
        XCTAssertTrue(activeCleanup.clearLoading)
        XCTAssertTrue(activeCleanup.markReadyForHandoff)
    }

    @MainActor
    func testRecoveryStoreLeaseAndPreAckWaitersCompleteExactlyOnceAcrossCancellationAndSignOut() async {
        @MainActor
        final class MainActorFlag {
            var value = false
        }

        @MainActor
        final class MainActorCounter {
            var value = 0
        }

        final class AtomicEndCounter: @unchecked Sendable {
            private let lock = NSLock()
            private var synchronousEnds = 0
            private var totalEnds = 0

            func record(synchronous: Bool) {
                lock.lock()
                totalEnds += 1
                if synchronous { synchronousEnds += 1 }
                lock.unlock()
            }

            func snapshot() -> (total: Int, synchronous: Int) {
                lock.lock()
                defer { lock.unlock() }
                return (totalEnds, synchronousEnds)
            }
        }

        final class CancellableGate: @unchecked Sendable {
            private let lock = NSLock()
            private var continuation: CheckedContinuation<Void, Never>?
            private var cancelled = false

            func wait() async {
                await withTaskCancellationHandler {
                    await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
                        lock.lock()
                        if cancelled || Task.isCancelled {
                            cancelled = true
                            lock.unlock()
                            continuation.resume()
                        } else {
                            self.continuation = continuation
                            lock.unlock()
                        }
                    }
                } onCancel: {
                    self.cancel()
                }
            }

            func cancel() {
                lock.lock()
                cancelled = true
                let pending = continuation
                continuation = nil
                lock.unlock()
                pending?.resume()
            }
        }

        let store = ChatTurnRecoveryStore<String>(initialEpoch: 1)
        let leaseCounter = AtomicEndCounter()
        var lease: ChatBackgroundTaskLease? = ChatBackgroundTaskLease()
        lease?.install { synchronous in
            leaseCounter.record(synchronous: synchronous)
        }
        let leaseID = store.registerBackgroundLease(lease!, epoch: 1)
        XCTAssertNotNil(leaseID)

        let submissionID = UUID()
        let gate = CancellableGate()
        let cancelledFlag = AtomicEndCounter()
        let inFlightTask = Task<Void, Never> {
            await withTaskCancellationHandler {
                await gate.wait()
            } onCancel: {
                cancelledFlag.record(synchronous: true)
            }
        }
        XCTAssertTrue(store.beginPreAckSubmission(id: submissionID, epoch: 1, task: inFlightTask))

        let observerHits = MainActorCounter()
        let observerToken = store.observeStateChanges {
            observerHits.value += 1
        }

        // Start two pre-ack waiters: cancel one early and wake the other via synchronous sign-out invalidate().
        let waiter1Resumed = MainActorFlag()
        let waiter1 = Task { @MainActor in
            await store.waitForPreAckHandoff(epoch: 1)
            waiter1Resumed.value = true
        }
        let waiter2Resumed = MainActorFlag()
        let waiter2 = Task { @MainActor in
            await store.waitForPreAckHandoff(epoch: 1)
            waiter2Resumed.value = true
        }
        await Task.yield()
        XCTAssertFalse(waiter1Resumed.value)
        XCTAssertFalse(waiter2Resumed.value)

        waiter1.cancel()
        await waiter1.value
        XCTAssertTrue(waiter1Resumed.value)
        XCTAssertFalse(waiter2Resumed.value)

        store.invalidate()
        await waiter2.value
        await inFlightTask.value

        XCTAssertTrue(waiter2Resumed.value)
        XCTAssertFalse(store.isCurrent(epoch: 1))
        XCTAssertFalse(store.hasActivePreAckSubmission(epoch: 1))
        XCTAssertGreaterThanOrEqual(observerHits.value, 1)
        XCTAssertEqual(cancelledFlag.snapshot().total, 1, "Pre-ack task must be cancelled on synchronous invalidate")

        // Original lease registered with store ended synchronously exactly once during invalidate(),
        // and repeated end() or deinit never fires the end callback again.
        XCTAssertFalse(lease!.end(synchronous: true))
        lease = nil
        XCTAssertEqual(leaseCounter.snapshot().total, 1)
        XCTAssertEqual(leaseCounter.snapshot().synchronous, 1)

        // Ending a lease before install immediately ends the late-installed handle synchronously once.
        let lateInstallCounter = AtomicEndCounter()
        var lateInstallLease: ChatBackgroundTaskLease? = ChatBackgroundTaskLease()
        XCTAssertTrue(lateInstallLease!.end(synchronous: true))
        lateInstallLease?.install { synchronous in
            lateInstallCounter.record(synchronous: synchronous)
        }
        XCTAssertFalse(lateInstallLease!.end(synchronous: true))
        lateInstallLease = nil
        XCTAssertEqual(lateInstallCounter.snapshot().total, 1)
        XCTAssertEqual(lateInstallCounter.snapshot().synchronous, 1)

        // Registering a new lease on an invalidated epoch ends it synchronously immediately and returns nil.
        let staleLeaseCounter = AtomicEndCounter()
        let staleLease = ChatBackgroundTaskLease()
        staleLease.install { synchronous in staleLeaseCounter.record(synchronous: synchronous) }
        XCTAssertNil(store.registerBackgroundLease(staleLease, epoch: 1))
        XCTAssertEqual(staleLeaseCounter.snapshot().total, 1)
        XCTAssertEqual(staleLeaseCounter.snapshot().synchronous, 1)

        observerToken.cancel()
    }

    @MainActor
    func testUndispatchedRetryPublicationIsSingleOwnerAcrossDismissRetryNewerDraftAndNewSend() async {
        @MainActor
        final class MainActorFlag {
            var value = false
        }

        struct DraftPayload: Equatable {
            let text: String
            let attachmentNames: [String]
            let visualFrameLabel: String?
            let draftRevision: UUID
        }

        let store = ChatTurnRecoveryStore<DraftPayload>(initialEpoch: 1)
        let id1 = UUID()
        let initialDraft = ComposerDraft()
        let payload1 = DraftPayload(
            text: "Inspect this photo and camera frame",
            attachmentNames: ["receipt.jpg"],
            visualFrameLabel: "camera-frame-1",
            draftRevision: initialDraft.revision
        )
        let oldTask = Task<Void, Never> {}
        XCTAssertTrue(store.beginPreAckSubmission(id: id1, epoch: 1, task: oldTask))

        // Recreated model waits on pre-ack handoff; lease expiry publishes retry once and wakes waiter.
        let waiterResumed = MainActorFlag()
        let waiter = Task { @MainActor in
            await store.waitForPreAckHandoff(epoch: 1)
            waiterResumed.value = true
        }
        await Task.yield()
        XCTAssertFalse(waiterResumed.value)

        XCTAssertTrue(store.publishUndispatchedRetry(payload1, submissionID: id1, epoch: 1))
        await waiter.value
        XCTAssertTrue(waiterResumed.value)
        XCTAssertEqual(store.undispatchedRetry(epoch: 1), payload1)
        XCTAssertEqual(store.undispatchedRetrySubmissionID(epoch: 1), id1)

        // 1) Immediate duplicate unwind from the same submission (cancelledBeforeDispatch / failedBeforeAcceptance)
        // is rejected because lease expiry already consumed ownership of id1.
        XCTAssertFalse(store.publishUndispatchedRetry(payload1, submissionID: id1, epoch: 1))
        XCTAssertFalse(store.finishPreAckSubmission(id: id1, epoch: 1))

        // 2) After Dismiss in the same epoch, late unwind from id1 must NOT resurrect old retry/attachments/visual.
        store.clearUndispatchedRetry(epoch: 1)
        XCTAssertNil(store.undispatchedRetry(epoch: 1))
        XCTAssertFalse(store.publishUndispatchedRetry(payload1, submissionID: id1, epoch: 1))
        XCTAssertNil(store.undispatchedRetry(epoch: 1))

        // 3) After explicit Retry (new submission id2 in same epoch), late unwind from id1 cannot clobber id2.
        let id2 = UUID()
        let retryTask = Task<Void, Never> {}
        XCTAssertTrue(store.beginPreAckSubmission(id: id2, epoch: 1, task: retryTask))
        XCTAssertFalse(store.publishUndispatchedRetry(payload1, submissionID: id1, epoch: 1))
        XCTAssertTrue(store.hasActivePreAckSubmission(epoch: 1))

        // If id2 itself fails before dispatch, id2 owns publication once with attachments + visual frame intact.
        XCTAssertTrue(store.publishUndispatchedRetry(payload1, submissionID: id2, epoch: 1))
        XCTAssertEqual(store.undispatchedRetry(epoch: 1)?.attachmentNames, ["receipt.jpg"])
        XCTAssertEqual(store.undispatchedRetry(epoch: 1)?.visualFrameLabel, "camera-frame-1")
        XCTAssertEqual(store.undispatchedRetrySubmissionID(epoch: 1), id2)

        // 4) Newer draft edit is never clobbered by untouched-draft restore, and a newer send (id3) blocks late id2 unwind.
        var recreatedDraft = ComposerDraft()
        let untouchedRev = recreatedDraft.revision
        recreatedDraft.replace(with: "Brand new message")
        XCTAssertFalse(recreatedDraft.restore(payload1.text, revision: untouchedRev))
        XCTAssertEqual(recreatedDraft.text, "Brand new message")

        let id3 = UUID()
        let newSendTask = Task<Void, Never> {}
        XCTAssertTrue(store.beginPreAckSubmission(id: id3, epoch: 1, task: newSendTask))
        XCTAssertNil(store.undispatchedRetry(epoch: 1))
        XCTAssertFalse(store.publishUndispatchedRetry(payload1, submissionID: id2, epoch: 1))
        XCTAssertFalse(store.publishPendingSubmission(sessionID: "12", payload: payload1, submissionID: id2, epoch: 1))
        XCTAssertTrue(store.hasActivePreAckSubmission(epoch: 1))
        XCTAssertTrue(store.finishPreAckSubmission(id: id3, epoch: 1))

        _ = (waiter, oldTask, retryTask, newSendTask)
    }

    @MainActor
    func testSessionInvalidationPreventsLateSteerRestartOrDraftRestore() {
        let store = ChatTurnRecoveryStore<String>(initialEpoch: 1)
        XCTAssertTrue(
            ChatSteeringContinuationPolicy.shouldRestartAsNextTurn(
                taskCancelled: false,
                isSessionValid: store.isCurrent(epoch: 1),
                currentSessionID: "12",
                expectedSessionID: "12",
                isSending: false,
                hasActiveSharedPreAckSubmission: false
            )
        )

        // Sign-out / 401 invalidates session synchronously and clears sessionID before late steer resumes after originalTurn await.
        store.invalidate()
        XCTAssertFalse(
            ChatSteeringContinuationPolicy.canContinue(
                taskCancelled: false,
                isSessionValid: store.isCurrent(epoch: 1)
            )
        )
        XCTAssertFalse(
            ChatSteeringContinuationPolicy.shouldRestartAsNextTurn(
                taskCancelled: false,
                isSessionValid: store.isCurrent(epoch: 1),
                currentSessionID: nil,
                expectedSessionID: "12",
                isSending: false,
                hasActiveSharedPreAckSubmission: false
            )
        )
        XCTAssertFalse(
            ChatSteeringContinuationPolicy.shouldRestoreDraftAfterFailure(
                taskCancelled: false,
                isSessionValid: store.isCurrent(epoch: 1)
            )
        )

        // Even before epoch invalidation lands, a 401/signInRequired/notOwner error must never restore old account text.
        XCTAssertFalse(
            ChatSteeringContinuationPolicy.shouldRestoreDraftAfterFailure(
                taskCancelled: false,
                isSessionValid: true,
                error: JarvisClientError.httpStatus(401)
            )
        )
        XCTAssertFalse(
            ChatSteeringContinuationPolicy.shouldRestoreDraftAfterFailure(
                taskCancelled: false,
                isSessionValid: true,
                error: JarvisClientError.signInRequired
            )
        )
        XCTAssertFalse(
            ChatSteeringContinuationPolicy.shouldRestoreDraftAfterFailure(
                taskCancelled: false,
                isSessionValid: true,
                error: JarvisClientError.notOwner
            )
        )
        // Ordinary transient network failure in a valid session still restores the follow-up text.
        XCTAssertTrue(
            ChatSteeringContinuationPolicy.shouldRestoreDraftAfterFailure(
                taskCancelled: false,
                isSessionValid: true,
                error: JarvisClientError.networkFailure
            )
        )
    }
}

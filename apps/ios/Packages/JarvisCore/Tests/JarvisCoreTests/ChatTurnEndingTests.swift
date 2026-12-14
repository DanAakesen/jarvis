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
}

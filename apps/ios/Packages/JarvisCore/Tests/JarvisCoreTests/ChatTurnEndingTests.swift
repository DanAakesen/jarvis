import Foundation
import XCTest
@testable import JarvisCore

/// Waits for `work` and fails the test, by name, when it has not finished within `seconds` instead of hanging the
/// run. A gate or a queued task that never completes is the failure these tests exist to show. The work races a timer
/// through a stream, so one that cannot be cancelled still cannot hold the test back, and it is cancelled afterwards.
@MainActor
private func finishes(
    _ label: String,
    within seconds: Double = 5,
    file: StaticString = #filePath,
    line: UInt = #line,
    _ work: @escaping @MainActor @Sendable () async -> Void
) async -> Bool {
    let (outcomes, report) = AsyncStream<Bool>.makeStream()
    let worker = Task { @MainActor in
        await work()
        report.yield(true)
    }
    let timer = Task {
        do { try await Task.sleep(nanoseconds: UInt64(seconds * 1_000_000_000)) } catch { return }
        report.yield(false)
    }
    var iterator = outcomes.makeAsyncIterator()
    let finished = await iterator.next() ?? false
    timer.cancel()
    if !finished {
        worker.cancel()
        XCTFail("\(label) did not finish within \(seconds)s", file: file, line: line)
    }
    return finished
}

final class ChatTurnEndingTests: XCTestCase {
    func testOnlyTheServerCanConfirmAStop() {
        let stopped = JarvisChatClientError.serverEvent(code: "stopped", message: "Reply stopped.")
        XCTAssertEqual(ChatTurnEnding.after(error: stopped, taskCancelled: false, accepted: true), .stopped)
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

    func testBusyConversationRefusalShowsTheRunningTurnButOnlyAnExplicitFollowUpSteersIt() {
        var coordinator = ChatTurnObservationCoordinator()
        let token = coordinator.beginSubmission(sessionID: "12")
        coordinator.markSubmissionDispatched(sessionID: "12", token: token)
        let refusal = JarvisClientError.httpStatus(409)
        // A 409 before acceptance means nothing was started for this request, but not why: the status alone never
        // queues or posts anything, so the refusal always keeps the request whole for the owner.
        XCTAssertEqual(
            coordinator.recordSubmissionFailure(error: refusal, taskCancelled: false, token: token),
            .failedBeforeAcceptance
        )
        XCTAssertFalse(coordinator.pendingSubmissionRecovery)

        func attaches(_ error: any Error, session: String? = "12") -> Bool {
            ChatSteeringContinuationPolicy.shouldAttachRunningTurn(after: error, refusedSessionID: session)
        }
        XCTAssertTrue(attaches(refusal))
        // Without the refusing session a lookup could pick any conversation's turn.
        XCTAssertFalse(attaches(refusal, session: nil))
        XCTAssertFalse(attaches(JarvisClientError.httpStatus(400)))
        XCTAssertFalse(attaches(JarvisClientError.networkFailure))
        XCTAssertFalse(attaches(CancellationError()))

        // An unrelated new request that met a busy conversation is never posted as a correction of the running turn,
        // even though that turn is the one attached on screen.
        func posts(_ intent: ChatSteeringContinuationPolicy.FollowUpIntent, visible: String?, active: String?) -> Bool {
            ChatSteeringContinuationPolicy.shouldPostSteer(
                intent: intent, visibleTurnMessageID: visible, activeTurnMessageID: active
            )
        }
        XCTAssertFalse(posts(.newTurnAfterRunningTurn, visible: "windows-turn", active: "windows-turn"))
        XCTAssertFalse(posts(.newTurnAfterRunningTurn, visible: nil, active: "windows-turn"))
        // Explicit steering typed while the owner saw the turn still steers that exact turn.
        XCTAssertTrue(posts(.steerRunningTurn, visible: "windows-turn", active: "windows-turn"))
        // A turn that replaced the visible one during an await, or one never shown, takes no steering.
        XCTAssertFalse(posts(.steerRunningTurn, visible: "windows-turn", active: "later-turn"))
        XCTAssertFalse(posts(.steerRunningTurn, visible: "windows-turn", active: nil))
        XCTAssertFalse(posts(.steerRunningTurn, visible: nil, active: "windows-turn"))
    }

    func testRefusedNewRequestQueuesOnlyWhenSafeAndOtherwiseStaysRecoverable() {
        let windowsTurn = ActiveChatTurn(sessionId: "12", messageId: "windows-turn")
        let otherSessionTurn = ActiveChatTurn(sessionId: "99", messageId: "other-turn")

        // The lookup only ever offers the refused session's turn, even when another conversation is also answering.
        XCTAssertEqual(
            ActiveChatTurnSelection.select(turns: [otherSessionTurn, windowsTurn], forSessionID: "12"),
            windowsTurn
        )
        XCTAssertNil(ActiveChatTurnSelection.select(turns: [otherSessionTurn], forSessionID: "12"))

        var coordinator = ChatTurnObservationCoordinator()
        let token = coordinator.beginSubmission(sessionID: "12")
        coordinator.markSubmissionDispatched(sessionID: "12", token: token)
        XCTAssertEqual(
            coordinator.recordSubmissionFailure(error: JarvisClientError.httpStatus(409), taskCancelled: false, token: token),
            .failedBeforeAcceptance
        )
        XCTAssertTrue(coordinator.finishObservation(token: token))
        // The refused submission stays registered during the lookup so it can still hand its retry over.
        var ledger = ChatTurnRecoveryLedger<String>(initialEpoch: 1)
        let submissionID = UUID()
        XCTAssertTrue(ledger.beginPreAckSubmission(id: submissionID, epoch: 1))
        guard case .discoverActive = coordinator.beginActiveTurnLookup() else { return XCTFail("expected a lookup") }
        XCTAssertNotNil(coordinator.beginReattach(turn: windowsTurn))

        func outcome(
            current: String? = "12", turn: ActiveChatTurn? = windowsTurn, valid: Bool = true, refused: String? = "12",
            attachments: Bool = false, frame: Bool = false, alreadyQueued: Bool = false,
            refusedSubmission: UUID? = submissionID,
            confirmed: ChatSteeringContinuationPolicy.ConfirmedBusyCollision? = .init(
                sessionID: "12", submissionID: submissionID, idempotencyKey: submissionID
            )
        ) -> ChatSteeringContinuationPolicy.RefusedTurnOutcome {
            ChatSteeringContinuationPolicy.refusedTurnOutcome(
                refusedSessionID: refused, refusedSubmissionID: refusedSubmission, confirmedBusy: confirmed,
                currentSessionID: current, runningTurn: turn, isSessionValid: valid,
                hasAttachments: attachments, hasVisualFrame: frame, alreadyQueuedAfterRefusal: alreadyQueued
            )
        }
        XCTAssertEqual(coordinator.activeTurn, windowsTurn)
        XCTAssertEqual(outcome(turn: coordinator.activeTurn), .queueAsNextTurn)
        // A bare 409 proves nothing: the same status also means the shared tab changed, the Windows workspace
        // changed, or a visual frame was already received, so without typed confirmation nothing is ever queued,
        // even with the running turn attached on screen.
        XCTAssertEqual(outcome(confirmed: nil), .keepRecoverable)
        XCTAssertEqual(outcome(turn: nil, confirmed: nil), .keepRecoverable)
        // Confirmation for another session or another submission is not evidence about this request.
        XCTAssertEqual(outcome(confirmed: .init(sessionID: "99", submissionID: submissionID, idempotencyKey: submissionID)), .keepRecoverable)
        XCTAssertEqual(outcome(confirmed: .init(sessionID: "12", submissionID: UUID(), idempotencyKey: submissionID)), .keepRecoverable)
        // A busy rejection without the shared key of this submission could still be replayed into a duplicate.
        XCTAssertEqual(outcome(confirmed: .init(sessionID: "12", submissionID: submissionID, idempotencyKey: UUID())), .keepRecoverable)
        // Without a shared submission identity the request cannot be matched, so it is never replayed.
        XCTAssertEqual(outcome(refusedSubmission: nil), .keepRecoverable)
        // The conversation moved to another session while the lookup was awaiting the network.
        XCTAssertEqual(outcome(current: "99"), .keepRecoverable)
        XCTAssertEqual(outcome(current: nil), .keepRecoverable)
        // A turn of another session, or none at all, is never the one this request waits behind.
        XCTAssertEqual(outcome(turn: otherSessionTurn), .keepRecoverable)
        XCTAssertEqual(outcome(turn: nil), .keepRecoverable)
        // Account change or sign-out invalidates the model before the text is restored or queued.
        XCTAssertEqual(outcome(valid: false), .keepRecoverable)
        XCTAssertEqual(outcome(refused: nil), .keepRecoverable)
        // The next-turn path carries text only, so attachments and live frames stay with the owner.
        XCTAssertEqual(outcome(attachments: true), .keepRecoverable)
        XCTAssertEqual(outcome(frame: true), .keepRecoverable)
        // One automatic queue per request: a second collision is not retried behind yet another turn.
        XCTAssertEqual(outcome(alreadyQueued: true), .keepRecoverable)

        // If the app suspends during the lookup, the refused submission is still owned and can hand its retry over.
        XCTAssertTrue(ledger.publishUndispatchedRetry("refused text", submissionID: submissionID, epoch: 1))
        XCTAssertFalse(ledger.hasPreAckSubmission)
        XCTAssertEqual(ledger.undispatchedRetry, "refused text")
    }

    func testSendDuringAReplySteersOnlyTextOfItsOwnAndNeverTurnsIntoANewSend() {
        // The refused request was restored to the composer after the 409 kept it recoverable.
        var composer = ComposerDraft(text: "Book the dentist for Monday")
        let refusedText = composer.consume()
        XCTAssertTrue(composer.restore(refusedText, revision: composer.revision))
        let restoredRevision: UUID? = composer.revision

        func carriesRefused(restored: UUID? = restoredRevision) -> Bool {
            ChatSteeringContinuationPolicy.composerCarriesRefusedRequest(
                composerText: composer.text, composerRevision: composer.revision,
                requestText: refusedText, restoredRevision: restored
            )
        }
        func availability(
            refused: Bool = false, attachments: Bool = false
        ) -> ChatSteeringContinuationPolicy.SteerAvailability {
            ChatSteeringContinuationPolicy.steerAvailability(
                composerCarriesRefusedRequest: refused, hasPendingAttachments: attachments
            )
        }

        // The policy takes no owner, so a reply started on another device is steered the same way.
        XCTAssertEqual(availability(), .steer)
        // Never the refused request still in the composer (Retry would then send the same words a second time), and
        // never attachments, which a steer cannot carry.
        XCTAssertEqual(availability(refused: true), .needsOwnText)
        XCTAssertEqual(availability(attachments: true), .needsTextOnly)
        // The restored request is the refused text only while it is untouched; the same words typed later are new.
        composer.replace(with: "Make it Tuesday")
        XCTAssertFalse(carriesRefused())
        XCTAssertEqual(availability(refused: carriesRefused()), .steer)
        _ = composer.consume()
        composer.replace(with: refusedText)
        XCTAssertTrue(carriesRefused(restored: composer.revision))
        XCTAssertEqual(availability(refused: carriesRefused(restored: composer.revision)), .needsOwnText)
        XCTAssertFalse(carriesRefused(restored: nil))

        // A steer that posts nothing goes back to the composer; only a whole request may start a turn of its own.
        XCTAssertFalse(ChatSteeringContinuationPolicy.FollowUpIntent.steerRunningTurn.mayStartAsNewRequest)
        XCTAssertTrue(ChatSteeringContinuationPolicy.FollowUpIntent.newTurnAfterRunningTurn.mayStartAsNewRequest)

        // A queued whole request lets go at acceptance. A correction keeps its place until its own turn ends.
        XCTAssertEqual(ChatSteeringContinuationPolicy.FollowUpIntent.newTurnAfterRunningTurn.queueKind, .queuedRequest)
        XCTAssertEqual(ChatSteeringContinuationPolicy.FollowUpIntent.steerRunningTurn.queueKind, .steer)
    }

    func testAHandoffNeverOverwritesOrSendsAnUnsentDraftAndIsKeptApartWhileAReplyRuns() {
        typealias Placement = ChatSteeringContinuationPolicy.HandoffPlacement
        func place(
            _ composer: String, _ incoming: String, attachments: Bool = false, running: Bool = false, sends: Bool = true,
            earlier: ChatHandoffClaim.Standing = .none
        ) -> Placement {
            ChatSteeringContinuationPolicy.handoffPlacement(
                incoming: incoming, composerText: composer, hasPendingAttachments: attachments,
                replyRunning: running, sendsAtOnce: sends, earlier: earlier
            )
        }
        // Idle with a free composer: the words are sent at once, as they always were.
        XCTAssertEqual(place("", "What is on tomorrow?"), .sendAtOnce)
        XCTAssertEqual(place(" \n", "What is on tomorrow?"), .sendAtOnce)

        // Idle with an unsent draft or attachments: the draft is not replaced and not sent with them. The words go out
        // as a message of their own. Reading the same as the draft does not make the draft theirs: ownership is the
        // hand-off's own claim, never a comparison of words.
        XCTAssertEqual(place("Call Mette", "What is on tomorrow?"), .sendApart)
        XCTAssertEqual(place("", "What is on tomorrow?", attachments: true), .sendApart)
        XCTAssertEqual(place("What is on tomorrow?", "What is on tomorrow?"), .sendApart)
        XCTAssertEqual(place("What is on tomorrow?", "What is on tomorrow?", attachments: true), .sendApart)

        // The same hand-off run again (its first run could not send yet) sends its own words once, while the composer is
        // still exactly as it left it. Once anything changed it, those words were already placed and are not placed or
        // sent a second time.
        XCTAssertEqual(place("What is on tomorrow?", "What is on tomorrow?", earlier: .holds), .sendAtOnce)
        XCTAssertEqual(place("What is on tomorrow?", "What is on tomorrow?", running: true, earlier: .holds), .holdInComposer("What is on tomorrow?"))
        XCTAssertEqual(place("What is on tomorrow? And Friday?", "What is on tomorrow?", earlier: .changed), .nothingToPlace)
        XCTAssertEqual(place("", "What is on tomorrow?", earlier: .changed), .nothingToPlace, "sent or cleared since: never twice")

        // While a reply runs the words are kept as a request of their own, whatever the composer holds, so the owner's
        // Send and Steer can never carry them and a second hand-off is never joined to the first.
        XCTAssertEqual(place("Call Mette", "What is on tomorrow?", running: true), .keepApart)
        XCTAssertEqual(place("Call Mette\nWhat is on tomorrow?", "What is on tomorrow?", running: true), .keepApart)
        XCTAssertEqual(place("", "What is on tomorrow?", running: true), .keepApart)
        XCTAssertEqual(place("Call Mette", "What is on tomorrow?", attachments: true, running: true), .keepApart)

        // A plus action opens Chat to compose, so it never sends. Its words and its choice (files, photos, camera) go
        // into the composer only when that composer is the message's own: empty with no attachments, or already placed
        // by this very hand-off.
        XCTAssertEqual(place("", "Photo of lunch", sends: false), .holdInComposer("Photo of lunch"))
        XCTAssertEqual(place("", "Photo of lunch", running: true, sends: false), .holdInComposer("Photo of lunch"))
        XCTAssertEqual(place("Photo of lunch", "Photo of lunch", sends: false, earlier: .holds), .holdInComposer("Photo of lunch"))
        XCTAssertEqual(place("Photo of lunch", "Photo of lunch", attachments: true, sends: false, earlier: .holds), .holdInComposer("Photo of lunch"))
        XCTAssertEqual(place("", "", sends: false), .nothingToPlace, "nothing to add and nothing in the way: the choice runs")

        // Beside any other draft or attachments, running or not, a plus action adds nothing to them: the choice still
        // runs, but its words and files are a request of their own, so the draft, its recipient and its files are never
        // joined to them and one Send can never carry both. That holds whatever the words are, the same as the draft's
        // included, and with no words at all.
        XCTAssertEqual(place("Call Mette", "Photo of lunch", sends: false), .keepApartWithChoice)
        XCTAssertEqual(place("Call Mette", "Photo of lunch", running: true, sends: false), .keepApartWithChoice)
        XCTAssertEqual(place("", "Photo of lunch", attachments: true, sends: false), .keepApartWithChoice)
        XCTAssertEqual(place("Photo of lunch", "Photo of lunch", sends: false), .keepApartWithChoice, "same words, not the hand-off's own")
        XCTAssertEqual(place("Photo of lunch", "Photo of lunch", attachments: true, sends: false), .keepApartWithChoice, "same words, unrelated files")
        XCTAssertEqual(place("Call Mette", "", sends: false), .keepApartWithChoice, "no words: the new files still never join the draft")
        XCTAssertEqual(place("", "", attachments: true, sends: false), .keepApartWithChoice)

        // Live video opens Voice and never touches the composer, so it may run beside any draft; its words, if any, wait
        // apart from that draft instead of joining it.
        func placeVideo(_ composer: String, _ incoming: String, attachments: Bool = false) -> Placement {
            ChatSteeringContinuationPolicy.handoffPlacement(
                incoming: incoming, composerText: composer, hasPendingAttachments: attachments,
                replyRunning: false, sendsAtOnce: false, choiceUsesComposer: false
            )
        }
        XCTAssertEqual(placeVideo("Call Mette", "Photo of lunch"), .keepApart)
        XCTAssertEqual(placeVideo("Call Mette", "", attachments: true), .nothingToPlace)
        XCTAssertEqual(placeVideo("", "Photo of lunch"), .holdInComposer("Photo of lunch"))

        // A hand-off without words changes and sends nothing: it must not erase the draft or send it.
        XCTAssertEqual(place("Call Mette", "  "), .nothingToPlace)
        XCTAssertEqual(place("Call Mette", "", running: true), .nothingToPlace)

        // Whitespace is not a draft, and a draft or an attachment is: that is the one test for taking the composer.
        typealias Policy = ChatSteeringContinuationPolicy
        XCTAssertTrue(Policy.composerIsFree(composerText: " \n", hasPendingAttachments: false))
        XCTAssertFalse(Policy.composerIsFree(composerText: "", hasPendingAttachments: true))
        XCTAssertFalse(Policy.composerIsFree(composerText: "Call Mette", hasPendingAttachments: false))

        // Dictation that was still listening when Send was held keeps appending to the owner's draft only, and the next
        // send after the reply takes just that text, exactly once. The kept hand-off is not in it.
        var composer = ComposerDraft(text: "Call Mette")
        XCTAssertEqual(place(composer.text, "What is on tomorrow?", running: true), .keepApart)
        composer.appendDictation("and move the lunch")
        XCTAssertEqual(composer.text, "Call Mette and move the lunch")
        XCTAssertEqual(composer.consume(), "Call Mette and move the lunch")
        XCTAssertEqual(composer.consume(), "", "the next send has nothing left to send twice")
        composer.appendDictation("Thanks")
        XCTAssertEqual(composer.consume(), "Thanks")

        // Words sent apart never consume the composer, so if they fail the draft is neither overwritten nor restored
        // over: the failed words come back through Retry, not through the composer.
        var kept = ComposerDraft(text: "Call Mette")
        XCTAssertFalse(kept.restore("What is on tomorrow?", revision: kept.revision))
        XCTAssertEqual(kept.text, "Call Mette")
    }

    func testAHandoffClaimHoldsOnlyWhileTheComposerIsExactlyAsTheHandoffLeftIt() throws {
        let handoff = UUID()
        let photo = UUID()
        var composer = ComposerDraft(text: "")
        composer.replace(with: "Photo of lunch")
        let claim = ChatHandoffClaim(handoffID: handoff, composer: composer, attachmentIDs: [])
        func standing(_ draft: ComposerDraft, id: UUID? = nil, _ files: [UUID] = []) -> ChatHandoffClaim.Standing {
            claim.standing(handoffID: id ?? handoff, composer: draft, attachmentIDs: files)
        }
        XCTAssertEqual(standing(composer), .holds)
        XCTAssertEqual(standing(composer, id: UUID()), .none, "another hand-off never inherits it")
        XCTAssertEqual(standing(composer, [photo]), .changed, "a file the hand-off did not bring")

        // An edit, dictation or a replacement from another device changes it, even back to the very same words, and the
        // same words arriving again change nothing.
        var edited = composer
        edited.replace(with: "Photo of lunch")
        XCTAssertEqual(standing(edited), .holds, "writing the same words is not an edit")
        edited.edit("Photo of lunch today", revision: edited.revision)
        XCTAssertEqual(standing(edited), .changed)
        edited.edit("Photo of lunch", revision: edited.revision)
        XCTAssertEqual(standing(edited), .changed, "typed back to the same words is still the owner's")
        var dictated = composer
        dictated.appendDictation("and dinner")
        XCTAssertEqual(standing(dictated), .changed)
        var replaced = composer
        replaced.replace(with: "Call Mette")
        XCTAssertEqual(standing(replaced), .changed)

        // A send consumes the composer, so a later draft with the same words is not the hand-off's.
        var sent = composer
        XCTAssertEqual(sent.consume(), "Photo of lunch")
        sent.replace(with: "Photo of lunch")
        XCTAssertEqual(standing(sent), .changed)
    }

    func testAPlusChoiceJoinsTheComposerOnlyWhileItIsTheHandoffsOwnAndOtherwiseFollowsItsRequestApart() throws {
        let handoff = UUID()
        let requestID = UUID()
        let first = UUID()
        let second = UUID()
        var composer = ComposerDraft(text: "")
        composer.replace(with: "Photo of lunch")
        var choice = ChatPlusChoice.composerBound(claim: ChatHandoffClaim(handoffID: handoff, composer: composer, attachmentIDs: []))

        // A free composer takes the pick, and several results of one pick keep joining it.
        XCTAssertEqual(choice.destination(composer: composer, attachmentIDs: []), .composer)
        choice.didJoinComposer(composer: composer, attachmentIDs: [first])
        XCTAssertEqual(choice.destination(composer: composer, attachmentIDs: [first]), .composer)
        choice.didJoinComposer(composer: composer, attachmentIDs: [first, second])
        XCTAssertEqual(choice.destination(composer: composer, attachmentIDs: [first, second]), .composer)

        // The owner removing one of the picked files, or typing while the picker is open, ends the claim: nothing is
        // attached to what is now their own draft.
        XCTAssertEqual(choice.destination(composer: composer, attachmentIDs: [second]), .apart)
        var typed = composer
        typed.edit("Photo of lunch for Mette", revision: typed.revision)
        XCTAssertEqual(choice.destination(composer: typed, attachmentIDs: [first, second]), .apart)
        var sent = composer
        _ = sent.consume()
        XCTAssertEqual(choice.destination(composer: sent, attachmentIDs: []), .apart, "sent while the picker was open")

        // Once a result went apart the rest of the same pick follows it, even if the composer would have taken it.
        var apart = ChatPlusChoice.composerBound(claim: ChatHandoffClaim(handoffID: handoff, composer: composer, attachmentIDs: []))
        apart.didKeepApart(requestID: requestID)
        XCTAssertEqual(apart.destination(composer: composer, attachmentIDs: []), .apart)
        XCTAssertEqual(apart.apartRequestID, requestID)
        apart.didJoinComposer(composer: composer, attachmentIDs: [first])
        XCTAssertEqual(apart.destination(composer: composer, attachmentIDs: [first]), .apart, "never switches back")

        // A choice made beside another draft is apart from the start, with or without words of its own.
        let withWords = ChatPlusChoice.apart(handoffID: handoff, requestID: requestID)
        XCTAssertEqual(withWords.destination(composer: ComposerDraft(text: ""), attachmentIDs: []), .apart)
        XCTAssertEqual(withWords.apartRequestID, requestID)
        let withoutWords = ChatPlusChoice.apart(handoffID: handoff, requestID: nil)
        XCTAssertEqual(withoutWords.destination(composer: ComposerDraft(text: ""), attachmentIDs: []), .apart)
        XCTAssertNil(withoutWords.apartRequestID)
    }

    func testAPickedFileNeverJoinsAChoiceAConversationOrAnAccountItWasNotOpenedFor() {
        typealias Policy = ChatPickPolicy
        let choice = UUID()
        let newer = UUID()
        func place(
            _ ticket: ChatPickTicket?, choice current: UUID?, session: String? = "7", valid: Bool = true
        ) -> Policy.Placement {
            Policy.placement(ticket: ticket, currentChoice: current, currentSessionID: session, isSessionValid: valid)
        }

        // Still the choice and conversation it was opened for: the usual rules decide, and no notice is needed.
        XCTAssertEqual(place(ChatPickTicket(handoffID: choice, sessionID: "7"), choice: choice), .asOpened)
        XCTAssertEqual(place(ChatPickTicket(handoffID: nil, sessionID: "7"), choice: nil), .asOpened)
        XCTAssertEqual(place(ChatPickTicket(handoffID: choice, sessionID: nil), choice: choice), .asOpened, "a first conversation adopted its id")
        XCTAssertEqual(place(nil, choice: newer), .asOpened, "a meal photo never came through a picker")

        // A newer choice, or none any more, never takes an earlier picker's file: it waits on its own.
        XCTAssertEqual(place(ChatPickTicket(handoffID: choice, sessionID: "7"), choice: newer), .keepOnItsOwn)
        XCTAssertEqual(place(ChatPickTicket(handoffID: choice, sessionID: "7"), choice: nil), .keepOnItsOwn)
        XCTAssertEqual(place(ChatPickTicket(handoffID: nil, sessionID: "7"), choice: newer), .keepOnItsOwn)

        // Another conversation for the same signed-in owner keeps the file apart, for the conversation it was opened in
        // and attached to neither; only a sign-out refuses it, with a way back.
        XCTAssertEqual(
            place(ChatPickTicket(handoffID: choice, sessionID: "7"), choice: choice, session: "8"),
            .keepApartFromConversation(openedIn: "7")
        )
        XCTAssertEqual(
            place(ChatPickTicket(handoffID: nil, sessionID: "7"), choice: nil, session: nil),
            .keepApartFromConversation(openedIn: "7")
        )
        XCTAssertEqual(place(ChatPickTicket(handoffID: choice, sessionID: "7"), choice: choice, session: "8", valid: false), .refuse(.signedOut), "another account is isolated")
        XCTAssertEqual(place(ChatPickTicket(handoffID: choice, sessionID: "7"), choice: choice, valid: false), .refuse(.signedOut))
        XCTAssertEqual(place(nil, choice: nil, valid: false), .refuse(.signedOut), "not even a meal photo is kept after a sign-out")

        // Every word the owner can see for it is plain English that says what happened and what to do.
        let plain = #"\b(409|revision|server|HTTP|API|ticket)\b"#
        let notices: [(Policy.Placement, Bool)] = [
            (.keepOnItsOwn, true), (.keepApartFromConversation(openedIn: "7"), true), (.refuse(.signedOut), false),
        ]
        for (placement, apart) in notices {
            guard let key = placement.copyKey else { XCTFail("\(placement) needs a notice"); continue }
            let text = JarvisChatLocalization.string(key, language: .en)
            XCTAssertNotEqual(text, key.rawValue)
            XCTAssertNil(text.range(of: plain, options: [.regularExpression, .caseInsensitive]), text)
            XCTAssertEqual(text.range(of: "apart", options: .caseInsensitive) != nil, apart, text)
            XCTAssertEqual(text.range(of: "unchanged", options: .caseInsensitive) != nil, apart, text)
            XCTAssertNotNil(text.range(of: "again|add it", options: [.regularExpression, .caseInsensitive]), "says what to do next: \(text)")
        }
        XCTAssertNil(Policy.Placement.asOpened.copyKey)
    }

    func testKeptRequestsBehindTheOneRetrySendsAreCountedInPlainWords() {
        typealias Policy = ChatSteeringContinuationPolicy
        // Retry sends the oldest kept request, so the others are the ones behind it; with a failed request it is the
        // failed one that Retry sends, so every kept request waits behind it.
        XCTAssertEqual(Policy.keptBehindCount(kept: 0, retryIsForKept: false), 0)
        XCTAssertEqual(Policy.keptBehindCount(kept: 1, retryIsForKept: true), 0)
        XCTAssertEqual(Policy.keptBehindCount(kept: 3, retryIsForKept: true), 2)
        XCTAssertEqual(Policy.keptBehindCount(kept: 2, retryIsForKept: false), 2)

        XCTAssertNil(JarvisChatLocalization.keptBehindNotice(count: 0, language: .en))
        let one = JarvisChatLocalization.keptBehindNotice(count: 1, language: .en)
        let many = JarvisChatLocalization.keptBehindNotice(count: 3, language: .en)
        XCTAssertEqual(one?.hasPrefix("One more"), true, one ?? "")
        XCTAssertEqual(many?.hasPrefix("3 more"), true, many ?? "")
        for text in [one, many].compactMap({ $0 }) {
            XCTAssertNotNil(text.range(of: "in order"), text)
            XCTAssertNil(text.range(of: #"\b(409|revision|server|HTTP|API|%)"#, options: [.regularExpression, .caseInsensitive]), text)
        }
    }

    func testOnlyAKeptRequestWithWordsCanBeSentByRetry() {
        typealias Policy = ChatSteeringContinuationPolicy
        XCTAssertTrue(Policy.keptRequestIsSendable(text: "Photo of lunch"))
        XCTAssertFalse(Policy.keptRequestIsSendable(text: ""), "a photo alone is refused by the server: it waits for words")
        XCTAssertFalse(Policy.keptRequestIsSendable(text: " \n"))
    }

    @MainActor
    func testAKeptRequestStaysItsOwnMessageThroughLaterSendsFailuresAndAModelRecreatedOnTheSameSession() throws {
        struct Request: Equatable { let text: String; let attachmentNames: [String] }
        let store = ChatTurnRecoveryStore<Request>(initialEpoch: 1)
        let draft = Request(text: "Call Mette", attachmentNames: ["receipt.jpg"])
        let first = Request(text: "What is on tomorrow?", attachmentNames: [])
        let second = Request(text: "Book the dentist", attachmentNames: [])

        // A hand-off kept while a reply runs is its own request, and a second one is kept behind it, never joined.
        let firstID = try XCTUnwrap(store.keepRequest(first, epoch: 1))
        XCTAssertNotNil(store.keepRequest(second, epoch: 1))
        XCTAssertEqual(store.keptRequests(epoch: 1).map(\.payload), [first, second])
        XCTAssertNil(store.keepRequest(first, id: firstID, epoch: 2), "a stale epoch keeps nothing")
        store.keepRequest(first, id: firstID, epoch: 1)
        XCTAssertEqual(store.keptRequests(epoch: 1).count, 2, "the same request is never kept twice")

        // Sending the owner's draft, its failure, a remembered turn and a pending recovery all leave them alone.
        let sendID = UUID()
        XCTAssertTrue(store.beginPreAckSubmission(id: sendID, epoch: 1, task: Task<Void, Never> {}))
        XCTAssertTrue(store.publishPendingSubmission(sessionID: "12", payload: draft, submissionID: sendID, epoch: 1))
        store.clearPendingSubmission(epoch: 1)
        let retryID = UUID()
        XCTAssertTrue(store.beginPreAckSubmission(id: retryID, epoch: 1, task: Task<Void, Never> {}))
        XCTAssertTrue(store.publishUndispatchedRetry(draft, submissionID: retryID, epoch: 1))
        store.clearUndispatchedRetry(epoch: 1)
        store.remember(ActiveChatTurn(sessionId: "12", messageId: "turn-1"), epoch: 1)
        store.clearRememberedTurn(epoch: 1)
        XCTAssertEqual(store.keptRequests(epoch: 1).map(\.payload), [first, second])

        // A model recreated on the same session (leaving Chat and coming back) activates the same epoch and finds them.
        store.activate(epoch: 1)
        XCTAssertEqual(store.keptRequests(epoch: 1).map(\.payload), [first, second])

        // A pick that reaches a request that is still kept joins it where it stands, in its turn in line.
        XCTAssertTrue(store.updateKeptRequest(id: firstID, epoch: 1) { $0 = Request(text: $0.text, attachmentNames: ["Meal.jpg"]) })
        XCTAssertEqual(
            store.keptRequests(epoch: 1).map(\.payload),
            [Request(text: "What is on tomorrow?", attachmentNames: ["Meal.jpg"]), second]
        )
        XCTAssertFalse(store.updateKeptRequest(id: firstID, epoch: 2) { _ in }, "a stale epoch changes nothing")

        // Retry or Dismiss takes one out exactly once, in order, so it is never sent twice and the other stays. A late
        // pick for a request that already left revives nothing.
        XCTAssertEqual(store.releaseKeptRequest(id: firstID, epoch: 1)?.text, first.text)
        XCTAssertNil(store.releaseKeptRequest(id: firstID, epoch: 1))
        XCTAssertFalse(store.updateKeptRequest(id: firstID, epoch: 1) { $0 = first })
        XCTAssertEqual(store.keptRequests(epoch: 1).map(\.payload), [second])

        // A new account session or sign-out drops them, and a stale model cannot keep or read any.
        store.activate(epoch: 2)
        XCTAssertEqual(store.keptRequests(epoch: 2), [])
        XCTAssertNil(store.keepRequest(first, epoch: 1))
        XCTAssertNotNil(store.keepRequest(first, epoch: 2))
        store.invalidate()
        XCTAssertEqual(store.keptRequests(epoch: 2), [])
        XCTAssertNil(store.keepRequest(second, epoch: 2))
    }

    /// Mail's question that arrives during a reply waits apart, survives a rebuilt screen, and leaves exactly once, so
    /// two screens never send it twice. It never carries into another account.
    @MainActor
    func testARequestWaitingForTheReplyToEndIsTakenOnceAndNeverAcrossAccounts() throws {
        let store = ChatTurnRecoveryStore<String>(initialEpoch: 1)
        store.keepRequest("kept for Retry", epoch: 1)
        let waiting = try XCTUnwrap(store.keepRequest("Summarize", epoch: 1, sendsWhenIdle: true))
        store.keepRequest("Second summary", epoch: 1, sendsWhenIdle: true)
        XCTAssertTrue(store.updateKeptRequest(id: waiting, epoch: 1) { $0 += " this email" })
        store.activate(epoch: 1)
        XCTAssertNil(store.takeWaitingRequest(epoch: 2))
        XCTAssertEqual(store.takeWaitingRequest(epoch: 1), "Summarize this email")
        XCTAssertEqual(store.takeWaitingRequest(epoch: 1), "Second summary")
        XCTAssertNil(store.takeWaitingRequest(epoch: 1), "a request only Retry sends is never taken")
        XCTAssertEqual(store.keptRequests(epoch: 1).map(\.payload), ["kept for Retry"])

        store.keepRequest("Summarize", epoch: 1, sendsWhenIdle: true)
        store.activate(epoch: 2)
        XCTAssertNil(store.takeWaitingRequest(epoch: 2), "another account session starts empty")
    }

    /// A search that stopped early goes on where it left off, and only for the account that made it.
    @MainActor
    func testVoiceOnlyHistoryAlreadyReadIsSkippedByTheNextSearch() {
        let span = ChatVoiceOnlyHistory(newest: 900, cursor: "200")
        XCTAssertEqual(span.resume(before: "950"), "950", "newer rows are read first")
        XCTAssertEqual(span.resume(before: "850"), "200")
        XCTAssertEqual(span.resume(before: "200"), "200")
        XCTAssertEqual(span.resume(before: "150"), "150")

        let store = ChatTurnRecoveryStore<String>(initialEpoch: 1)
        store.setVoiceOnlyHistory(span, epoch: 1)
        XCTAssertEqual(store.voiceOnlyHistory(epoch: 1), span)
        store.activate(epoch: 2)
        XCTAssertNil(store.voiceOnlyHistory(epoch: 2))
        store.setVoiceOnlyHistory(span, epoch: 1)
        XCTAssertNil(store.voiceOnlyHistory(epoch: 2))
    }

    /// A rebuilt screen keeps the conversation the account session was using, and another account never gets it.
    @MainActor
    func testTheKnownConversationSurvivesARebuiltScreenButNeverAnotherAccount() {
        let store = ChatTurnRecoveryStore<String>(initialEpoch: 1)
        XCTAssertNil(store.chatSessionID(epoch: 1), "nothing known is not an empty conversation")
        store.setChatSessionID("7", epoch: 1)
        store.activate(epoch: 1)
        XCTAssertEqual(store.chatSessionID(epoch: 1), "7")
        store.setChatSessionID("8", epoch: 2)
        XCTAssertEqual(store.chatSessionID(epoch: 1), "7", "a stale or future epoch writes nothing")
        store.activate(epoch: 2)
        XCTAssertNil(store.chatSessionID(epoch: 2))
        store.setChatSessionID("9", epoch: 1)
        XCTAssertNil(store.chatSessionID(epoch: 2), "a screen of the earlier account writes nothing")
        store.setChatSessionID("9", epoch: 2)
        store.invalidate()
        XCTAssertNil(store.chatSessionID(epoch: 2))
    }

    /// While a lost reply may still be running, a waiting request stays kept and can still be cancelled. Settling it
    /// tells every screen, and nothing of it carries into another account.
    @MainActor
    func testAnUnsettledReplyHoldsOnlyTheWaitingRequestUntilItIsSettled() throws {
        let store = ChatTurnRecoveryStore<String>(initialEpoch: 1)
        let reply = ActiveChatTurn(sessionId: "7", messageId: "41")
        let cancelled = try XCTUnwrap(store.keepRequest("cancel me", epoch: 1, sendsWhenIdle: true))
        store.keepRequest("Summarize", epoch: 1, sendsWhenIdle: true)
        let retried = try XCTUnwrap(store.keepRequest("kept for Retry", epoch: 1))
        var changes = 0
        let observer = store.observeStateChanges { changes += 1 }
        defer { _ = observer }
        store.setUnsettledReply(reply, epoch: 1)
        XCTAssertNil(store.takeWaitingRequest(epoch: 1))
        XCTAssertEqual(store.releaseKeptRequest(id: cancelled, epoch: 1), "cancel me")
        XCTAssertEqual(store.releaseKeptRequest(id: retried, epoch: 1), "kept for Retry")
        store.setUnsettledReply(nil, epoch: 2)
        XCTAssertEqual(store.unsettledReply(epoch: 1), reply, "a stale screen settles nothing")
        let before = changes
        store.setUnsettledReply(nil, epoch: 1)
        XCTAssertEqual(changes, before + 1)
        XCTAssertEqual(store.takeWaitingRequest(epoch: 1), "Summarize")

        store.setUnsettledReply(reply, epoch: 1)
        store.activate(epoch: 2)
        XCTAssertNil(store.unsettledReply(epoch: 2))
        store.setUnsettledReply(reply, epoch: 2)
        store.invalidate()
        XCTAssertNil(store.unsettledReply(epoch: 2))
    }

    @MainActor
    func testAnUncertainPressIsKeptWholeInOneStepAndASecondResolverKeepsNothing() throws {
        struct Request: Equatable {
            let sessionID: String
            let text: String
            let attachmentNames: [String]
            let press: ChatHeldPress
        }
        let store = ChatTurnRecoveryStore<Request>(initialEpoch: 1)
        let press = ChatHeldPress.begin().posted(.init(kind: .turn, sessionID: "12"))
        let lost = Request(sessionID: "12", text: "Yes, book it", attachmentNames: ["receipt.jpg"], press: press)

        XCTAssertNil(store.keepPendingSubmissionApart(lost, epoch: 1), "nothing is unconfirmed, so nothing is kept")
        let sendID = UUID()
        XCTAssertTrue(store.beginPreAckSubmission(id: sendID, epoch: 1, task: Task<Void, Never> {}))
        XCTAssertTrue(store.publishPendingSubmission(sessionID: "12", payload: lost, submissionID: sendID, epoch: 1))
        XCTAssertNil(store.keepPendingSubmissionApart(lost, epoch: 2), "a model of another account session keeps nothing")
        XCTAssertTrue(store.hasPendingSubmissionRecovery(epoch: 1), "and takes nothing")

        // The first resolver moves it in one step; a second one, such as a rebuilt model, finds the slot empty.
        let keptID = try XCTUnwrap(store.keepPendingSubmissionApart(lost, epoch: 1))
        XCTAssertNil(store.keepPendingSubmissionApart(lost, epoch: 1), "one lost request is never kept twice")
        XCTAssertFalse(store.hasPendingSubmissionRecovery(epoch: 1))
        XCTAssertNil(store.pendingSubmission(epoch: 1))

        // A screen and model rebuilt on the same account session read the same request, with its own press, conversation,
        // files and words as they were. A deliberate identical send is a new press and never this one.
        store.activate(epoch: 1)
        let kept = try XCTUnwrap(store.keptRequests(epoch: 1).first)
        XCTAssertEqual(kept.id, keptID)
        XCTAssertEqual(kept.payload, lost)
        XCTAssertNotEqual(ChatHeldPress.begin().id, kept.payload.press.id)
        XCTAssertEqual(store.releaseKeptRequest(id: keptID, epoch: 1)?.text, "Yes, book it")
        XCTAssertNil(store.releaseKeptRequest(id: keptID, epoch: 1), "released once")

        // A sign-out or another account drops what was kept and refuses any late keeper.
        let lateID = UUID()
        XCTAssertTrue(store.beginPreAckSubmission(id: lateID, epoch: 1, task: Task<Void, Never> {}))
        XCTAssertTrue(store.publishPendingSubmission(sessionID: "12", payload: lost, submissionID: lateID, epoch: 1))
        XCTAssertNotNil(store.keepPendingSubmissionApart(lost, epoch: 1))
        store.invalidate()
        XCTAssertNil(store.keepPendingSubmissionApart(lost, epoch: 1))
        XCTAssertTrue(store.keptRequests(epoch: 1).isEmpty)
    }

    func testOnlyAFailedRequestThatTheComposerDoesNotHoldIsKeptWhenANewTurnStarts() {
        typealias Policy = ChatSteeringContinuationPolicy
        // A failed hand-off beside the owner's draft lives only in Retry: sending the draft must not cost it.
        XCTAssertEqual(Policy.failedRequestFate(restoredIntoComposer: false), .keepApart)
        // A failed request that went back into the composer is the owner's text again; the new turn replaces it.
        XCTAssertEqual(Policy.failedRequestFate(restoredIntoComposer: true), .replaceWithNewTurn)
    }

    func testAFailedFollowUpGoesBackInTheComposerOnlyWhileItIsFreeAndNeverJoinsAnything() {
        typealias Policy = ChatSteeringContinuationPolicy
        XCTAssertEqual(Policy.failedFollowUpPlacement(composerText: "", hasPendingAttachments: false), .backInComposer)
        XCTAssertEqual(Policy.failedFollowUpPlacement(composerText: " \n ", hasPendingAttachments: false), .backInComposer)
        // A newer draft is not touched, and neither are its files, even when it has no words.
        XCTAssertEqual(Policy.failedFollowUpPlacement(composerText: "Newer draft", hasPendingAttachments: false), .keptApart)
        XCTAssertEqual(Policy.failedFollowUpPlacement(composerText: "", hasPendingAttachments: true), .keptApart)
        XCTAssertEqual(Policy.failedFollowUpPlacement(composerText: "Newer draft", hasPendingAttachments: true), .keptApart)
    }

    func testOnlyASteerThatMayHaveReachedTheHandlerIsCheckedAgainstTheConversation() {
        typealias Policy = ChatSteeringContinuationPolicy
        // Never posted: nothing left the phone.
        XCTAssertEqual(Policy.steerPostFate(after: JarvisClientError.networkFailure, posted: false), .notStored)
        // The handler stores the message first, so these can all follow a stored message.
        let ambiguous: [any Error] = [
            JarvisClientError.networkFailure, JarvisClientError.timedOut, JarvisClientError.serviceUnavailable,
            JarvisClientError.responseDecodingFailure, JarvisClientError.httpStatus(500), JarvisClientError.httpStatus(502),
            JarvisClientError.httpStatus(408), JarvisChatClientError.invalidResponse, JarvisChatClientError.streamEnded,
            CancellationError(),
        ]
        for error in ambiguous {
            XCTAssertEqual(Policy.steerPostFate(after: error, posted: true), .mayHaveBeenStored, "\(error)")
        }
        // Refused before anything was stored.
        let refused: [any Error] = [
            JarvisClientError.httpStatus(404), JarvisClientError.httpStatus(400), JarvisClientError.httpStatus(409),
            JarvisClientError.rateLimited(retryAfter: nil), JarvisClientError.notOwner, JarvisClientError.invalidRequest,
            JarvisChatClientError.invalidTextLength,
        ]
        for error in refused {
            XCTAssertEqual(Policy.steerPostFate(after: error, posted: true), .notStored, "\(error)")
        }
    }

    func testALostSteerAnswerIsNeverSettledAsDeliveredByMatchingWordsAlone() throws {
        let text = "Make it Friday"
        func row(_ id: String, role: String, sessionID: String = "7", text: String, attachmentCount: Int = 0) -> [String: Any] {
            [
                "id": id, "sessionId": sessionID, "channel": "chat", "language": "en", "role": role, "text": text,
                "at": "2026-11-22T12:00:00Z", "interrupted": false, "toolCalls": [],
                "attachments": (0..<attachmentCount).map {
                    ["id": "file-\($0)", "name": "f.png", "contentType": "image/png", "size": 4] as [String: Any]
                },
            ]
        }
        func outcome(
            _ rows: [[String: Any]], text: String = "Make it Friday", session: String = "7", prior: Set<String> = ["10"],
            truncated: Bool = false
        ) throws -> ChatSteerEvidencePolicy.Outcome {
            var body: [String: Any] = ["messages": rows]
            if truncated { body["nextCursor"] = "older" }
            let page = try JSONDecoder().decode(ChatHistoryPage.self, from: JSONSerialization.data(withJSONObject: body))
            return ChatSteerEvidencePolicy.outcome(
                history: page, sessionID: session, text: text, runningTurnMessageID: "10", priorMessageIDs: prior
            )
        }
        let running = row("10", role: "dan", text: "Book the table")

        // The history has no identity of the Steer that was posted, so the same words are a possible delivery and never
        // proof, whatever the phone sent: the text stays recoverable.
        XCTAssertEqual(try outcome([running, row("12", role: "dan", text: text)]), .sameWordsFound)
        XCTAssertEqual(try outcome([running, row("12", role: "dan", text: " Make it Friday \n")]), .sameWordsFound)
        // The same words from another device while this phone's Steer was never stored look exactly like the case above,
        // and so do two identical messages, one from each device.
        XCTAssertEqual(
            try outcome([running, row("12", role: "dan", text: text), row("13", role: "dan", text: text)]),
            .sameWordsFound
        )
        // An intentional repeat after an earlier identical message that this phone already had: the new one is possible.
        XCTAssertEqual(
            try outcome([running, row("11", role: "dan", text: text), row("13", role: "dan", text: text)], prior: ["10", "11"]),
            .sameWordsFound
        )
        // Nothing newer than the reply, in a history that reaches it: it was never stored.
        XCTAssertEqual(try outcome([running]), .notStored)
        // The same words from before are not evidence at all, whether this phone had loaded them or not.
        XCTAssertEqual(try outcome([row("8", role: "dan", text: text), running], prior: []), .notStored)
        XCTAssertEqual(try outcome([running, row("11", role: "dan", text: text)], prior: ["10", "11"]), .notStored)
        // Other words, another conversation, Jarvis's own words or the same words with a file are someone else's.
        XCTAssertEqual(try outcome([running, row("12", role: "dan", text: "Make it Saturday")]), .notStored)
        XCTAssertEqual(try outcome([running, row("12", role: "dan", sessionID: "9", text: text)]), .notStored)
        XCTAssertEqual(try outcome([running, row("12", role: "jarvis", text: text)]), .notStored)
        XCTAssertEqual(try outcome([running, row("12", role: "dan", text: text, attachmentCount: 1)]), .notStored)
        // A page that does not reach back to the reply cannot prove absence, and nothing is sent from a guess.
        XCTAssertEqual(try outcome([row("30", role: "dan", text: "Later")], prior: [], truncated: true), .unconfirmed)
        XCTAssertEqual(
            try outcome([row("30", role: "dan", text: "Later"), row("12", role: "dan", text: text)], prior: [], truncated: true),
            .sameWordsFound
        )
        XCTAssertEqual(
            ChatSteerEvidencePolicy.outcome(
                history: nil, sessionID: "7", text: text, runningTurnMessageID: "10", priorMessageIDs: ["10"]
            ),
            .unconfirmed
        )
    }

    func testAPossibleOrUnconfirmedSteerNeverDiscardsTheTextAndAlwaysSaysWhereItWent() {
        typealias Outcome = ChatSteerEvidencePolicy.Outcome
        // Nothing stored: the failure itself is the notice.
        XCTAssertNil(Outcome.notStored.copyKey(placement: .backInComposer))
        XCTAssertNil(Outcome.notStored.copyKey(placement: .keptApart))
        // Same words or no proof: a notice for both places, and neither says the text was sent.
        XCTAssertEqual(Outcome.sameWordsFound.copyKey(placement: .backInComposer), .steerSameWords)
        XCTAssertEqual(Outcome.sameWordsFound.copyKey(placement: .keptApart), .steerSameWordsApart)
        XCTAssertEqual(Outcome.unconfirmed.copyKey(placement: .backInComposer), .steerUnconfirmed)
        XCTAssertEqual(Outcome.unconfirmed.copyKey(placement: .keptApart), .steerUnconfirmedApart)
        // The place follows the owner's composer, so a newer draft or file keeps the Steer apart.
        let placement = ChatSteeringContinuationPolicy.failedFollowUpPlacement(composerText: "", hasPendingAttachments: true)
        XCTAssertEqual(Outcome.sameWordsFound.copyKey(placement: placement), .steerSameWordsApart)
    }

    func testBothDelayedReplaysNeedTheSameTypedBusyConfirmationAndRetryOtherwiseWaitsForTheReplyToEnd() {
        let refusingTurn = ActiveChatTurn(sessionId: "12", messageId: "windows-turn")
        let otherSessionTurn = ActiveChatTurn(sessionId: "99", messageId: "windows-turn")
        let submissionID = UUID()
        let confirmed = ChatSteeringContinuationPolicy.ConfirmedBusyCollision(
            sessionID: "12", submissionID: submissionID, idempotencyKey: submissionID
        )

        // The same evidence feeds both delayed replays: the automatic queue and the owner's explicit Retry.
        func autoQueue(_ evidence: ChatSteeringContinuationPolicy.ConfirmedBusyCollision?) -> ChatSteeringContinuationPolicy.RefusedTurnOutcome {
            ChatSteeringContinuationPolicy.refusedTurnOutcome(
                refusedSessionID: "12", refusedSubmissionID: submissionID, confirmedBusy: evidence,
                currentSessionID: "12", runningTurn: refusingTurn, isSessionValid: true,
                hasAttachments: false, hasVisualFrame: false, alreadyQueuedAfterRefusal: false
            )
        }
        func refusal(
            _ evidence: ChatSteeringContinuationPolicy.ConfirmedBusyCollision? = confirmed, session: String? = "12",
            submission: UUID? = submissionID, turn: ActiveChatTurn? = refusingTurn, queued: Bool = false
        ) -> ChatSteeringContinuationPolicy.BusyRefusal? {
            ChatSteeringContinuationPolicy.busyRefusal(
                confirmedBusy: evidence, refusedSessionID: session, refusedSubmissionID: submission,
                runningTurn: turn, alreadyQueuedAfterRefusal: queued
            )
        }
        func availability(
            _ refusal: ChatSteeringContinuationPolicy.BusyRefusal?, running: Bool = true, current: String? = "12",
            turn: ActiveChatTurn? = refusingTurn, valid: Bool = true
        ) -> ChatSteeringContinuationPolicy.RetryAvailability {
            ChatSteeringContinuationPolicy.retryAvailability(
                replyRunning: running, refusal: refusal, currentSessionID: current, runningTurn: turn, isSessionValid: valid
            )
        }

        // Typed busy for this exact session and submission, under the shared key, opens both replays, and the busy
        // refusal remembers the key the delayed replay has to send.
        XCTAssertEqual(autoQueue(confirmed), .queueAsNextTurn)
        let busy = refusal()
        XCTAssertEqual(busy, .init(sessionID: "12", runningTurnMessageID: "windows-turn", idempotencyKey: submissionID, alreadyQueued: false))
        XCTAssertEqual(availability(busy), .behindRunningReply)

        // A lookup that found the reply proves no rejection. Without typed confirmation, and for confirmation about
        // another session, another submission or without this submission's shared key, neither replay opens and
        // Retry waits until the reply has ended, with the request kept whole.
        let unconfirmed: [ChatSteeringContinuationPolicy.ConfirmedBusyCollision?] = [
            nil,
            .init(sessionID: "99", submissionID: submissionID, idempotencyKey: submissionID),
            .init(sessionID: "12", submissionID: UUID(), idempotencyKey: submissionID),
            .init(sessionID: "12", submissionID: submissionID, idempotencyKey: UUID())
        ]
        for evidence in unconfirmed {
            XCTAssertEqual(autoQueue(evidence), .keepRecoverable)
            XCTAssertNil(refusal(evidence))
            XCTAssertEqual(availability(refusal(evidence)), .afterReplyEnds)
        }
        // Without the submission identity or the refused session the confirmation cannot be matched.
        XCTAssertNil(refusal(submission: nil))
        XCTAssertNil(refusal(session: nil))
        // A running reply of no conversation, or of another one, is not the reply this request waits behind.
        XCTAssertNil(refusal(turn: nil))
        XCTAssertNil(refusal(turn: otherSessionTurn))

        // Manual Retry once the reply has completed, whatever the refusal remembered: sent at once, never waiting.
        XCTAssertEqual(availability(nil, running: false), .now)
        XCTAssertEqual(availability(busy, running: false), .now)

        // Once only: a request that waited and was refused again goes back to the owner.
        XCTAssertEqual(availability(refusal(queued: true)), .afterReplyEnds)
        // Only the very reply the refusal was shown with, in the same conversation, for a valid account.
        XCTAssertEqual(availability(busy, turn: ActiveChatTurn(sessionId: "12", messageId: "later-turn")), .afterReplyEnds)
        XCTAssertEqual(availability(busy, turn: otherSessionTurn), .afterReplyEnds)
        XCTAssertEqual(availability(busy, turn: nil), .afterReplyEnds)
        XCTAssertEqual(availability(busy, current: "99"), .afterReplyEnds)
        XCTAssertEqual(availability(busy, current: nil), .afterReplyEnds)
        XCTAssertEqual(availability(busy, valid: false), .afterReplyEnds)
    }

    func testALiveFrameIsTakenAgainFromTheSameShareOrTheRequestStaysWhole() {
        func carried(_ carried: VoiceScreenSource?, fresh: VoiceScreenSource?) -> ChatSteeringContinuationPolicy.CarriedFrame {
            ChatSteeringContinuationPolicy.carriedFrame(carried: carried, fresh: fresh)
        }
        // A request without a frame never gains one from whatever is shared now.
        XCTAssertEqual(carried(nil, fresh: nil), .notCarried)
        XCTAssertEqual(carried(nil, fresh: .screen), .notCarried)
        // The stored picture is never sent again: the same share gives a new frame, and no share keeps the request.
        XCTAssertEqual(carried(.screen, fresh: .screen), .refreshed)
        XCTAssertEqual(carried(.screen, fresh: nil), .unavailable)
        XCTAssertEqual(carried(.screen, fresh: .camera), .unavailable)
    }

    func testAFrameFromOneShareIsNeverRefreshedFromAnotherShareAndASurvivingShareKeepsItsIDAcrossARebuild() {
        var share = ScreenShareSession()
        XCTAssertNil(share.shareID)
        XCTAssertTrue(share.requestStart(extensionInstalled: true))
        share.observe(isSharing: true, shareID: "broadcast-A")
        XCTAssertEqual(share.state, .live)
        XCTAssertEqual(share.shareID, "broadcast-A")
        share.observe(isSharing: true, shareID: "broadcast-A")
        XCTAssertEqual(share.shareID, "broadcast-A", "a heartbeat is not a new share")
        share.observe(isSharing: true, shareID: nil)
        XCTAssertEqual(share.shareID, "broadcast-A", "an unreadable id never replaces the known one")

        // A screen rebuilt while the broadcast lives starts again from nothing and reads the same broadcast: same share.
        var rebuilt = ScreenShareSession()
        rebuilt.observe(isSharing: true, shareID: "broadcast-A")
        XCTAssertEqual(rebuilt.shareID, share.shareID, "the id is the broadcast's, not the screen's")

        // A broadcast that ended and a new one began between two observations is another share, even without a stop.
        share.observe(isSharing: true, shareID: "broadcast-B")
        XCTAssertEqual(share.shareID, "broadcast-B")
        share.requestStop()
        XCTAssertNil(share.shareID, "no share is live")
        share.observe(isSharing: false)
        XCTAssertTrue(share.requestStart(extensionInstalled: true))
        share.observe(isSharing: true, shareID: "broadcast-C")
        XCTAssertEqual(share.shareID, "broadcast-C", "a later share is another share")
        share.observe(isSharing: false)
        XCTAssertNil(share.shareID)

        func taken(carriedShare: String?, freshShare: String?) -> ChatSteeringContinuationPolicy.CarriedFrame {
            ChatSteeringContinuationPolicy.carriedFrame(
                carried: .screen, fresh: .screen, carriedShare: carriedShare, freshShare: freshShare
            )
        }
        XCTAssertEqual(taken(carriedShare: "broadcast-A", freshShare: "broadcast-A"), .refreshed)
        XCTAssertEqual(taken(carriedShare: "broadcast-A", freshShare: "broadcast-C"), .unavailable, "the request stays whole")
        XCTAssertEqual(taken(carriedShare: "broadcast-A", freshShare: nil), .unavailable)
        XCTAssertEqual(taken(carriedShare: nil, freshShare: "broadcast-C"), .unavailable, "a frame no share owns is not matched to a share")
        XCTAssertEqual(taken(carriedShare: nil, freshShare: nil), .refreshed, "two frames that name no share keep the plain rule")
    }

    func testAStopMadeByACallIsNotRevivedByItsLateHeartbeat() {
        var share = ScreenShareSession()
        share.observe(isSharing: true, shareID: "broadcast-A")
        share.adoptStop(of: nil)
        share.adoptStop(of: "broadcast-earlier")
        XCTAssertEqual(share.shareID, "broadcast-A", "another broadcast's stop changes nothing")
        share.adoptStop(of: "broadcast-A")
        XCTAssertNil(share.shareID)
        share.observe(isSharing: true, shareID: "broadcast-A")
        XCTAssertNil(share.shareID, "the extension has not read the stop yet")

        // A screen built after the call ended meets the same late heartbeat.
        var rebuilt = ScreenShareSession()
        rebuilt.observe(isSharing: true, shareID: "broadcast-A")
        rebuilt.adoptStop(of: "broadcast-A")
        XCTAssertNil(rebuilt.shareID)

        share.observe(isSharing: false)
        share.observe(isSharing: true, shareID: "broadcast-B")
        share.adoptStop(of: "broadcast-A")
        XCTAssertEqual(share.shareID, "broadcast-B", "a later share is not stopped")
    }

    func testOnlyTheTurnThisDeviceSawAcceptedIsOwnAndTheRecordFollowsTheEpoch() {
        var ledger = ChatTurnRecoveryLedger<String>(initialEpoch: 1)
        XCTAssertFalse(ledger.isOwnedTurn(messageID: "windows-turn", epoch: 1))
        ledger.recordOwnedTurn(messageID: "iphone-turn", epoch: 1)
        XCTAssertTrue(ledger.isOwnedTurn(messageID: "iphone-turn", epoch: 1))
        // A turn found by lookup, or any other id, is never own, and neither is a stale epoch's record.
        XCTAssertFalse(ledger.isOwnedTurn(messageID: "windows-turn", epoch: 1))
        XCTAssertFalse(ledger.isOwnedTurn(messageID: "iphone-turn", epoch: 2))
        ledger.recordOwnedTurn(messageID: "late-turn", epoch: 2)
        XCTAssertFalse(ledger.isOwnedTurn(messageID: "late-turn", epoch: 2))
        // Sign-out, an account change or a new epoch forgets which turns were this device's.
        ledger.invalidate()
        XCTAssertFalse(ledger.isOwnedTurn(messageID: "iphone-turn", epoch: 1))
        XCTAssertTrue(ledger.activate(epoch: 2))
        ledger.recordOwnedTurn(messageID: "next-turn", epoch: 2)
        XCTAssertTrue(ledger.activate(epoch: 3))
        XCTAssertFalse(ledger.isOwnedTurn(messageID: "next-turn", epoch: 3))
    }

    @MainActor
    func testQueuedWholeRequestStartsOnceAndNeverBlocksALaterCorrection() async throws {
        let fixture = BusyConversationFixture()
        let windowsTurn = fixture.beginTurn("windows-turn")
        let request = try XCTUnwrap(fixture.enqueue("request", intent: .newTurnAfterRunningTurn))

        // A correction typed while the request waits reaches the running turn at once.
        let firstCorrection = try XCTUnwrap(fixture.enqueue("correction 1", intent: .steerRunningTurn))
        guard await finishes("the first correction", { await firstCorrection.value }) else { return }
        XCTAssertEqual(fixture.posted, ["correction 1"])
        XCTAssertTrue(fixture.started.isEmpty)

        // The request starts its own turn only after the running one ends, and it is never posted as a steer.
        windowsTurn.ends.release()
        guard await finishes("the queued request starting", { await fixture.acceptance["request"]?.waitUntilEntered() }) else { return }
        XCTAssertEqual(fixture.started, ["request"])
        XCTAssertEqual(fixture.posted, ["correction 1"])

        // Not accepted yet: a correction still reaches the request's turn instead of waiting for the whole answer.
        let secondCorrection = try XCTUnwrap(fixture.enqueue("correction 2", intent: .steerRunningTurn))
        guard await finishes("the second correction", { await secondCorrection.value }) else { return }
        XCTAssertEqual(fixture.posted, ["correction 1", "correction 2"])

        // Acceptance frees the line while the answer is still running.
        fixture.acceptance["request"]?.release()
        guard await finishes("the request being accepted", { await request.value }) else { return }
        XCTAssertEqual(fixture.queue.activeTaskCount, 0)
        let requestTurn = try XCTUnwrap(fixture.current)
        XCTAssertEqual(requestTurn.id, "request")

        // A second whole request waits for that turn and then starts exactly once.
        let nextRequest = try XCTUnwrap(fixture.enqueue("request 2", intent: .newTurnAfterRunningTurn))
        requestTurn.ends.release()
        guard await finishes("the second request starting", { await fixture.acceptance["request 2"]?.waitUntilEntered() }) else { return }
        XCTAssertEqual(fixture.started, ["request", "request 2"])
        fixture.acceptance["request 2"]?.release()
        guard await finishes("the second request being accepted", { await nextRequest.value }) else { return }
        XCTAssertEqual(fixture.posted, ["correction 1", "correction 2"])
        XCTAssertTrue(fixture.restored.isEmpty)

        let lastTurn = try XCTUnwrap(fixture.current)
        lastTurn.ends.release()
        _ = await finishes("the last turn ending", { await lastTurn.task?.value })
    }

    /// A Retry that waits behind the reply that refused it. The line is the same one every queued request uses, so a
    /// request that stayed whole with the owner never starts, and one that starts does so once with a new frame.
    @MainActor
    func testARetryWaitingBehindTheRefusingReplyStartsOnceWithAFreshFrameOrStaysWholeWhenTheShareEnded() async throws {
        let fixture = BusyConversationFixture()
        let windowsTurn = fixture.beginTurn("windows-turn")
        fixture.liveFrameSource = .screen
        let retry = try XCTUnwrap(fixture.enqueue("retry", intent: .newTurnAfterRunningTurn, carriedFrame: .screen))
        // Waiting posts nothing: the request is never steered into the reply that refused it.
        XCTAssertTrue(fixture.posted.isEmpty)
        XCTAssertTrue(fixture.started.isEmpty)

        windowsTurn.ends.release()
        guard await finishes("the retry starting", { await fixture.acceptance["retry"]?.waitUntilEntered() }) else { return }
        XCTAssertEqual(fixture.started, ["retry"])
        XCTAssertEqual(fixture.startedWithNewFrame, ["retry"])
        XCTAssertTrue(fixture.posted.isEmpty)
        fixture.acceptance["retry"]?.release()
        guard await finishes("the retry being accepted", { await retry.value }) else { return }

        // The share ends while a second Retry waits: it neither sends the old picture nor drops it, and the whole
        // request goes back to the owner instead of starting without it.
        let runningTurn = try XCTUnwrap(fixture.current)
        let lost = try XCTUnwrap(fixture.enqueue("retry 2", intent: .newTurnAfterRunningTurn, carriedFrame: .screen))
        fixture.liveFrameSource = nil
        runningTurn.ends.release()
        guard await finishes("the retry giving the request back", { await lost.value }) else { return }
        XCTAssertEqual(fixture.started, ["retry"])
        XCTAssertEqual(fixture.startedWithNewFrame, ["retry"])
        XCTAssertEqual(fixture.restored, ["retry 2"])
        XCTAssertTrue(fixture.posted.isEmpty)
    }

    @MainActor
    func testQueuedRequestsWaitForEarlierWorkAndSignOutCancelsBothKinds() async throws {
        final class Log { var items: [String] = [] }
        let queue = ChatSteeringQueueCoordinator()
        let log = Log()
        let hold = WarmOpenGate()
        let steerA = try XCTUnwrap(queue.enqueue(kind: .steer) { previous in
            await previous?.value
            await hold.enterAndWaitForRelease()
            log.items.append("correction A")
        })
        let request1 = try XCTUnwrap(queue.enqueue(kind: .queuedRequest) { previous in
            await previous?.value
            log.items.append("request 1")
        })
        let steerB = try XCTUnwrap(queue.enqueue(kind: .steer) { previous in
            await previous?.value
            log.items.append("correction B")
        })
        let request2 = try XCTUnwrap(queue.enqueue(kind: .queuedRequest) { previous in
            await previous?.value
            log.items.append("request 2")
        })
        guard await finishes("the first correction entering", { await hold.waitUntilEntered() }) else { return }
        XCTAssertTrue(log.items.isEmpty)
        hold.release()
        for (name, task) in [("correction A", steerA), ("request 1", request1), ("correction B", steerB), ("request 2", request2)] {
            guard await finishes("\(name) in line", { await task.value }) else { return }
        }
        // Both kinds wait for earlier corrections. A request also waits for earlier requests. Corrections wait for
        // corrections only.
        XCTAssertEqual(log.items.first, "correction A")
        XCTAssertEqual(log.items.last, "request 2")
        XCTAssertEqual(Set(log.items), ["correction A", "request 1", "correction B", "request 2"])
        XCTAssertEqual(queue.activeTaskCount, 0)

        // Sign-out or an account change cancels a waiting request and a waiting correction, and queues nothing more.
        let cancelled = Log()
        let requestGate = WarmOpenGate()
        let steerGate = WarmOpenGate()
        let waitingRequest = try XCTUnwrap(queue.enqueue(kind: .queuedRequest) { _ in
            await requestGate.enterAndWaitForRelease()
            cancelled.items.append("request cancelled: \(Task.isCancelled)")
        })
        let waitingSteer = try XCTUnwrap(queue.enqueue(kind: .steer) { _ in
            await steerGate.enterAndWaitForRelease()
            cancelled.items.append("correction cancelled: \(Task.isCancelled)")
        })
        guard await finishes("the waiting request entering", { await requestGate.waitUntilEntered() }) else { return }
        guard await finishes("the waiting correction entering", { await steerGate.waitUntilEntered() }) else { return }
        queue.invalidate()
        requestGate.release()
        steerGate.release()
        guard await finishes("the waiting request ending", { await waitingRequest.value }) else { return }
        guard await finishes("the waiting correction ending", { await waitingSteer.value }) else { return }
        XCTAssertEqual(
            Set(cancelled.items), ["request cancelled: true", "correction cancelled: true"]
        )
        XCTAssertNil(queue.enqueue(kind: .queuedRequest) { _ in XCTFail("Must not run after invalidation") })
        XCTAssertNil(queue.enqueue(kind: .steer) { _ in XCTFail("Must not run after invalidation") })
    }

    /// The model's follow-up chain with the real policy and queue: a running turn, corrections typed to it, and whole
    /// requests that wait for it. Turns end and are accepted only when the test releases them.
    @MainActor
    private final class BusyConversationFixture {
        final class Turn {
            let id: String
            let ends = WarmOpenGate()
            var task: Task<Void, Never>?
            init(id: String) { self.id = id }
        }

        let queue = ChatSteeringQueueCoordinator()
        var current: Turn?
        var posted: [String] = []
        var started: [String] = []
        var startedWithNewFrame: [String] = []
        var restored: [String] = []
        var acceptance: [String: WarmOpenGate] = [:]
        /// The share a new frame can be taken from right now, or nil when nothing is shared.
        var liveFrameSource: VoiceScreenSource?

        @discardableResult
        func beginTurn(_ id: String) -> Turn {
            let turn = Turn(id: id)
            turn.task = Task { @MainActor [weak self, turn] in
                await turn.ends.enterAndWaitForRelease()
                if self?.current === turn { self?.current = nil }
            }
            current = turn
            return turn
        }

        func enqueue(
            _ name: String,
            intent: ChatSteeringContinuationPolicy.FollowUpIntent,
            carriedFrame: VoiceScreenSource? = nil
        ) -> Task<Void, Never>? {
            let observed = current
            let accepted = WarmOpenGate()
            acceptance[name] = accepted
            return queue.enqueue(kind: intent.queueKind) { [self] previous in
                await previous?.value
                guard ChatSteeringContinuationPolicy.canContinue(taskCancelled: Task.isCancelled, isSessionValid: true) else {
                    return
                }
                if ChatSteeringContinuationPolicy.shouldPostSteer(
                    intent: intent, visibleTurnMessageID: observed?.id, activeTurnMessageID: current?.id
                ) {
                    posted.append(name)
                    return
                }
                await observed?.task?.value
                if ChatSteeringContinuationPolicy.shouldRestartAsNextTurn(
                    taskCancelled: Task.isCancelled,
                    isSessionValid: true,
                    currentSessionID: "12",
                    expectedSessionID: "12",
                    isSending: current != nil,
                    hasActiveSharedPreAckSubmission: false
                ) {
                    let frame = ChatSteeringContinuationPolicy.carriedFrame(carried: carriedFrame, fresh: liveFrameSource)
                    if frame == .unavailable {
                        restored.append(name)
                        return
                    }
                    started.append(name)
                    if frame == .refreshed { startedWithNewFrame.append(name) }
                    let turn = beginTurn(name)
                    if intent == .newTurnAfterRunningTurn {
                        await accepted.enterAndWaitForRelease()
                    } else {
                        await turn.task?.value
                    }
                    return
                }
                restored.append(name)
            }
        }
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
        XCTAssertEqual(pendingOwnerResult, .sameWordsFound(userMessageID: "42"))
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
        XCTAssertEqual(confirmedResult, .sameWordsFound(userMessageID: "42"))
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
    func testIdenticalWordsFromAnotherDeviceNeverSettleALostSendAndTheTextStaysRecoverable() async throws {
        func row(_ id: String, role: String = "dan", text: String, replyTo: String? = nil) -> [String: Any] {
            var item: [String: Any] = [
                "id": id, "sessionId": "12", "channel": "chat", "language": "en", "role": role, "text": text,
                "at": "2026-11-22T12:00:00Z", "interrupted": false, "toolCalls": [], "attachments": [],
            ]
            item["replyToTurnId"] = replyTo
            return item
        }
        func reconcile(_ rows: [[String: Any]], prior: Set<String>) async throws -> ChatDispatchedSubmissionReconciliation {
            let page = try JSONDecoder().decode(
                ChatHistoryPage.self, from: JSONSerialization.data(withJSONObject: ["messages": rows])
            )
            return await ChatDispatchedSubmissionReconciler.reconcile(
                pending: PendingDispatchedSubmissionDescriptor(
                    sessionID: "12", text: "Yes, book it", submittedAttachmentIDs: [], priorMessageIDs: prior
                ),
                fallbackSessionID: "12",
                isSending: { false },
                isSuspended: { false },
                reattachActiveTurn: { _ in .noActiveTurn },
                fetchSessionHistoryPage: { _, _ in page }
            )
        }
        let words = "Yes, book it"

        // This phone's request was lost, and the other device sent the same words and got a reply: the history cannot say
        // whose it is, so it is never a delivery. The same holds with or without the reply, and when both devices' copies
        // were stored.
        let otherDevice = [row("10", text: "Earlier"), row("42", text: words), row("43", role: "jarvis", text: "Booked.", replyTo: "42")]
        let unanswered = [row("10", text: "Earlier"), row("42", text: words)]
        let both = otherDevice + [row("44", text: words), row("45", role: "jarvis", text: "Booked again.", replyTo: "44")]
        for rows in [otherDevice, unanswered, both] {
            let result = try await reconcile(rows, prior: ["10"])
            guard case .sameWordsFound = result else {
                return XCTFail("The same words must stay recoverable, not settle the request: \(result)")
            }
        }
        // A deliberate repeat of a message this phone already had is possible, and only the repeat counts.
        let repeated = [row("10", text: "Earlier"), row("11", text: words), row("12", text: words)]
        let repeatedResult = try await reconcile(repeated, prior: ["10", "11"])
        XCTAssertEqual(repeatedResult, .sameWordsFound(userMessageID: "12"))
        // Nothing newer with these words: nothing was stored, so the text goes back to its owner as a failure.
        let earlierOnly = try await reconcile([row("10", text: "Earlier"), row("11", text: words)], prior: ["10", "11"])
        XCTAssertEqual(earlierOnly, .absent)

        // The text always has a plain notice that says where it went, and nothing sends it again by itself.
        typealias Result = ChatDispatchedSubmissionReconciliation
        XCTAssertEqual(Result.sameWordsCopyKey(placement: .backInComposer), .sendSameWords)
        XCTAssertEqual(Result.sameWordsCopyKey(placement: .keptApart), .sendSameWordsApart)
    }

    @MainActor
    func testARunningReplyFoundAfterALostSendIsNeverTakenAsItsAnswer() async {
        let lost = PendingDispatchedSubmissionDescriptor(
            sessionID: "12", text: "Yes, book it", submittedAttachmentIDs: ["a1"], priorMessageIDs: ["10"]
        )
        var historyReads = 0
        func reconcile(
            _ pending: PendingDispatchedSubmissionDescriptor?,
            outcome: ChatActiveTurnReattachOutcome,
            sending: Bool = false
        ) async -> ChatDispatchedSubmissionReconciliation {
            await ChatDispatchedSubmissionReconciler.reconcile(
                pending: pending,
                fallbackSessionID: "12",
                isSending: { sending },
                isSuspended: { false },
                reattachActiveTurn: { _ in outcome },
                fetchSessionHistoryPage: { _, _ in
                    historyReads += 1
                    return nil
                }
            )
        }

        // A reply that runs in the session may be the lost request's or another device's, because the active-turn list
        // names no submission. However it was found, the request stays unsettled and its text is returned to its owner.
        let found = await reconcile(lost, outcome: .attached)
        let busyAndFollowing = await reconcile(lost, outcome: .busy, sending: true)
        let alreadyFollowing = await reconcile(lost, outcome: .noActiveTurn, sending: true)
        XCTAssertEqual([found, busyAndFollowing, alreadyFollowing], Array(repeating: .activeTurnFound, count: 3))
        XCTAssertEqual(historyReads, 0)

        // A lookup that is still running elsewhere, or has failed, decides nothing and keeps the recovery as it was.
        let deferred = await reconcile(lost, outcome: .busy, sending: false)
        let failed = await reconcile(lost, outcome: .lookupFailed)
        XCTAssertEqual(deferred, .deferred)
        XCTAssertEqual(failed, .unknown)

        // With no unsent text there is nothing to protect, so following the reply is all there is to do.
        let noText = await reconcile(nil, outcome: .attached)
        XCTAssertEqual(noText, .reattached)

        // The text always has a plain notice that says where it went.
        typealias Result = ChatDispatchedSubmissionReconciliation
        XCTAssertEqual(Result.activeTurnCopyKey(placement: .backInComposer), .sendActiveReply)
        XCTAssertEqual(Result.activeTurnCopyKey(placement: .keptApart), .sendActiveReplyApart)
    }

    @MainActor
    func testWatchingAnotherDevicesTurnNeverSettlesOrClearsARequestThisPhoneStillHolds() async throws {
        // This phone's Send dropped before any answer, and Windows started its own turn in the same conversation.
        var coordinator = ChatTurnObservationCoordinator()
        let token = coordinator.beginSubmission(sessionID: "12")
        coordinator.markSubmissionDispatched(sessionID: "12", token: token)
        XCTAssertEqual(
            coordinator.recordSubmissionFailure(error: JarvisClientError.networkFailure, taskCancelled: false, token: token),
            .verifyDispatchedSubmission(sessionID: "12")
        )
        XCTAssertTrue(coordinator.finishObservation(token: token))

        // Discovery names no submission, so it offers the other device's turn for the conversation. Watching it is allowed;
        // it is the only thing the lookup can decide, and it releases the lifecycle's flag, so the request itself must
        // outlive it in the model.
        let windowsTurn = ActiveChatTurn(sessionId: "12", messageId: "windows-turn")
        XCTAssertEqual(coordinator.beginActiveTurnLookup(), .discoverActive(excluding: []))
        XCTAssertEqual(
            ActiveChatTurnSelection.select(turns: [windowsTurn], forSessionID: "12"),
            windowsTurn
        )
        XCTAssertNotNil(coordinator.beginReattach(turn: windowsTurn))
        XCTAssertFalse(coordinator.pendingSubmissionRecovery)

        // Whatever the history holds, even this phone's own words under another device's row, a followed reply is never
        // proof of the request: it is reported as a reply that was found, and the history is not even read.
        let words = "Yes, book it"
        let lost = PendingDispatchedSubmissionDescriptor(
            sessionID: "12", text: words, submittedAttachmentIDs: [], priorMessageIDs: ["10"]
        )
        let sameWordsPage = try JSONDecoder().decode(
            ChatHistoryPage.self,
            from: JSONSerialization.data(withJSONObject: [
                "messages": [[
                    "id": "windows-turn", "sessionId": "12", "channel": "chat", "language": "en", "role": "dan",
                    "text": words, "at": "2026-11-22T12:00:00Z", "interrupted": false, "toolCalls": [], "attachments": [],
                ]],
            ])
        )
        var historyReads = 0
        func reconcile(
            _ pending: PendingDispatchedSubmissionDescriptor?,
            outcome: ChatActiveTurnReattachOutcome,
            sending: Bool = false
        ) async -> ChatDispatchedSubmissionReconciliation {
            await ChatDispatchedSubmissionReconciler.reconcile(
                pending: pending,
                fallbackSessionID: "12",
                isSending: { sending },
                isSuspended: { false },
                reattachActiveTurn: { _ in outcome },
                fetchSessionHistoryPage: { _, _ in
                    historyReads += 1
                    return sameWordsPage
                }
            )
        }
        let waiting = await reconcile(lost, outcome: .attached)
        XCTAssertEqual(waiting, .activeTurnFound)
        XCTAssertEqual(historyReads, 0)

        // The race between a lookup that is still running and a Send that starts meanwhile: the lookup answers busy, and
        // only a phone that is sending by the time it settles is following. With nothing pending when it began, that is
        // only following, and anything dispatched since keeps its recovery through the effects below.
        let lookupStillRunning = await reconcile(nil, outcome: .busy)
        XCTAssertEqual(lookupStillRunning, .deferred)
        let sendStartedMeanwhile = await reconcile(nil, outcome: .busy, sending: true)
        XCTAssertEqual(sendStartedMeanwhile, .reattached)

        // Following settles nothing that is held: a request dispatched during the lookup keeps its recovery, and a
        // request kept for its owner keeps its notice and its Retry. Only a recovery flag with nothing behind it goes.
        let held = ChatFollowingEffects(holdsFailedRequest: true, holdsPendingRequest: true)
        XCTAssertFalse(held.releasesRecoveryFlag)
        XCTAssertFalse(held.mayReplaceNotice)
        let idle = ChatFollowingEffects(holdsFailedRequest: false, holdsPendingRequest: false)
        XCTAssertTrue(idle.releasesRecoveryFlag)
        XCTAssertTrue(idle.mayReplaceNotice)
        XCTAssertFalse(ChatFollowingEffects(holdsFailedRequest: false, holdsPendingRequest: true).releasesRecoveryFlag)
        XCTAssertFalse(ChatFollowingEffects(holdsFailedRequest: true).mayReplaceNotice)
    }

    @MainActor
    func testTheServerNamingThePressSettlesItWithoutSendingAgainAndNeverClaimsAnotherDevicesTurn() async throws {
        let words = "Yes, book it"
        let press = ChatHeldPress.begin().posted(.init(kind: .turn, sessionID: "12"))
        let steering = ChatHeldPress.begin().posted(.init(kind: .steer, sessionID: "12", targetTurnID: "60"))
        let windows = ChatHeldPress.begin()
        func row(_ id: String, session: String = "12", role: String = "dan", echo: [String: Any] = [:]) -> [String: Any] {
            var item: [String: Any] = [
                "id": id, "sessionId": session, "channel": "chat", "language": "en", "role": role,
                "text": role == "dan" ? words : "Booked.", "at": "2026-11-22T12:00:00Z", "interrupted": false,
                "toolCalls": [], "attachments": [],
            ]
            item.merge(echo) { $1 }
            return item
        }
        func page(_ rows: [[String: Any]], next: String? = nil) throws -> ChatHistoryPage {
            var body: [String: Any] = ["messages": rows]
            body["nextCursor"] = next
            return try JSONDecoder().decode(ChatHistoryPage.self, from: JSONSerialization.data(withJSONObject: body))
        }
        // The server lowercases what the phone mints; an upper-case echo must read the same.
        func mine(_ id: String) -> [String: Any] {
            ["submissionId": press.id.rawValue.uppercased(), "submissionKind": "turn", "sourceTurnId": id]
        }
        func theirs(_ id: String) -> [String: Any] {
            ["submissionId": windows.id.rawValue, "submissionKind": "turn", "sourceTurnId": id]
        }
        func receipt(_ message: String, turn: String? = nil) -> ChatSubmissionReceipt {
            ChatSubmissionReceipt(
                submissionID: press.id, kind: .turn, sessionID: "12", messageID: message, sourceTurnID: message, turnID: turn
            )
        }

        var reattaches = 0
        var historyReads = 0
        func reconcile(
            press held: ChatHeldPress? = press,
            active: [ActiveChatTurn]? = [],
            outcome: ChatActiveTurnReattachOutcome = .noActiveTurn,
            history: @escaping (String?) -> ChatHistoryPage?
        ) async -> ChatDispatchedSubmissionReconciliation {
            await ChatDispatchedSubmissionReconciler.reconcile(
                pending: PendingDispatchedSubmissionDescriptor(
                    sessionID: "12", text: words, submittedAttachmentIDs: [], priorMessageIDs: ["10"], press: held
                ),
                fallbackSessionID: "12",
                isSending: { false },
                isSuspended: { false },
                listActiveTurns: { active },
                reattachActiveTurn: { _ in
                    reattaches += 1
                    return outcome
                },
                fetchSessionHistoryPage: { _, before in
                    historyReads += 1
                    return history(before)
                }
            )
        }

        // The list of running turns names this phone's own opening Send: it is stored, it is the turn to follow, and
        // neither the discovery by conversation nor the history is needed to say so.
        let named = ActiveChatTurn(sessionId: "12", messageId: "88", submissionId: press.id)
        let byList = await reconcile(
            active: [ActiveChatTurn(sessionId: "12", messageId: "46", submissionId: windows.id), named]
        ) { _ in nil }
        XCTAssertEqual(byList, .storedHere(receipt("88", turn: "88")))
        XCTAssertEqual([reattaches, historyReads], [0, 0])

        // Another device's turn with the same words is followed and settles nothing, even with this phone's request
        // missing from the history.
        reattaches = 0
        let windowsTurn = ActiveChatTurn(sessionId: "12", messageId: "46", submissionId: windows.id)
        let otherDevice = await reconcile(active: [windowsTurn], outcome: .attached) { _ in
            try? page([row("10"), row("46", echo: theirs("46"))])
        }
        XCTAssertEqual(otherDevice, .activeTurnFound)
        XCTAssertEqual(reattaches, 1, "Watching the other device's turn comes before anything is proven")

        // A later root is running, and this phone's request is stored behind it on a second page: found by its id
        // alone, in its own conversation and turn, without a second root being taken for it.
        let behind = await reconcile(active: [windowsTurn], outcome: .attached) { before in
            before == nil
                ? try? page([row("46", echo: theirs("46"))], next: "c1")
                : try? page([row("44", echo: mine("44")), row("10")])
        }
        XCTAssertEqual(behind, .storedHere(receipt("44")))

        // The press's id under another conversation (another account's or another chat's row) proves nothing, and neither
        // does a stored message that names a different target than the press posted to.
        let elsewhere = await reconcile(outcome: .attached) { _ in
            try? page([row("44", session: "99", echo: mine("44")), row("10")])
        }
        XCTAssertEqual(elsewhere, .activeTurnFound)
        let steerOnly = await reconcile(
            press: steering, active: [ActiveChatTurn(sessionId: "12", messageId: "60", submissionId: steering.id)],
            outcome: .attached
        ) { _ in
            try? page([row("90", echo: ["submissionId": steering.id.rawValue, "submissionKind": "steer", "sourceTurnId": "70"])])
        }
        XCTAssertEqual(steerOnly, .activeTurnFound, "The list names an opening Send only, and a later root is another target")

        // With nothing running, the history alone proves it, by id, and still never by words.
        let stored = await reconcile { _ in try? page([row("44", echo: mine("44")), row("10")]) }
        XCTAssertEqual(stored, .storedHere(receipt("44")))
        // The press fell in the gap before it committed: it is on neither list, and nothing is sent again.
        let precommit = await reconcile { _ in try? page([row("10")]) }
        XCTAssertEqual(precommit, .absent)
        // An older server echoes no id: the same words from another device are only the same words.
        let older = await reconcile { _ in try? page([row("42"), row("10")]) }
        XCTAssertEqual(older, .sameWordsFound(userMessageID: "42"))

        // A request with no press is never looked up by id, and following a reply for it reads no history.
        historyReads = 0
        let noPress = await reconcile(press: nil, outcome: .attached) { _ in try? page([row("44", echo: mine("44"))]) }
        XCTAssertEqual(noPress, .activeTurnFound)
        XCTAssertEqual(historyReads, 0)
        // A list that cannot be read decides nothing: the reply is followed as before.
        let unreadable = await reconcile(active: nil, outcome: .attached) { _ in nil }
        XCTAssertEqual(unreadable, .activeTurnFound)
    }

    func testAnAcknowledgedTurnIsFoundAgainByItsOwnIdentityBeforeAnythingIsChosenByConversation() {
        // This phone's own request was acknowledged, so the exact turn is remembered; Windows then started another turn in
        // the same conversation. The remembered turn is looked up first and discovery by conversation is never consulted.
        var coordinator = ChatTurnObservationCoordinator()
        let token = coordinator.beginSubmission(sessionID: "12")
        let own = ActiveChatTurn(sessionId: "12", messageId: "42")
        let windowsTurn = ActiveChatTurn(sessionId: "12", messageId: "46")
        XCTAssertEqual(coordinator.recordUserAcknowledgement(turn: own, token: token), .continueObserving(own))
        _ = coordinator.suspendObservation()
        XCTAssertTrue(coordinator.finishObservation(token: token))
        coordinator.resumeObservation()
        XCTAssertEqual(coordinator.beginActiveTurnLookup(), .remembered(own))
        coordinator.endActiveTurnLookup()

        // Only a turn the server no longer knows sends the lookup to the conversation, where any turn of it will do.
        let reattach = coordinator.beginReattach(turn: own)!
        _ = coordinator.recordReattachFailure(
            error: JarvisChatClientError.turnNotFound, taskCancelled: false, token: reattach
        )
        XCTAssertTrue(coordinator.finishObservation(token: reattach))
        XCTAssertEqual(coordinator.beginActiveTurnLookup(), .discoverActive(excluding: [own]))
        XCTAssertEqual(
            ActiveChatTurnSelection.select(turns: [own, windowsTurn], forSessionID: "12", excluding: [own]),
            windowsTurn
        )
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
        XCTAssertEqual(pagedComplete, .sameWordsFound(userMessageID: "42"))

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
        let token = coordinator.beginSubmission(sessionID: nil)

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

    func testTheChosenHomeMessageSurvivesAChatRebuildButNeverAnotherSession() {
        var ledger = ChatTurnRecoveryLedger<String>(initialEpoch: 1)
        let followUp = ChatHomeFollowUp(ref: JarvisHomeBriefingRef(id: "brief-1", revision: "r7"), headline: "Leave")
        ledger.setHomeFollowUp(followUp, epoch: 1)
        XCTAssertFalse(ledger.activate(epoch: 1), "the same session keeps it")
        XCTAssertEqual(ledger.homeFollowUp, followUp)
        ledger.activate(epoch: 2)
        XCTAssertNil(ledger.homeFollowUp)
        ledger.setHomeFollowUp(followUp, epoch: 1)
        XCTAssertNil(ledger.homeFollowUp, "a late write from the old session is refused")
        ledger.setHomeFollowUp(followUp, epoch: 2)
        ledger.invalidate()
        XCTAssertNil(ledger.homeFollowUp)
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

        // Completed history load cancelled on .inactive (isObservationSuspended == false) before post-load recovery
        // settles must NOT mark handoff ready even when session is valid and no pre-ack submission is active.
        let inactiveUnsettledGen = coordinator.beginPrimaryLoad()
        let inactiveUnsettledCleanup = coordinator.finishPrimaryLoad(
            inactiveUnsettledGen,
            completed: true,
            isObservationSuspended: false,
            hasActiveSharedPreAckSubmission: false,
            isSessionValid: true,
            recoverySettled: false,
            taskCancelled: true,
            needsPostLoadResumeRecovery: true
        )
        XCTAssertTrue(inactiveUnsettledCleanup.clearLoading)
        XCTAssertFalse(inactiveUnsettledCleanup.allowInitialLoadRetry)
        XCTAssertFalse(inactiveUnsettledCleanup.markReadyForHandoff)

        // Pending post-load recovery or task cancellation alone also withholds cleanup markReadyForHandoff.
        let cancelledGen = coordinator.beginPrimaryLoad()
        XCTAssertFalse(
            coordinator.finishPrimaryLoad(
                cancelledGen,
                completed: true,
                recoverySettled: true,
                taskCancelled: true,
                needsPostLoadResumeRecovery: false
            ).markReadyForHandoff
        )
        let pendingRecoveryGen = coordinator.beginPrimaryLoad()
        XCTAssertFalse(
            coordinator.finishPrimaryLoad(
                pendingRecoveryGen,
                completed: true,
                recoverySettled: true,
                taskCancelled: false,
                needsPostLoadResumeRecovery: true
            ).markReadyForHandoff
        )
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

    @MainActor
    private final class ResumeUnwindHarness {
        var lifecycle = ChatTurnObservationCoordinator()
        var sendTask: Task<Void, Never>?
        var failedDraftText: String?
        var failedAttachmentNames: [String] = []
        var restoredDraft = ComposerDraft()
        var adoptedRetryID: UUID?
        var restoreCount = 0
        var reconcileCount = 0
        var reattachCount = 0
        var refreshActivityCount = 0
        var resendCount = 0
        var handoffReady = false
        var unwindStarted: CheckedContinuation<Void, Never>?
        var releaseUnwind: CheckedContinuation<Void, Never>?
        var didStartUnwind = false
    }

    @MainActor
    private final class InvalidationSideEffects {
        var adopted = 0
        var reconciled = 0
        var reattached = 0
        var refreshedHistory = 0
        var markedHandoff = 0
        var refreshedActivity = 0
        var didStartWaiter = false
        var waiterStarted: CheckedContinuation<Void, Never>?
    }

    @MainActor
    private final class AuthSteerHarness {
        let queue = ChatSteeringQueueCoordinator()
        var isSessionValid = true // Delayed sign-in notification has NOT fired yet.
        var sessionID: String? = "12"
        var isSending = true
        var postCount = 0
        var restoredTexts: [String] = []
        var draft = ComposerDraft()
        var releaseOriginalTurn: CheckedContinuation<Void, Never>?
        var originalTurnStarted: CheckedContinuation<Void, Never>?
        var didStartOriginalTurn = false
    }

    private struct UnwindRetryPayload: Equatable {
        let text: String
        let attachments: [String]
    }

    @MainActor
    func testPerformResumeAwaitsDelayedUnwindAcrossPreDispatchPostDispatchAndAcceptedDetach() async {
        // 1) Pre-dispatch lease expiry with delayed unwind + immediate foreground resume:
        //    resume must await cancelled sendTask, then adopt retry/draft/attachments exactly once with zero resends.
        do {
            let store = ChatTurnRecoveryStore<UnwindRetryPayload>(initialEpoch: 1)
            let harness = ResumeUnwindHarness()
            let initialRev = harness.restoredDraft.revision
            let submissionID = UUID()
            let token = harness.lifecycle.beginSubmission(sessionID: nil)

            let sendTask = Task<Void, Never> { @MainActor in
                await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
                    harness.didStartUnwind = true
                    harness.unwindStarted?.resume()
                    harness.unwindStarted = nil
                    harness.releaseUnwind = cont
                }
                let action = harness.lifecycle.recordSubmissionFailure(
                    error: CancellationError(),
                    taskCancelled: Task.isCancelled,
                    token: token
                )
                XCTAssertEqual(action, .cancelledBeforeDispatch)
                _ = harness.lifecycle.finishObservation(token: token)
                harness.sendTask = nil
                // Lease expiry already consumed submissionID, so late unwind must not double-restore.
                XCTAssertFalse(store.finishPreAckSubmission(id: submissionID, epoch: 1))
            }
            harness.sendTask = sendTask
            XCTAssertTrue(store.beginPreAckSubmission(id: submissionID, epoch: 1, task: sendTask))
            if !harness.didStartUnwind {
                await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
                    harness.unwindStarted = cont
                }
            }

            // Lease expires pre-dispatch while sendTask is still blocked unwinding (lifecycle.isSending == true).
            XCTAssertEqual(harness.lifecycle.suspendObservation(), .waitForServerAcknowledgement)
            XCTAssertTrue(store.publishUndispatchedRetry(
                UnwindRetryPayload(text: "Photo draft", attachments: ["meal.jpg"]),
                submissionID: submissionID,
                epoch: 1
            ))
            sendTask.cancel()
            XCTAssertTrue(harness.lifecycle.isSending)
            XCTAssertTrue(sendTask.isCancelled)

            // Foreground arrives immediately while cancelled sendTask is still unwinding.
            harness.lifecycle.resumeObservation()
            let resumeTask = Task<ChatResumeOutcome, Never> { @MainActor in
                await ChatResumeCoordinator.run(
                    isSessionValid: { store.isCurrent(epoch: 1) },
                    isObservationSuspended: { harness.lifecycle.isObservationSuspended },
                    isSending: { harness.lifecycle.isSending },
                    cancelledObservationTask: {
                        guard let task = harness.sendTask, task.isCancelled else { return nil }
                        return task
                    },
                    unwindingObservationTask: {
                        guard let task = harness.sendTask, !harness.lifecycle.isSending else { return nil }
                        return task
                    },
                    waitForSharedPreAckHandoff: {
                        await store.waitForPreAckHandoff(epoch: 1)
                    },
                    adoptRecovery: {
                        if !harness.lifecycle.isSending,
                           let payload = store.undispatchedRetry(epoch: 1),
                           let retryID = store.undispatchedRetrySubmissionID(epoch: 1),
                           harness.adoptedRetryID != retryID {
                            harness.adoptedRetryID = retryID
                            harness.failedDraftText = payload.text
                            harness.failedAttachmentNames = payload.attachments
                            if harness.restoredDraft.restore(payload.text, revision: initialRev) {
                                harness.restoreCount += 1
                            }
                        }
                    },
                    hasPendingDispatchedSubmission: {
                        store.hasPendingSubmissionRecovery(epoch: 1)
                    },
                    resolvePendingDispatchedSubmission: {
                        harness.reconcileCount += 1
                    },
                    reattachActiveTurn: {
                        harness.reattachCount += 1
                        return .noActiveTurn
                    },
                    refreshHistory: { _ in },
                    markReadyForHandoffIfEligible: { harness.handoffReady = true },
                    refreshActivity: { harness.refreshActivityCount += 1 }
                )
            }

            await Task.yield()
            // Still blocked waiting for sendTask unwind; must NOT have returned early or adopted yet.
            XCTAssertEqual(harness.restoreCount, 0)
            XCTAssertEqual(harness.refreshActivityCount, 0)

            harness.releaseUnwind?.resume()
            harness.releaseUnwind = nil
            let outcome = await resumeTask.value
            XCTAssertEqual(outcome, .refreshed)
            XCTAssertEqual(harness.restoreCount, 1)
            XCTAssertEqual(harness.failedDraftText, "Photo draft")
            XCTAssertEqual(harness.failedAttachmentNames, ["meal.jpg"])
            XCTAssertEqual(harness.restoredDraft.text, "Photo draft")
            XCTAssertEqual(harness.resendCount, 0)
            XCTAssertTrue(harness.handoffReady)

            // Dismissing the retry clears it so a subsequent resume never restores a dismissed draft.
            store.clearUndispatchedRetry(epoch: 1)
            harness.failedDraftText = nil
            harness.restoredDraft.replace(with: "")
            let secondOutcome = await ChatResumeCoordinator.run(
                isSessionValid: { store.isCurrent(epoch: 1) },
                isObservationSuspended: { harness.lifecycle.isObservationSuspended },
                isSending: { harness.lifecycle.isSending },
                cancelledObservationTask: { nil },
                unwindingObservationTask: { nil },
                waitForSharedPreAckHandoff: {},
                adoptRecovery: {
                    if let payload = store.undispatchedRetry(epoch: 1) {
                        harness.failedDraftText = payload.text
                        harness.restoreCount += 1
                    }
                },
                hasPendingDispatchedSubmission: { false },
                resolvePendingDispatchedSubmission: {},
                reattachActiveTurn: { .noActiveTurn },
                refreshHistory: { _ in },
                markReadyForHandoffIfEligible: {},
                refreshActivity: {}
            )
            XCTAssertEqual(secondOutcome, .refreshed)
            XCTAssertNil(harness.failedDraftText)
            XCTAssertEqual(harness.restoreCount, 1)
        }

        // 2) Post-dispatch lease expiry with delayed unwind + immediate foreground resume:
        //    resume awaits unwind and reconciles pending dispatched submission once without resubmission.
        do {
            let store = ChatTurnRecoveryStore<String>(initialEpoch: 1)
            let harness = ResumeUnwindHarness()
            let submissionID = UUID()
            let token = harness.lifecycle.beginSubmission(sessionID: "12")
            harness.lifecycle.markSubmissionDispatched(sessionID: "12", token: token)

            let sendTask = Task<Void, Never> { @MainActor in
                await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
                    harness.didStartUnwind = true
                    harness.unwindStarted?.resume()
                    harness.unwindStarted = nil
                    harness.releaseUnwind = cont
                }
                _ = harness.lifecycle.recordSubmissionFailure(
                    error: CancellationError(),
                    taskCancelled: Task.isCancelled,
                    token: token
                )
                _ = harness.lifecycle.finishObservation(token: token)
                harness.sendTask = nil
            }
            harness.sendTask = sendTask
            XCTAssertTrue(store.beginPreAckSubmission(id: submissionID, epoch: 1, task: sendTask))
            if !harness.didStartUnwind {
                await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
                    harness.unwindStarted = cont
                }
            }

            XCTAssertEqual(harness.lifecycle.suspendObservation(), .waitForServerAcknowledgement)
            XCTAssertTrue(store.publishPendingSubmission(
                sessionID: "12",
                payload: "Dispatched turn",
                submissionID: submissionID,
                epoch: 1
            ))
            sendTask.cancel()
            harness.lifecycle.resumeObservation()

            let resumeTask = Task<ChatResumeOutcome, Never> { @MainActor in
                await ChatResumeCoordinator.run(
                    isSessionValid: { store.isCurrent(epoch: 1) },
                    isObservationSuspended: { harness.lifecycle.isObservationSuspended },
                    isSending: { harness.lifecycle.isSending },
                    cancelledObservationTask: {
                        guard let task = harness.sendTask, task.isCancelled else { return nil }
                        return task
                    },
                    unwindingObservationTask: {
                        guard let task = harness.sendTask, !harness.lifecycle.isSending else { return nil }
                        return task
                    },
                    waitForSharedPreAckHandoff: { await store.waitForPreAckHandoff(epoch: 1) },
                    adoptRecovery: {
                        harness.lifecycle.adoptSharedRecovery(
                            rememberedTurn: store.rememberedTurn(epoch: 1),
                            pendingSubmissionRecovery: store.hasPendingSubmissionRecovery(epoch: 1),
                            pendingSubmissionSessionID: store.pendingSubmissionSessionID(epoch: 1)
                        )
                    },
                    hasPendingDispatchedSubmission: { store.hasPendingSubmissionRecovery(epoch: 1) },
                    resolvePendingDispatchedSubmission: { harness.reconcileCount += 1 },
                    reattachActiveTurn: {
                        harness.reattachCount += 1
                        return .noActiveTurn
                    },
                    refreshHistory: { _ in },
                    markReadyForHandoffIfEligible: { harness.handoffReady = true },
                    refreshActivity: { harness.refreshActivityCount += 1 }
                )
            }

            harness.releaseUnwind?.resume()
            harness.releaseUnwind = nil
            let outcome = await resumeTask.value
            XCTAssertEqual(outcome, .reconciledPending)
            XCTAssertEqual(harness.reconcileCount, 1)
            XCTAssertEqual(harness.reattachCount, 0)
            XCTAssertEqual(harness.resendCount, 0)
        }

        // 3) Accepted turn detach with delayed unwind + immediate foreground resume:
        //    resume awaits unwind and reattaches remembered turn exactly once.
        do {
            let store = ChatTurnRecoveryStore<String>(initialEpoch: 1)
            let harness = ResumeUnwindHarness()
            let token = harness.lifecycle.beginSubmission(sessionID: "12")
            let accepted = ActiveChatTurn(sessionId: "12", messageId: "m-accepted")
            XCTAssertEqual(
                harness.lifecycle.recordUserAcknowledgement(turn: accepted, token: token),
                .continueObserving(accepted)
            )

            let sendTask = Task<Void, Never> { @MainActor in
                await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
                    harness.didStartUnwind = true
                    harness.unwindStarted?.resume()
                    harness.unwindStarted = nil
                    harness.releaseUnwind = cont
                }
                XCTAssertEqual(
                    harness.lifecycle.recordSubmissionFailure(
                        error: CancellationError(),
                        taskCancelled: Task.isCancelled,
                        token: token
                    ),
                    .detached
                )
                _ = harness.lifecycle.finishObservation(token: token)
                harness.sendTask = nil
            }
            harness.sendTask = sendTask
            if !harness.didStartUnwind {
                await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
                    harness.unwindStarted = cont
                }
            }

            XCTAssertEqual(harness.lifecycle.suspendObservation(), .cancelLocalObservation(accepted))
            store.remember(accepted, epoch: 1)
            sendTask.cancel()
            harness.lifecycle.resumeObservation()

            let resumeTask = Task<ChatResumeOutcome, Never> { @MainActor in
                await ChatResumeCoordinator.run(
                    isSessionValid: { store.isCurrent(epoch: 1) },
                    isObservationSuspended: { harness.lifecycle.isObservationSuspended },
                    isSending: { harness.lifecycle.isSending },
                    cancelledObservationTask: {
                        guard let task = harness.sendTask, task.isCancelled else { return nil }
                        return task
                    },
                    unwindingObservationTask: {
                        guard let task = harness.sendTask, !harness.lifecycle.isSending else { return nil }
                        return task
                    },
                    waitForSharedPreAckHandoff: {},
                    adoptRecovery: {
                        harness.lifecycle.adoptSharedRecovery(
                            rememberedTurn: store.rememberedTurn(epoch: 1),
                            pendingSubmissionRecovery: false,
                            pendingSubmissionSessionID: nil
                        )
                    },
                    hasPendingDispatchedSubmission: { false },
                    resolvePendingDispatchedSubmission: { harness.reconcileCount += 1 },
                    reattachActiveTurn: {
                        XCTAssertEqual(harness.lifecycle.rememberedTurn, accepted)
                        harness.reattachCount += 1
                        return .attached
                    },
                    refreshHistory: { _ in },
                    markReadyForHandoffIfEligible: { harness.handoffReady = true },
                    refreshActivity: { harness.refreshActivityCount += 1 }
                )
            }

            harness.releaseUnwind?.resume()
            harness.releaseUnwind = nil
            let outcome = await resumeTask.value
            XCTAssertEqual(outcome, .reattachedAndRefreshed)
            XCTAssertEqual(harness.reattachCount, 1)
            XCTAssertEqual(harness.reconcileCount, 0)
        }

        // 4) Genuine live foreground send stays nonblocking and returns immediately without awaiting sendTask.
        do {
            let harness = ResumeUnwindHarness()
            let liveSendGate = WarmOpenGate()
            _ = harness.lifecycle.beginSubmission(sessionID: "12")
            let liveSend = Task<Void, Never> { @MainActor in
                await liveSendGate.enterAndWaitForRelease()
            }
            harness.sendTask = liveSend
            await liveSendGate.waitUntilEntered()
            let outcome = await ChatResumeCoordinator.run(
                isSessionValid: { true },
                isObservationSuspended: { false },
                isSending: { harness.lifecycle.isSending },
                cancelledObservationTask: {
                    guard let task = harness.sendTask, task.isCancelled else { return nil }
                    return task
                },
                unwindingObservationTask: {
                    guard let task = harness.sendTask, !harness.lifecycle.isSending else { return nil }
                    return task
                },
                waitForSharedPreAckHandoff: { XCTFail("Live send must not wait on pre-ack handoff") },
                adoptRecovery: { XCTFail("Live send must not adopt recovery") },
                hasPendingDispatchedSubmission: { false },
                resolvePendingDispatchedSubmission: { XCTFail("Live send must not reconcile") },
                reattachActiveTurn: {
                    XCTFail("Live send must not reattach")
                    return .noActiveTurn
                },
                refreshHistory: { _ in XCTFail("Live send must not replace history") },
                markReadyForHandoffIfEligible: {},
                refreshActivity: { harness.refreshActivityCount += 1 }
            )
            XCTAssertEqual(outcome, .keptLiveForegroundSend)
            XCTAssertEqual(harness.refreshActivityCount, 1)
            liveSendGate.release()
            await liveSend.value
        }
    }

    @MainActor
    func testSessionInvalidationGuardsHistoryDeferWaiterWakeupAndResume() async {
        let store = ChatTurnRecoveryStore<String>(initialEpoch: 1)
        var history = ChatHistoryLoadCoordinator()
        var lifecycle = ChatTurnObservationCoordinator()

        let generation = history.beginPrimaryLoad()
        _ = lifecycle.suspendObservation()
        XCTAssertTrue(lifecycle.isObservationSuspended)

        // Session invalidation resets suspension to false; revoked session must still block defer handoff and continuation.
        store.invalidate()
        history.invalidate()
        lifecycle.resetForNewSession()
        XCTAssertFalse(lifecycle.isObservationSuspended)

        let cleanup = history.finishPrimaryLoad(
            generation,
            completed: true,
            isObservationSuspended: lifecycle.isObservationSuspended,
            hasActiveSharedPreAckSubmission: false,
            isSessionValid: store.isCurrent(epoch: 1)
        )
        XCTAssertFalse(cleanup.markReadyForHandoff)
        XCTAssertFalse(cleanup.allowInitialLoadRetry)
        XCTAssertFalse(
            history.canContinuePrimaryLoad(
                generation,
                taskCancelled: false,
                isObservationSuspended: lifecycle.isObservationSuspended,
                isSessionValid: store.isCurrent(epoch: 1)
            )
        )

        // Waiter wakeup on session invalidation must abort resume without fetching, adopting, or marking handoff ready.
        let waiterStore = ChatTurnRecoveryStore<String>(initialEpoch: 1)
        let preAckID = UUID()
        let holdTask = Task<Void, Never> {}
        XCTAssertTrue(waiterStore.beginPreAckSubmission(id: preAckID, epoch: 1, task: holdTask))

        let effects = InvalidationSideEffects()

        let resumeTask = Task<ChatResumeOutcome, Never> { @MainActor in
            await ChatResumeCoordinator.run(
                isSessionValid: { waiterStore.isCurrent(epoch: 1) },
                isObservationSuspended: { false },
                isSending: { false },
                cancelledObservationTask: { nil },
                unwindingObservationTask: { nil },
                waitForSharedPreAckHandoff: {
                    effects.didStartWaiter = true
                    effects.waiterStarted?.resume()
                    effects.waiterStarted = nil
                    await waiterStore.waitForPreAckHandoff(epoch: 1)
                },
                adoptRecovery: { effects.adopted += 1 },
                hasPendingDispatchedSubmission: { true },
                resolvePendingDispatchedSubmission: { effects.reconciled += 1 },
                reattachActiveTurn: {
                    effects.reattached += 1
                    return .noActiveTurn
                },
                refreshHistory: { _ in effects.refreshedHistory += 1 },
                markReadyForHandoffIfEligible: { effects.markedHandoff += 1 },
                refreshActivity: { effects.refreshedActivity += 1 }
            )
        }

        if !effects.didStartWaiter {
            await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
                effects.waiterStarted = cont
            }
        }
        await Task.yield()
        waiterStore.invalidate()

        let outcome = await resumeTask.value
        XCTAssertEqual(outcome, .aborted)
        XCTAssertEqual(effects.adopted, 0)
        XCTAssertEqual(effects.reconciled, 0)
        XCTAssertEqual(effects.reattached, 0)
        XCTAssertEqual(effects.refreshedHistory, 0)
        XCTAssertEqual(effects.markedHandoff, 0)
        XCTAssertEqual(effects.refreshedActivity, 0)

        // Pre-cancelled waiter returns immediately without hanging or leaving a stuck waiter.
        let activeStore = ChatTurnRecoveryStore<String>(initialEpoch: 1)
        let activeSubmission = UUID()
        let activeTask = Task<Void, Never> {}
        XCTAssertTrue(activeStore.beginPreAckSubmission(id: activeSubmission, epoch: 1, task: activeTask))
        let cancelledWaiter = Task<Void, Never> { @MainActor in
            while !Task.isCancelled { await Task.yield() }
            await activeStore.waitForPreAckHandoff(epoch: 1)
        }
        cancelledWaiter.cancel()
        await cancelledWaiter.value
        XCTAssertTrue(activeStore.finishPreAckSubmission(id: activeSubmission, epoch: 1))
    }

    @MainActor
    func testOriginalTurn401BeforeDelayedNotificationCancelsChainedSteeringWithoutPostOrRestore() async {
        let harness = AuthSteerHarness()
        let originalTurn = Task<Void, Never> { @MainActor in
            await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
                harness.didStartOriginalTurn = true
                harness.originalTurnStarted?.resume()
                harness.originalTurnStarted = nil
                harness.releaseOriginalTurn = cont
            }
            // Original turn fails with 401 BEFORE any delayed sign-in notification flips external session state.
            let authError = JarvisClientError.httpStatus(401)
            XCTAssertTrue(ChatSteeringContinuationPolicy.isAuthInvalidationError(authError))
            harness.queue.recordAuthInvalidation()
            harness.isSending = false
        }

        if !harness.didStartOriginalTurn {
            await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
                harness.originalTurnStarted = cont
            }
        }

        var steerTasks: [Task<Void, Never>] = []
        for followUp in ["First follow-up", "Second follow-up", "Third follow-up"] {
            let task = harness.queue.enqueue { previous in
                await previous?.value
                guard ChatSteeringContinuationPolicy.canContinue(
                    taskCancelled: Task.isCancelled,
                    isSessionValid: harness.isSessionValid
                ), !harness.queue.originalTurnFailedWithAuthInvalidation else {
                    return
                }
                // Simulate steer refusal at end of stream -> waiting for original turn to settle.
                await originalTurn.value
                if ChatSteeringContinuationPolicy.shouldRestartAsNextTurn(
                    taskCancelled: Task.isCancelled,
                    isSessionValid: harness.isSessionValid,
                    currentSessionID: harness.sessionID,
                    expectedSessionID: "12",
                    isSending: harness.isSending,
                    hasActiveSharedPreAckSubmission: false,
                    originalTurnFailedWithAuthInvalidation: harness.queue.originalTurnFailedWithAuthInvalidation
                ) {
                    harness.postCount += 1
                    return
                }
                if ChatSteeringContinuationPolicy.shouldRestoreDraftAfterFailure(
                    taskCancelled: Task.isCancelled,
                    isSessionValid: harness.isSessionValid,
                    originalTurnFailedWithAuthInvalidation: harness.queue.originalTurnFailedWithAuthInvalidation
                ) {
                    harness.restoredTexts.append(followUp)
                    harness.draft.replace(with: followUp)
                }
            }
            XCTAssertNotNil(task)
            if let task { steerTasks.append(task) }
        }
        XCTAssertEqual(harness.queue.activeTaskCount, 3)

        // Release original turn with 401 while external isSessionValid is still true (delayed notification).
        harness.releaseOriginalTurn?.resume()
        harness.releaseOriginalTurn = nil
        await originalTurn.value
        for task in steerTasks {
            await task.value
        }

        XCTAssertTrue(harness.queue.originalTurnFailedWithAuthInvalidation)
        XCTAssertEqual(harness.postCount, 0, "401 on original turn must block any chained steer from posting a new turn")
        XCTAssertTrue(harness.restoredTexts.isEmpty, "401 on original turn must not restore old follow-up text")
        XCTAssertEqual(harness.draft.text, "")
        XCTAssertEqual(harness.queue.activeTaskCount, 0)
        // Enqueueing after auth invalidation is rejected synchronously.
        XCTAssertNil(harness.queue.enqueue { _ in XCTFail("Must not run after invalidation") })
    }

    @MainActor
    private final class WarmOpenGate {
        private var enteredContinuation: CheckedContinuation<Void, Never>?
        private var releaseContinuation: CheckedContinuation<Void, Never>?
        private(set) var didEnter = false
        private var isReleased = false

        func waitUntilEntered() async {
            if didEnter { return }
            await withCheckedContinuation { continuation in
                enteredContinuation = continuation
            }
        }

        func enterAndWaitForRelease() async {
            didEnter = true
            enteredContinuation?.resume()
            enteredContinuation = nil
            if isReleased { return }
            await withCheckedContinuation { continuation in
                releaseContinuation = continuation
            }
        }

        func release() {
            isReleased = true
            releaseContinuation?.resume()
            releaseContinuation = nil
        }
    }

    @MainActor
    private final class WarmOpenAsyncHarness {
        let orchestrator: ChatWarmOpenOrchestrator
        var historyCoordinator = ChatHistoryLoadCoordinator()
        var hasLoaded = true
        var isActiveSession = true
        var isObservationSuspended = false
        var isSessionInvalidated = false
        var hasReplyTarget = true
        var currentReplyRevision = 0
        var activeOpens = 0
        var maxConcurrentOpens = 0
        var startedKinds: [ChatWarmOpenKind] = []
        var finishedKinds: [ChatWarmOpenKind] = []
        var acknowledgedRevisions: [Int] = []
        var beforeDrainCount = 0
        var beforeDrainSawOldUnwindFinished = false

        init(initialReplyRevision: Int = 0, initialProactiveRevision: Int = 0) {
            orchestrator = ChatWarmOpenOrchestrator(
                initialReplyRevision: initialReplyRevision,
                initialProactiveRevision: initialProactiveRevision
            )
            currentReplyRevision = initialReplyRevision
        }

        func beginOpen(_ kind: ChatWarmOpenKind) {
            activeOpens += 1
            maxConcurrentOpens = max(maxConcurrentOpens, activeOpens)
            startedKinds.append(kind)
        }

        func endOpen(_ kind: ChatWarmOpenKind) {
            activeOpens -= 1
            finishedKinds.append(kind)
        }

        func scheduleWarmOpen(
            perform: @escaping @MainActor @Sendable (ChatWarmOpenKind) async -> ChatWarmOpenOutcome
        ) -> Task<Void, Never>? {
            orchestrator.scheduleWarmOpenIfReady(
                hasLoaded: hasLoaded,
                isActiveSession: { self.isActiveSession },
                isObservationSuspended: { self.isObservationSuspended },
                isSessionInvalidated: { self.isSessionInvalidated },
                hasReplyTarget: { self.hasReplyTarget },
                currentReplyRevision: { self.currentReplyRevision },
                perform: perform,
                onReplyAcknowledged: { self.acknowledgedRevisions.append($0) }
            )
        }

        func runActiveResume(
            beforeDrain: (@MainActor @Sendable () async -> Bool)? = nil,
            perform: @escaping @MainActor @Sendable (ChatWarmOpenKind) async -> ChatWarmOpenOutcome
        ) async -> Bool {
            await orchestrator.runActiveResume(
                isActiveSession: { self.isActiveSession },
                isObservationSuspended: { self.isObservationSuspended },
                isSessionInvalidated: { self.isSessionInvalidated },
                hasReplyTarget: { self.hasReplyTarget },
                currentReplyRevision: { self.currentReplyRevision },
                beforeDrain: {
                    self.beforeDrainCount += 1
                    if let beforeDrain {
                        return await beforeDrain()
                    }
                    return true
                },
                perform: perform,
                onReplyAcknowledged: { self.acknowledgedRevisions.append($0) }
            )
        }
    }

    func testWarmOpenCoordinatorTracksCrossKindSequenceAndRejectsStaleRestoreAndAckBothDirections() {
        // 1) Cold reply load superseded by warm proactive revision with equal numeric revision (1 vs 1)
        // cannot falsely acknowledge, and duplicate same-kind observations remain rejected even after clearPending().
        var coldCoordinator = ChatWarmOpenCoordinator(initialReplyRevision: 1, initialProactiveRevision: 0)
        let coldSequence = coldCoordinator.latestSequence
        XCTAssertTrue(coldCoordinator.noteProactiveRevision(1))
        XCTAssertFalse(
            coldCoordinator.noteProactiveRevision(1),
            "Duplicate same-kind proactive revision must be rejected"
        )
        XCTAssertNil(
            coldCoordinator.acknowledgeInitialReplyIfCurrent(
                revision: 1,
                initialSequence: coldSequence,
                currentRevision: 1,
                hasTarget: true,
                completed: true
            ),
            "Stale cold reply must not acknowledge once a warm proactive revision arrived"
        )
        coldCoordinator.clearPending()
        XCTAssertFalse(
            coldCoordinator.noteProactiveRevision(1),
            "Already-observed proactive revision must remain rejected after clearPending()"
        )

        // 2) Suspended -> reply(1) -> proactive(1) -> reply(2) -> active resume claims only latest reply(2) once,
        // preserving equal numeric cross-kind replacement while rejecting same-kind duplicates.
        var coordinator = ChatWarmOpenCoordinator(initialReplyRevision: 0, initialProactiveRevision: 0)
        XCTAssertTrue(coordinator.noteReplyRevision(1, hasTarget: true))
        XCTAssertFalse(
            coordinator.noteReplyRevision(1, hasTarget: true),
            "Duplicate same-kind reply revision must be rejected"
        )
        XCTAssertNil(coordinator.claimPendingRequest(isActiveSession: false, hasReplyTarget: true))
        XCTAssertEqual(coordinator.pendingOpen, .reply(revision: 1))

        XCTAssertTrue(coordinator.noteProactiveRevision(1))
        XCTAssertFalse(
            coordinator.noteProactiveRevision(1),
            "Duplicate same-kind proactive revision must be rejected"
        )
        XCTAssertEqual(coordinator.pendingOpen, .proactive(revision: 1))

        XCTAssertTrue(coordinator.noteReplyRevision(2, hasTarget: true))
        XCTAssertEqual(coordinator.pendingOpen, .reply(revision: 2))

        let claimedReply2 = coordinator.claimPendingRequest(isActiveSession: true, hasReplyTarget: true)
        XCTAssertEqual(claimedReply2?.kind, .reply(revision: 2))
        XCTAssertNil(coordinator.claimPendingRequest(isActiveSession: true, hasReplyTarget: true))
        if let claimedReply2 {
            XCTAssertEqual(
                coordinator.acknowledgeReplyIfCurrent(
                    request: claimedReply2,
                    currentRevision: 2,
                    hasTarget: true,
                    completed: true
                ),
                2
            )
            XCTAssertNil(
                coordinator.acknowledgeReplyIfCurrent(
                    request: claimedReply2,
                    currentRevision: 2,
                    hasTarget: true,
                    completed: true
                ),
                "Successful reply target must be acknowledged strictly once"
            )
        }

        // 2b) Reverse suspended equal-numeric direction: proactive(1) -> reply(1) -> active resume claims reply(1).
        var reverseSuspended = ChatWarmOpenCoordinator(initialReplyRevision: 0, initialProactiveRevision: 0)
        XCTAssertTrue(reverseSuspended.noteProactiveRevision(1))
        XCTAssertNil(reverseSuspended.claimPendingRequest(isActiveSession: false, hasReplyTarget: true))
        XCTAssertEqual(reverseSuspended.pendingOpen, .proactive(revision: 1))
        XCTAssertTrue(reverseSuspended.noteReplyRevision(1, hasTarget: true))
        XCTAssertEqual(reverseSuspended.pendingOpen, .reply(revision: 1))
        let claimedReverseReply1 = reverseSuspended.claimPendingRequest(isActiveSession: true, hasReplyTarget: true)
        XCTAssertEqual(claimedReverseReply1?.kind, .reply(revision: 1))
        if let claimedReverseReply1 {
            XCTAssertEqual(
                reverseSuspended.acknowledgeReplyIfCurrent(
                    request: claimedReverseReply1,
                    currentRevision: 1,
                    hasTarget: true,
                    completed: true
                ),
                1
            )
        }

        // 3) Cross-kind replacement with equal numeric revisions after claim: reply(3) claimed -> proactive(3) claimed.
        XCTAssertTrue(coordinator.noteReplyRevision(3, hasTarget: true))
        guard let claimedReply3 = coordinator.claimPendingRequest(isActiveSession: true, hasReplyTarget: true) else {
            return XCTFail("Expected reply(3) claim")
        }
        XCTAssertTrue(coordinator.noteProactiveRevision(3))
        guard let claimedProactive3 = coordinator.claimPendingRequest(isActiveSession: true, hasReplyTarget: true) else {
            return XCTFail("Expected proactive(3) claim")
        }
        XCTAssertEqual(claimedProactive3.kind, .proactive(revision: 3))
        XCTAssertFalse(
            coordinator.restoreIfInterrupted(claimedReply3, outcome: .interrupted),
            "Stale reply(3) must not resurrect after proactive(3) was already claimed"
        )
        XCTAssertNil(coordinator.pendingOpen)
        XCTAssertNil(
            coordinator.acknowledgeReplyIfCurrent(
                request: claimedReply3,
                currentRevision: 3,
                hasTarget: true,
                completed: true
            ),
            "Stale reply(3) must not acknowledge after proactive(3) superseded it"
        )

        // 4) Reverse cross-kind direction with equal numeric revisions after claim: proactive(4) claimed -> reply(4) claimed.
        XCTAssertTrue(coordinator.noteProactiveRevision(4))
        guard let claimedProactive4 = coordinator.claimPendingRequest(isActiveSession: true, hasReplyTarget: true) else {
            return XCTFail("Expected proactive(4) claim")
        }
        XCTAssertTrue(coordinator.noteReplyRevision(4, hasTarget: true))
        guard let claimedReply4 = coordinator.claimPendingRequest(isActiveSession: true, hasReplyTarget: true) else {
            return XCTFail("Expected reply(4) claim")
        }
        XCTAssertFalse(
            coordinator.restoreIfInterrupted(claimedProactive4, outcome: .interrupted),
            "Stale proactive(4) must not resurrect after reply(4) was already claimed"
        )
        XCTAssertNil(coordinator.pendingOpen)
        XCTAssertEqual(
            coordinator.acknowledgeReplyIfCurrent(
                request: claimedReply4,
                currentRevision: 4,
                hasTarget: true,
                completed: true
            ),
            4
        )

        // 5) Unavailable/failed and superseded outcomes never restore even for the latest claim; clearPending blocks stale restore.
        XCTAssertTrue(coordinator.noteReplyRevision(5, hasTarget: true))
        guard let claimedReply5 = coordinator.claimPendingRequest(isActiveSession: true, hasReplyTarget: true) else {
            return XCTFail("Expected reply(5) claim")
        }
        XCTAssertFalse(coordinator.restoreIfInterrupted(claimedReply5, outcome: .unavailableOrFailed))
        XCTAssertFalse(coordinator.restoreIfInterrupted(claimedReply5, outcome: .supersededOrInvalidated))
        XCTAssertTrue(coordinator.restoreIfInterrupted(claimedReply5, outcome: .interrupted))
        XCTAssertEqual(coordinator.pendingOpen, .reply(revision: 5))
        guard let reClaimedReply5 = coordinator.claimPendingRequest(isActiveSession: true, hasReplyTarget: true) else {
            return XCTFail("Expected re-claimed reply(5)")
        }
        coordinator.clearPending()
        XCTAssertFalse(coordinator.restoreIfInterrupted(reClaimedReply5, outcome: .interrupted))
        XCTAssertNil(coordinator.pendingOpen)
    }

    @MainActor
    func testWarmOpenOrchestratorDoesNotSpinOnMissingClientOrActiveFailure() async {
        let harness = WarmOpenAsyncHarness()

        // Missing client on warm reply returns .unavailableOrFailed while active and uncancelled -> must run once, never spin.
        harness.currentReplyRevision = 1
        XCTAssertTrue(harness.orchestrator.noteReplyRevision(1, hasTarget: true))
        let nilClientTask = harness.scheduleWarmOpen { kind in
            harness.beginOpen(kind)
            defer { harness.endOpen(kind) }
            return .unavailableOrFailed
        }
        await nilClientTask?.value

        XCTAssertEqual(harness.startedKinds, [.reply(revision: 1)])
        XCTAssertNil(harness.orchestrator.coordinator.pendingOpen)
        XCTAssertTrue(harness.acknowledgedRevisions.isEmpty)
        XCTAssertFalse(harness.orchestrator.hasInFlightRun)

        // Active uncancelled failure on proactive open also runs once without requeue/spin.
        XCTAssertTrue(harness.orchestrator.noteProactiveRevision(1))
        let failedProactiveTask = harness.scheduleWarmOpen { kind in
            harness.beginOpen(kind)
            defer { harness.endOpen(kind) }
            return .unavailableOrFailed
        }
        await failedProactiveTask?.value

        XCTAssertEqual(harness.startedKinds, [.reply(revision: 1), .proactive(revision: 1)])
        XCTAssertNil(harness.orchestrator.coordinator.pendingOpen)
        XCTAssertTrue(harness.acknowledgedRevisions.isEmpty)

        // Subsequent healthy warm reply still completes and acknowledges strictly once.
        harness.currentReplyRevision = 2
        XCTAssertTrue(harness.orchestrator.noteReplyRevision(2, hasTarget: true))
        let healthyTask = harness.scheduleWarmOpen { kind in
            harness.beginOpen(kind)
            defer { harness.endOpen(kind) }
            return .completed
        }
        await healthyTask?.value

        XCTAssertEqual(harness.startedKinds, [.reply(revision: 1), .proactive(revision: 1), .reply(revision: 2)])
        XCTAssertEqual(harness.acknowledgedRevisions, [2])
    }

    @MainActor
    func testWarmOpenOrchestratorDoesNotOverrideManualRetryGenerationReplacement() async {
        let harness = WarmOpenAsyncHarness()
        let gate = WarmOpenGate()

        harness.currentReplyRevision = 1
        XCTAssertTrue(harness.orchestrator.noteReplyRevision(1, hasTarget: true))

        let warmTask = harness.scheduleWarmOpen { kind in
            harness.beginOpen(kind)
            defer { harness.endOpen(kind) }
            let generation = harness.historyCoordinator.beginPrimaryLoad()
            await gate.enterAndWaitForRelease()
            guard harness.historyCoordinator.isCurrentGeneration(generation) else {
                return .supersededOrInvalidated
            }
            return .completed
        }

        await gate.waitUntilEntered()
        // User taps manual Retry, replacing the history load generation while warm open is in flight.
        let manualRetryGen = harness.historyCoordinator.beginPrimaryLoad()
        gate.release()
        await warmTask?.value

        XCTAssertEqual(harness.startedKinds, [.reply(revision: 1)], "Superseded warm open must not be reclaimed")
        XCTAssertTrue(
            harness.historyCoordinator.isCurrentGeneration(manualRetryGen),
            "Manual Retry generation must remain current and never be overridden by warm open"
        )
        XCTAssertNil(harness.orchestrator.coordinator.pendingOpen)
        XCTAssertTrue(harness.acknowledgedRevisions.isEmpty)
        XCTAssertFalse(harness.orchestrator.hasInFlightRun)
    }

    @MainActor
    func testWarmOpenOrchestratorSerializesRapidInactiveActiveAcrossDelayedUnwindAndActiveResumeDrain() async {
        let harness = WarmOpenAsyncHarness()

        // Scenario A: standalone warm open interrupted by rapid inactive -> active before old task unwinds.
        let unwindGateA = WarmOpenGate()
        let retryGateA = WarmOpenGate()
        harness.currentReplyRevision = 1
        XCTAssertTrue(harness.orchestrator.noteReplyRevision(1, hasTarget: true))
        _ = harness.scheduleWarmOpen { kind in
            harness.beginOpen(kind)
            defer { harness.endOpen(kind) }
            await unwindGateA.enterAndWaitForRelease()
            return Task.isCancelled ? .interrupted : .completed
        }
        await unwindGateA.waitUntilEntered()

        // Scene flips inactive (cancelForInactivity retains activeRunTask) then immediately active before unwind completes.
        harness.isActiveSession = false
        harness.orchestrator.cancelForInactivity()
        harness.isActiveSession = true

        let resumeTaskA = Task<Bool, Never> { @MainActor in
            await harness.runActiveResume(
                beforeDrain: {
                    harness.beforeDrainSawOldUnwindFinished = harness.finishedKinds == [.reply(revision: 1)]
                    return true
                },
                perform: { kind in
                    harness.beginOpen(kind)
                    defer { harness.endOpen(kind) }
                    await retryGateA.enterAndWaitForRelease()
                    return .completed
                }
            )
        }
        // Yield once to verify resumeTaskA is parked waiting on the unwinding warm-open task.
        await Task.yield()
        XCTAssertEqual(harness.beforeDrainCount, 0, "Active resume must await delayed unwind before beforeDrain")

        unwindGateA.release()
        await retryGateA.waitUntilEntered()
        XCTAssertTrue(harness.beforeDrainSawOldUnwindFinished, "beforeDrain must run strictly after old task unwound")
        XCTAssertEqual(harness.maxConcurrentOpens, 1, "Cancelled warm open and active resume must never overlap")
        retryGateA.release()
        let continuedA = await resumeTaskA.value

        XCTAssertTrue(continuedA)
        XCTAssertEqual(harness.acknowledgedRevisions, [1], "Interrupted then resumed reply(1) must acknowledge strictly once")
        XCTAssertNil(harness.orchestrator.coordinator.pendingOpen)
        XCTAssertFalse(harness.orchestrator.isRunningActiveResume)
        XCTAssertFalse(harness.orchestrator.hasInFlightRun)

        // Scenario B: active resume's OWN drain is interrupted by rapid inactive -> active before unwind finishes.
        let resume1UnwindGate = WarmOpenGate()
        let resume2DrainGate = WarmOpenGate()
        harness.currentReplyRevision = 2
        XCTAssertTrue(harness.orchestrator.noteReplyRevision(2, hasTarget: true))

        let resume1 = Task<Bool, Never> { @MainActor in
            await harness.runActiveResume(perform: { kind in
                harness.beginOpen(kind)
                defer { harness.endOpen(kind) }
                await resume1UnwindGate.enterAndWaitForRelease()
                return Task.isCancelled ? .interrupted : .completed
            })
        }
        await resume1UnwindGate.waitUntilEntered()

        // Rapid inactive -> active while resume1 is still draining reply(2).
        harness.isActiveSession = false
        harness.orchestrator.cancelForInactivity()
        harness.isActiveSession = true

        let resume2 = Task<Bool, Never> { @MainActor in
            await harness.runActiveResume(perform: { kind in
                harness.beginOpen(kind)
                defer { harness.endOpen(kind) }
                await resume2DrainGate.enterAndWaitForRelease()
                return .completed
            })
        }
        await Task.yield()
        XCTAssertEqual(harness.beforeDrainCount, 2, "Second active resume must await first active resume's drain unwind")

        // Release resume1; its stale defer must NOT clear resume2's handle.
        resume1UnwindGate.release()
        let continued1 = await resume1.value
        XCTAssertFalse(continued1)

        await resume2DrainGate.waitUntilEntered()
        XCTAssertTrue(harness.orchestrator.isRunningActiveResume, "Stale resume1 defer must not clear resume2 activeResumeRunID")
        XCTAssertTrue(harness.orchestrator.hasInFlightRun, "Stale resume1 defer must not clear resume2 activeRunTask")
        XCTAssertEqual(harness.maxConcurrentOpens, 1, "Active resume drains must stay strictly serialized")

        resume2DrainGate.release()
        let continued2 = await resume2.value
        XCTAssertTrue(continued2)
        XCTAssertEqual(harness.acknowledgedRevisions, [1, 2])
        XCTAssertNil(harness.orchestrator.coordinator.pendingOpen)
        XCTAssertFalse(harness.orchestrator.isRunningActiveResume)
        XCTAssertFalse(harness.orchestrator.hasInFlightRun)
    }

    @MainActor
    func testWarmOpenOrchestratorCrossKindReplacementBothOrdersWithEqualRevisionsAndTeardown() async {
        let harness = WarmOpenAsyncHarness()

        // Order 1: reply(1) claimed -> proactive(1) (equal numeric revision) supersedes it in flight.
        let reply1Gate = WarmOpenGate()
        let proactive1Gate = WarmOpenGate()
        harness.currentReplyRevision = 1
        XCTAssertTrue(harness.orchestrator.noteReplyRevision(1, hasTarget: true))
        _ = harness.scheduleWarmOpen { kind in
            harness.beginOpen(kind)
            defer { harness.endOpen(kind) }
            await reply1Gate.enterAndWaitForRelease()
            // Even if the superseded request returns .completed or .interrupted, it must never ack or restore.
            return Task.isCancelled ? .interrupted : .completed
        }
        await reply1Gate.waitUntilEntered()

        XCTAssertTrue(harness.orchestrator.noteProactiveRevision(1))
        let proactive1Task = harness.scheduleWarmOpen { kind in
            harness.beginOpen(kind)
            defer { harness.endOpen(kind) }
            await proactive1Gate.enterAndWaitForRelease()
            return .completed
        }

        reply1Gate.release()
        await proactive1Gate.waitUntilEntered()
        XCTAssertEqual(harness.maxConcurrentOpens, 1)
        XCTAssertTrue(harness.acknowledgedRevisions.isEmpty, "Superseded reply(1) must not acknowledge")
        proactive1Gate.release()
        await proactive1Task?.value
        XCTAssertNil(harness.orchestrator.coordinator.pendingOpen)
        XCTAssertEqual(harness.finishedKinds, [.reply(revision: 1), .proactive(revision: 1)])

        // Order 2: proactive(2) claimed -> reply(2) (equal numeric revision) supersedes it in flight.
        let proactive2Gate = WarmOpenGate()
        let reply2Gate = WarmOpenGate()
        XCTAssertTrue(harness.orchestrator.noteProactiveRevision(2))
        _ = harness.scheduleWarmOpen { kind in
            harness.beginOpen(kind)
            defer { harness.endOpen(kind) }
            await proactive2Gate.enterAndWaitForRelease()
            return .interrupted
        }
        await proactive2Gate.waitUntilEntered()

        harness.currentReplyRevision = 2
        XCTAssertTrue(harness.orchestrator.noteReplyRevision(2, hasTarget: true))
        let reply2Task = harness.scheduleWarmOpen { kind in
            harness.beginOpen(kind)
            defer { harness.endOpen(kind) }
            await reply2Gate.enterAndWaitForRelease()
            return .completed
        }

        proactive2Gate.release()
        await reply2Gate.waitUntilEntered()
        XCTAssertEqual(harness.maxConcurrentOpens, 1)
        reply2Gate.release()
        await reply2Task?.value

        XCTAssertEqual(harness.acknowledgedRevisions, [2], "Newer reply(2) must acknowledge strictly once")
        XCTAssertNil(harness.orchestrator.coordinator.pendingOpen, "Superseded proactive(2) must not resurrect")
        XCTAssertEqual(
            harness.finishedKinds,
            [.reply(revision: 1), .proactive(revision: 1), .proactive(revision: 2), .reply(revision: 2)]
        )

        // Teardown / invalidation during delayed unwind prevents stale restoration and acknowledgement.
        let teardownGate = WarmOpenGate()
        harness.currentReplyRevision = 3
        XCTAssertTrue(harness.orchestrator.noteReplyRevision(3, hasTarget: true))
        let teardownTask = harness.scheduleWarmOpen { kind in
            harness.beginOpen(kind)
            defer { harness.endOpen(kind) }
            await teardownGate.enterAndWaitForRelease()
            return .interrupted
        }
        await teardownGate.waitUntilEntered()

        harness.isActiveSession = false
        harness.isSessionInvalidated = true
        harness.orchestrator.teardown()
        teardownGate.release()
        await teardownTask?.value

        XCTAssertNil(harness.orchestrator.coordinator.pendingOpen, "Teardown must block late restoration")
        XCTAssertEqual(harness.acknowledgedRevisions, [2], "Teardown must prevent acknowledgement of unwinding reply(3)")
        XCTAssertFalse(harness.orchestrator.hasInFlightRun)
    }

    @MainActor
    private final class ColdOpenTestState {
        var openingReplyTarget: String?
        var replyOpenRevision: Int
        var acknowledgedRevisions: [Int] = []
        var appliedTargetIDs: [String] = []
        var openedKinds: [ChatWarmOpenKind] = []
        var historyCoordinator = ChatHistoryLoadCoordinator()
        var didLoad = false
        var modelReplyTarget: String?
        var needsPostLoadResumeRecovery = false
        var isActiveSession = true
        var isObservationSuspended = false
        var isSessionInvalidated = false
        var postLoadResumeCount = 0
        var coldAttempts = 0
        var remountLoadedPlainHistory = false

        init(openingReplyTarget: String?, replyOpenRevision: Int) {
            self.openingReplyTarget = openingReplyTarget
            self.replyOpenRevision = replyOpenRevision
            self.modelReplyTarget = openingReplyTarget
        }

        func acknowledge(_ revision: Int) {
            acknowledgedRevisions.append(revision)
            if replyOpenRevision == revision {
                openingReplyTarget = nil
            }
        }
    }

    @MainActor
    func testColdOpenReplyInterruptionAfterTargetAppliedAcknowledgesOnceAndPreventsTabReturnResurrection() async {
        // Simulates ContentView.openingReplyTarget + ChatWarmOpenOrchestrator + ChatHistoryLoadCoordinator.
        let state = ColdOpenTestState(openingReplyTarget: "reply-1", replyOpenRevision: 1)
        let orchestrator = ChatWarmOpenOrchestrator(initialReplyRevision: 1, initialProactiveRevision: 0)
        let postLoadGate = WarmOpenGate()

        let coldResume = Task<Bool, Never> { @MainActor in
            await orchestrator.runActiveResume(
                isActiveSession: { state.isActiveSession },
                isObservationSuspended: { state.isObservationSuspended },
                isSessionInvalidated: { state.isSessionInvalidated },
                hasReplyTarget: { state.openingReplyTarget != nil },
                currentReplyRevision: { state.replyOpenRevision },
                beforeDrain: {
                    guard !state.didLoad else { return true }
                    let outcome = await orchestrator.runColdPrimaryLoad(
                        isSessionInvalidated: { state.isSessionInvalidated },
                        hasReplyTarget: { state.openingReplyTarget != nil },
                        currentReplyRevision: { state.replyOpenRevision },
                        clearInitialReplyTarget: { state.modelReplyTarget = nil },
                        loadPrimary: { onReplyTargetApplied in
                            state.didLoad = true
                            let generation = state.historyCoordinator.beginPrimaryLoad()
                            var completedHistoryLoad = false
                            let initialTarget = state.modelReplyTarget
                            defer {
                                let cleanup = state.historyCoordinator.finishPrimaryLoad(
                                    generation,
                                    completed: completedHistoryLoad,
                                    isObservationSuspended: state.isObservationSuspended,
                                    hasActiveSharedPreAckSubmission: false,
                                    isSessionValid: !state.isSessionInvalidated
                                )
                                if cleanup.allowInitialLoadRetry {
                                    state.didLoad = false
                                    if state.modelReplyTarget == nil, let initialTarget {
                                        state.modelReplyTarget = initialTarget
                                    }
                                }
                            }
                            if let target = state.modelReplyTarget {
                                state.modelReplyTarget = nil
                                state.appliedTargetIDs.append(target)
                                completedHistoryLoad = true
                                onReplyTargetApplied()
                            }
                            state.historyCoordinator.endPrimaryLoad(generation)
                            // Pause during post-load reattach/refresh await (Build 232 interruption window).
                            await postLoadGate.enterAndWaitForRelease()
                            guard state.historyCoordinator.canContinuePrimaryLoad(
                                generation,
                                taskCancelled: Task.isCancelled,
                                isObservationSuspended: state.isObservationSuspended,
                                isSessionValid: !state.isSessionInvalidated
                            ) else {
                                state.needsPostLoadResumeRecovery = true
                                return .interrupted
                            }
                            state.needsPostLoadResumeRecovery = false
                            return .completed
                        },
                        onReplyAcknowledged: { state.acknowledge($0) }
                    )
                    return outcome == .completed || outcome == .unavailableOrFailed
                },
                perform: { _ in .completed },
                onReplyAcknowledged: { state.acknowledge($0) }
            )
        }

        // Wait until target page/focus have been applied and execution is inside the post-load await.
        await postLoadGate.waitUntilEntered()
        XCTAssertEqual(state.appliedTargetIDs, ["reply-1"])
        XCTAssertEqual(state.acknowledgedRevisions, [1], "Valid cold target application must acknowledge immediately once")
        XCTAssertNil(state.openingReplyTarget, "ContentView.openingReplyTarget must clear at valid target application")

        // Interrupt during post-load await (background/inactive).
        state.isActiveSession = false
        state.isObservationSuspended = true
        orchestrator.cancelForInactivity()
        postLoadGate.release()
        let firstContinued = await coldResume.value
        XCTAssertFalse(firstContinued)
        XCTAssertTrue(state.didLoad, "Completed target load keeps didLoad true after post-load interruption")
        XCTAssertNil(state.modelReplyTarget)
        XCTAssertTrue(state.needsPostLoadResumeRecovery)
        XCTAssertNil(orchestrator.coordinator.pendingOpen)

        // Resume active session: should complete post-load recovery without re-loading or re-acknowledging target.
        state.isActiveSession = true
        state.isObservationSuspended = false
        let resumed = await orchestrator.runActiveResume(
            isActiveSession: { state.isActiveSession },
            isObservationSuspended: { state.isObservationSuspended },
            isSessionInvalidated: { state.isSessionInvalidated },
            hasReplyTarget: { state.openingReplyTarget != nil },
            currentReplyRevision: { state.replyOpenRevision },
            beforeDrain: {
                XCTAssertTrue(state.didLoad)
                if state.needsPostLoadResumeRecovery {
                    state.postLoadResumeCount += 1
                    state.needsPostLoadResumeRecovery = false
                }
                return true
            },
            perform: { _ in
                XCTFail("No warm open should run on resume after cold target was already applied")
                return .completed
            },
            onReplyAcknowledged: { state.acknowledge($0) }
        )
        XCTAssertTrue(resumed)
        XCTAssertEqual(state.postLoadResumeCount, 1)
        XCTAssertEqual(state.appliedTargetIDs, ["reply-1"])
        XCTAssertEqual(state.acknowledgedRevisions, [1], "Resume after post-application interruption must never duplicate acknowledgement")

        // Leave Chat tab and remount Chat later: openingReplyTarget is already nil, so old target never resurrects.
        orchestrator.teardown()
        let remountOrchestrator = ChatWarmOpenOrchestrator(
            initialReplyRevision: state.replyOpenRevision,
            initialProactiveRevision: 0
        )
        state.modelReplyTarget = state.openingReplyTarget
        let remounted = await remountOrchestrator.runActiveResume(
            isActiveSession: { true },
            isObservationSuspended: { false },
            isSessionInvalidated: { false },
            hasReplyTarget: { state.openingReplyTarget != nil },
            currentReplyRevision: { state.replyOpenRevision },
            beforeDrain: {
                let outcome = await remountOrchestrator.runColdPrimaryLoad(
                    isSessionInvalidated: { false },
                    hasReplyTarget: { state.openingReplyTarget != nil },
                    currentReplyRevision: { state.replyOpenRevision },
                    clearInitialReplyTarget: { state.modelReplyTarget = nil },
                    loadPrimary: { onReplyTargetApplied in
                        if let target = state.modelReplyTarget {
                            state.appliedTargetIDs.append(target)
                            onReplyTargetApplied()
                        } else {
                            state.remountLoadedPlainHistory = true
                        }
                        return .completed
                    },
                    onReplyAcknowledged: { state.acknowledge($0) }
                )
                return outcome == .completed
            },
            perform: { _ in .completed },
            onReplyAcknowledged: { state.acknowledge($0) }
        )
        XCTAssertTrue(remounted)
        XCTAssertTrue(state.remountLoadedPlainHistory)
        XCTAssertEqual(state.appliedTargetIDs, ["reply-1"], "Tab return must never reopen the already-applied cold notification")
        XCTAssertEqual(state.acknowledgedRevisions, [1])
    }

    @MainActor
    func testColdOpenReplyPreApplicationInterruptionRetriesSerializedAndSupersessionClearsStaleColdTarget() async {
        // Part A: pre-application interruption leaves target unacknowledged, resets didLoad, and retries serialized on resume.
        let stateA = ColdOpenTestState(openingReplyTarget: "reply-1", replyOpenRevision: 1)
        let orchestratorA = ChatWarmOpenOrchestrator(initialReplyRevision: 1, initialProactiveRevision: 0)
        let fetchGateA = WarmOpenGate()

        let attempt1 = Task<Bool, Never> { @MainActor in
            await orchestratorA.runActiveResume(
                isActiveSession: { stateA.isActiveSession },
                isObservationSuspended: { false },
                isSessionInvalidated: { false },
                hasReplyTarget: { stateA.openingReplyTarget != nil },
                currentReplyRevision: { stateA.replyOpenRevision },
                beforeDrain: {
                    guard !stateA.didLoad else { return true }
                    let outcome = await orchestratorA.runColdPrimaryLoad(
                        isSessionInvalidated: { false },
                        hasReplyTarget: { stateA.openingReplyTarget != nil },
                        currentReplyRevision: { stateA.replyOpenRevision },
                        clearInitialReplyTarget: { stateA.modelReplyTarget = nil },
                        loadPrimary: { onReplyTargetApplied in
                            stateA.coldAttempts += 1
                            stateA.didLoad = true
                            let generation = stateA.historyCoordinator.beginPrimaryLoad()
                            var completedHistoryLoad = false
                            let initialTarget = stateA.modelReplyTarget
                            defer {
                                let cleanup = stateA.historyCoordinator.finishPrimaryLoad(
                                    generation,
                                    completed: completedHistoryLoad,
                                    isObservationSuspended: false,
                                    hasActiveSharedPreAckSubmission: false,
                                    isSessionValid: true
                                )
                                if cleanup.allowInitialLoadRetry {
                                    stateA.didLoad = false
                                    if stateA.modelReplyTarget == nil, let initialTarget {
                                        stateA.modelReplyTarget = initialTarget
                                    }
                                }
                            }
                            if let target = stateA.modelReplyTarget {
                                stateA.modelReplyTarget = nil
                                await fetchGateA.enterAndWaitForRelease()
                                guard !Task.isCancelled else { return .interrupted }
                                stateA.appliedTargetIDs.append(target)
                                completedHistoryLoad = true
                                onReplyTargetApplied()
                            }
                            return .completed
                        },
                        onReplyAcknowledged: { stateA.acknowledge($0) }
                    )
                    return outcome == .completed
                },
                perform: { _ in .completed },
                onReplyAcknowledged: { stateA.acknowledge($0) }
            )
        }

        await fetchGateA.waitUntilEntered()
        // Rapid inactive -> active while attempt 1 is still fetching before application.
        stateA.isActiveSession = false
        orchestratorA.cancelForInactivity()
        stateA.isActiveSession = true

        let attempt2 = Task<Bool, Never> { @MainActor in
            await orchestratorA.runActiveResume(
                isActiveSession: { stateA.isActiveSession },
                isObservationSuspended: { false },
                isSessionInvalidated: { false },
                hasReplyTarget: { stateA.openingReplyTarget != nil },
                currentReplyRevision: { stateA.replyOpenRevision },
                beforeDrain: {
                    guard !stateA.didLoad else { return true }
                    let outcome = await orchestratorA.runColdPrimaryLoad(
                        isSessionInvalidated: { false },
                        hasReplyTarget: { stateA.openingReplyTarget != nil },
                        currentReplyRevision: { stateA.replyOpenRevision },
                        clearInitialReplyTarget: { stateA.modelReplyTarget = nil },
                        loadPrimary: { onReplyTargetApplied in
                            stateA.coldAttempts += 1
                            stateA.didLoad = true
                            let generation = stateA.historyCoordinator.beginPrimaryLoad()
                            var completedHistoryLoad = false
                            let initialTarget = stateA.modelReplyTarget
                            defer {
                                let cleanup = stateA.historyCoordinator.finishPrimaryLoad(
                                    generation,
                                    completed: completedHistoryLoad,
                                    isObservationSuspended: false,
                                    hasActiveSharedPreAckSubmission: false,
                                    isSessionValid: true
                                )
                                if cleanup.allowInitialLoadRetry {
                                    stateA.didLoad = false
                                    if stateA.modelReplyTarget == nil, let initialTarget {
                                        stateA.modelReplyTarget = initialTarget
                                    }
                                }
                            }
                            if let target = stateA.modelReplyTarget {
                                stateA.modelReplyTarget = nil
                                stateA.appliedTargetIDs.append(target)
                                completedHistoryLoad = true
                                onReplyTargetApplied()
                            }
                            return .completed
                        },
                        onReplyAcknowledged: { stateA.acknowledge($0) }
                    )
                    return outcome == .completed
                },
                perform: { _ in .completed },
                onReplyAcknowledged: { stateA.acknowledge($0) }
            )
        }

        await Task.yield()
        XCTAssertEqual(stateA.coldAttempts, 1, "Retry must wait for pre-application interrupted cold load to unwind")
        XCTAssertTrue(stateA.acknowledgedRevisions.isEmpty, "Pre-application interruption must never acknowledge")
        XCTAssertEqual(stateA.openingReplyTarget, "reply-1")

        fetchGateA.release()
        let continued1 = await attempt1.value
        let continued2 = await attempt2.value
        XCTAssertFalse(continued1)
        XCTAssertTrue(continued2)
        XCTAssertEqual(stateA.coldAttempts, 2)
        XCTAssertEqual(stateA.appliedTargetIDs, ["reply-1"])
        XCTAssertEqual(stateA.acknowledgedRevisions, [1], "Serialized retry must acknowledge cold target strictly once")
        XCTAssertNil(stateA.openingReplyTarget)

        // Part B: pre-application interruption followed by newer reply (rev 2) while inactive clears stale cold target.
        let stateB = ColdOpenTestState(openingReplyTarget: "reply-old", replyOpenRevision: 1)
        let orchestratorB = ChatWarmOpenOrchestrator(initialReplyRevision: 1, initialProactiveRevision: 0)

        // Newer reply arrives while inactive after pre-application interruption (didLoad still false).
        stateB.openingReplyTarget = "reply-new"
        stateB.replyOpenRevision = 2
        XCTAssertTrue(orchestratorB.noteReplyRevision(2, hasTarget: true))

        let resumedB = await orchestratorB.runActiveResume(
            isActiveSession: { true },
            isObservationSuspended: { false },
            isSessionInvalidated: { false },
            hasReplyTarget: { stateB.openingReplyTarget != nil },
            currentReplyRevision: { stateB.replyOpenRevision },
            beforeDrain: {
                let outcome = await orchestratorB.runColdPrimaryLoad(
                    isSessionInvalidated: { false },
                    hasReplyTarget: { stateB.openingReplyTarget != nil },
                    currentReplyRevision: { stateB.replyOpenRevision },
                    clearInitialReplyTarget: { stateB.modelReplyTarget = nil },
                    loadPrimary: { onReplyTargetApplied in
                        if let stale = stateB.modelReplyTarget {
                            stateB.appliedTargetIDs.append(stale)
                            onReplyTargetApplied()
                        }
                        return .completed
                    },
                    onReplyAcknowledged: { stateB.acknowledge($0) }
                )
                return outcome == .completed
            },
            perform: { kind in
                if case .reply = kind, let target = stateB.openingReplyTarget {
                    stateB.appliedTargetIDs.append(target)
                }
                return .completed
            },
            onReplyAcknowledged: { stateB.acknowledge($0) }
        )
        XCTAssertTrue(resumedB)
        XCTAssertEqual(stateB.appliedTargetIDs, ["reply-new"], "Superseded cold target must be cleared and never loaded")
        XCTAssertEqual(stateB.acknowledgedRevisions, [2], "Only the newer warm reply revision must be acknowledged once")
        XCTAssertNil(stateB.openingReplyTarget)

        // Part C: pre-application interruption followed by equal-revision proactive (rev 1) clears stale cold target.
        let stateC = ColdOpenTestState(openingReplyTarget: "reply-old", replyOpenRevision: 1)
        let orchestratorC = ChatWarmOpenOrchestrator(initialReplyRevision: 1, initialProactiveRevision: 0)
        stateC.openingReplyTarget = nil
        XCTAssertTrue(orchestratorC.noteProactiveRevision(1))

        let resumedC = await orchestratorC.runActiveResume(
            isActiveSession: { true },
            isObservationSuspended: { false },
            isSessionInvalidated: { false },
            hasReplyTarget: { stateC.openingReplyTarget != nil },
            currentReplyRevision: { stateC.replyOpenRevision },
            beforeDrain: {
                let outcome = await orchestratorC.runColdPrimaryLoad(
                    isSessionInvalidated: { false },
                    hasReplyTarget: { stateC.openingReplyTarget != nil },
                    currentReplyRevision: { stateC.replyOpenRevision },
                    clearInitialReplyTarget: { stateC.modelReplyTarget = nil },
                    loadPrimary: { onReplyTargetApplied in
                        if stateC.modelReplyTarget != nil {
                            XCTFail("Stale cold target must be cleared before load when proactive superseded it")
                            onReplyTargetApplied()
                        }
                        return .completed
                    },
                    onReplyAcknowledged: { stateC.acknowledge($0) }
                )
                return outcome == .completed
            },
            perform: { kind in
                stateC.openedKinds.append(kind)
                return .completed
            },
            onReplyAcknowledged: { stateC.acknowledge($0) }
        )
        XCTAssertTrue(resumedC)
        XCTAssertEqual(stateC.openedKinds, [.proactive(revision: 1)])
        XCTAssertTrue(stateC.acknowledgedRevisions.isEmpty, "Proactive supersession must never acknowledge superseded cold reply")
    }

    @MainActor
    func testColdOpenReplyRejectsAcknowledgementOnErrorStaleGenerationSupersessionAndInvalidationWhileRetrySucceedsOnce() async {
        // 1. Error / unavailable does not acknowledge; subsequent manual Retry acknowledges strictly once.
        let errorState = ColdOpenTestState(openingReplyTarget: "reply-1", replyOpenRevision: 1)
        let orchestratorError = ChatWarmOpenOrchestrator(initialReplyRevision: 1, initialProactiveRevision: 0)

        let failedOutcome = await orchestratorError.runColdPrimaryLoad(
            isSessionInvalidated: { false },
            hasReplyTarget: { errorState.openingReplyTarget != nil },
            currentReplyRevision: { errorState.replyOpenRevision },
            clearInitialReplyTarget: { errorState.modelReplyTarget = nil },
            loadPrimary: { _ in .unavailableOrFailed },
            onReplyAcknowledged: { errorState.acknowledge($0) }
        )
        XCTAssertEqual(failedOutcome, .unavailableOrFailed)
        XCTAssertEqual(errorState.modelReplyTarget, "reply-1")
        XCTAssertTrue(errorState.acknowledgedRevisions.isEmpty, "Failed/unavailable cold reply load must never acknowledge")
        XCTAssertEqual(errorState.openingReplyTarget, "reply-1")

        let retryAck = orchestratorError.acknowledgeColdReplyIfCurrent(
            isSessionInvalidated: { false },
            hasReplyTarget: { errorState.openingReplyTarget != nil },
            currentReplyRevision: { errorState.replyOpenRevision },
            onReplyAcknowledged: { errorState.acknowledge($0) }
        )
        XCTAssertEqual(retryAck, 1)
        XCTAssertEqual(errorState.acknowledgedRevisions, [1])
        XCTAssertNil(errorState.openingReplyTarget)
        // Second acknowledgement is strictly rejected.
        let duplicateAck = orchestratorError.acknowledgeColdReplyIfCurrent(
            isSessionInvalidated: { false },
            hasReplyTarget: { true },
            currentReplyRevision: { errorState.replyOpenRevision },
            onReplyAcknowledged: { errorState.acknowledge($0) }
        )
        XCTAssertNil(duplicateAck)
        XCTAssertEqual(errorState.acknowledgedRevisions, [1])

        // 2. Stale generation (manual Retry replaces generation in flight) never acknowledges cold target.
        let genState = ColdOpenTestState(openingReplyTarget: "reply-1", replyOpenRevision: 1)
        let orchestratorGen = ChatWarmOpenOrchestrator(initialReplyRevision: 1, initialProactiveRevision: 0)
        let genGate = WarmOpenGate()

        let staleColdTask = Task<ChatWarmOpenOutcome, Never> { @MainActor in
            await orchestratorGen.runColdPrimaryLoad(
                isSessionInvalidated: { false },
                hasReplyTarget: { true },
                currentReplyRevision: { 1 },
                clearInitialReplyTarget: {},
                loadPrimary: { onReplyTargetApplied in
                    let gen = genState.historyCoordinator.beginPrimaryLoad()
                    await genGate.enterAndWaitForRelease()
                    guard genState.historyCoordinator.isCurrentGeneration(gen) else {
                        return .supersededOrInvalidated
                    }
                    onReplyTargetApplied()
                    return .completed
                },
                onReplyAcknowledged: { genState.acknowledge($0) }
            )
        }
        await genGate.waitUntilEntered()
        let retryGen = genState.historyCoordinator.beginPrimaryLoad()
        genGate.release()
        let staleOutcome = await staleColdTask.value
        XCTAssertEqual(staleOutcome, .supersededOrInvalidated)
        XCTAssertTrue(genState.historyCoordinator.isCurrentGeneration(retryGen))
        XCTAssertTrue(genState.acknowledgedRevisions.isEmpty, "Stale generation must never acknowledge")

        // 3. In-flight supersession by newer proactive blocks acknowledgement even if callback fires.
        let proactiveState = ColdOpenTestState(openingReplyTarget: "reply-1", replyOpenRevision: 1)
        let orchestratorProactive = ChatWarmOpenOrchestrator(initialReplyRevision: 1, initialProactiveRevision: 0)
        let proactiveGate = WarmOpenGate()
        let proactiveColdTask = Task<ChatWarmOpenOutcome, Never> { @MainActor in
            await orchestratorProactive.runColdPrimaryLoad(
                isSessionInvalidated: { false },
                hasReplyTarget: { true },
                currentReplyRevision: { 1 },
                clearInitialReplyTarget: {},
                loadPrimary: { onReplyTargetApplied in
                    await proactiveGate.enterAndWaitForRelease()
                    onReplyTargetApplied()
                    return .completed
                },
                onReplyAcknowledged: { proactiveState.acknowledge($0) }
            )
        }
        await proactiveGate.waitUntilEntered()
        XCTAssertTrue(orchestratorProactive.noteProactiveRevision(1))
        proactiveGate.release()
        _ = await proactiveColdTask.value
        XCTAssertTrue(proactiveState.acknowledgedRevisions.isEmpty, "In-flight proactive supersession must block cold reply acknowledgement")

        // 4. Session invalidation / sign-out blocks acknowledgement even if callback fires.
        let invalidState = ColdOpenTestState(openingReplyTarget: "reply-1", replyOpenRevision: 1)
        let orchestratorInvalid = ChatWarmOpenOrchestrator(initialReplyRevision: 1, initialProactiveRevision: 0)
        let invalidGate = WarmOpenGate()
        let invalidColdTask = Task<ChatWarmOpenOutcome, Never> { @MainActor in
            await orchestratorInvalid.runColdPrimaryLoad(
                isSessionInvalidated: { invalidState.isSessionInvalidated },
                hasReplyTarget: { true },
                currentReplyRevision: { 1 },
                clearInitialReplyTarget: {},
                loadPrimary: { onReplyTargetApplied in
                    await invalidGate.enterAndWaitForRelease()
                    onReplyTargetApplied()
                    return .supersededOrInvalidated
                },
                onReplyAcknowledged: { invalidState.acknowledge($0) }
            )
        }
        await invalidGate.waitUntilEntered()
        invalidState.isSessionInvalidated = true
        invalidGate.release()
        _ = await invalidColdTask.value
        XCTAssertTrue(invalidState.acknowledgedRevisions.isEmpty, "Sign-out / session invalidation must block cold reply acknowledgement")
    }

    @MainActor
    private final class HandoffRecoveryHarness {
        var openingReplyTarget: String?
        var replyOpenRevision: Int
        var modelReplyTarget: String?
        var historyCoordinator = ChatHistoryLoadCoordinator()
        var didLoad = false
        var isReadyForHandoff = false
        var isAwaitingSharedSubmission = false
        var needsPostLoadResumeRecovery = false
        var isActiveSession = true
        var isObservationSuspended = false
        var isSessionInvalidated = false
        var hasPendingDispatchedSubmission = true
        var pendingHandoff: String?
        var sentHandoffPrompts: [String] = []
        var acknowledgedRevisions: [Int] = []
        var events: [String] = []
        var activityRefreshCount = 0

        init(openingReplyTarget: String?, replyOpenRevision: Int) {
            self.openingReplyTarget = openingReplyTarget
            self.replyOpenRevision = replyOpenRevision
            self.modelReplyTarget = openingReplyTarget
        }

        var isSessionValid: Bool { !isSessionInvalidated }

        func acknowledge(_ revision: Int) {
            acknowledgedRevisions.append(revision)
            events.append("ack-\(revision)")
            if replyOpenRevision == revision {
                openingReplyTarget = nil
            }
        }

        /// Mirrors JarvisChatScreen's handoff `.task(id:)` gate (`isActiveSession && isReadyForHandoff && !isAwaitingSharedSubmission`).
        func evaluateHandoffGate() {
            guard isActiveSession,
                  isSessionValid,
                  isReadyForHandoff,
                  !isAwaitingSharedSubmission,
                  let prompt = pendingHandoff else { return }
            pendingHandoff = nil
            sentHandoffPrompts.append(prompt)
            events.append("handoff-post:\(prompt)")
        }

        func invalidateSession() {
            isSessionInvalidated = true
            isActiveSession = false
            isReadyForHandoff = false
            needsPostLoadResumeRecovery = false
            historyCoordinator.invalidate()
        }
    }

    @MainActor
    func testColdLoadInactiveInterruptionBeforeRecoveryBlocksPendingHandoffUntilResumeSettlesAndPreservesRefreshOnlyReadiness() async {
        // Scenario 1: Cold load applies reply target (acked once), then .inactive cancels during delayed
        // reconciliation while isObservationSuspended stays false. Pending handoff at .inactive -> .active
        // must stay blocked until ChatResumeCoordinator finishes reconciliation, then send once with no duplicate ack.
        do {
            let state = HandoffRecoveryHarness(openingReplyTarget: "reply-1", replyOpenRevision: 1)
            let orchestrator = ChatWarmOpenOrchestrator(initialReplyRevision: 1, initialProactiveRevision: 0)
            let coldReconcileGate = WarmOpenGate()
            let resumeReconcileGate = WarmOpenGate()

            let coldTask = Task<Bool, Never> { @MainActor in
                await orchestrator.runActiveResume(
                    isActiveSession: { state.isActiveSession },
                    isObservationSuspended: { state.isObservationSuspended },
                    isSessionInvalidated: { state.isSessionInvalidated },
                    hasReplyTarget: { state.openingReplyTarget != nil },
                    currentReplyRevision: { state.replyOpenRevision },
                    beforeDrain: {
                        guard !state.didLoad else { return true }
                        let outcome = await orchestrator.runColdPrimaryLoad(
                            isSessionInvalidated: { state.isSessionInvalidated },
                            hasReplyTarget: { state.openingReplyTarget != nil },
                            currentReplyRevision: { state.replyOpenRevision },
                            clearInitialReplyTarget: { state.modelReplyTarget = nil },
                            loadPrimary: { onReplyTargetApplied in
                                state.didLoad = true
                                let generation = state.historyCoordinator.beginPrimaryLoad()
                                var completedHistoryLoad = false
                                var recoverySettled = false
                                defer {
                                    let cleanup = state.historyCoordinator.finishPrimaryLoad(
                                        generation,
                                        completed: completedHistoryLoad,
                                        isObservationSuspended: state.isObservationSuspended,
                                        hasActiveSharedPreAckSubmission: state.isAwaitingSharedSubmission,
                                        isSessionValid: state.isSessionValid,
                                        recoverySettled: recoverySettled,
                                        taskCancelled: Task.isCancelled,
                                        needsPostLoadResumeRecovery: state.needsPostLoadResumeRecovery
                                    )
                                    if cleanup.markReadyForHandoff {
                                        state.isReadyForHandoff = true
                                        state.evaluateHandoffGate()
                                    }
                                }
                                if let target = state.modelReplyTarget {
                                    state.modelReplyTarget = nil
                                    state.events.append("apply-\(target)")
                                    completedHistoryLoad = true
                                    onReplyTargetApplied()
                                }
                                state.historyCoordinator.endPrimaryLoad(generation)
                                // Delayed post-load reconciliation before readiness is eligible.
                                await coldReconcileGate.enterAndWaitForRelease()
                                guard state.historyCoordinator.canContinuePrimaryLoad(
                                    generation,
                                    taskCancelled: Task.isCancelled,
                                    isObservationSuspended: state.isObservationSuspended,
                                    isSessionValid: state.isSessionValid
                                ) else {
                                    if state.isSessionValid && state.historyCoordinator.isCurrentGeneration(generation) {
                                        state.needsPostLoadResumeRecovery = true
                                        return .interrupted
                                    }
                                    return .supersededOrInvalidated
                                }
                                recoverySettled = true
                                state.isReadyForHandoff = true
                                state.evaluateHandoffGate()
                                return .completed
                            },
                            onReplyAcknowledged: { state.acknowledge($0) }
                        )
                        return outcome == .completed || outcome == .unavailableOrFailed
                    },
                    perform: { _ in .completed },
                    onReplyAcknowledged: { state.acknowledge($0) }
                )
            }

            await coldReconcileGate.waitUntilEntered()
            XCTAssertEqual(state.acknowledgedRevisions, [1])
            XCTAssertNil(state.openingReplyTarget)
            XCTAssertFalse(state.isReadyForHandoff)

            // Transition to .inactive (NOT .background): isObservationSuspended stays false while Task is cancelled.
            state.isActiveSession = false
            XCTAssertFalse(state.isObservationSuspended)
            orchestrator.cancelForInactivity()
            coldReconcileGate.release()
            let coldContinued = await coldTask.value

            XCTAssertFalse(coldContinued)
            XCTAssertTrue(state.didLoad)
            XCTAssertTrue(state.needsPostLoadResumeRecovery)
            XCTAssertFalse(state.isReadyForHandoff, "defer cleanup must not mark handoff ready before recovery settles")

            // Pending prompt arrives and scene flips .inactive -> .active.
            state.pendingHandoff = "Follow-up after reconcile"
            state.isActiveSession = true
            state.evaluateHandoffGate()
            XCTAssertTrue(state.sentHandoffPrompts.isEmpty, "Pending handoff must not POST before resume reconciles")

            let resumeTask = Task<Bool, Never> { @MainActor in
                await orchestrator.runActiveResume(
                    isActiveSession: { state.isActiveSession },
                    isObservationSuspended: { state.isObservationSuspended },
                    isSessionInvalidated: { state.isSessionInvalidated },
                    hasReplyTarget: { state.openingReplyTarget != nil },
                    currentReplyRevision: { state.replyOpenRevision },
                    beforeDrain: {
                        XCTAssertTrue(state.didLoad)
                        guard state.needsPostLoadResumeRecovery || !state.isReadyForHandoff else { return true }
                        let outcome = await ChatResumeCoordinator.run(
                            isSessionValid: { state.isSessionValid },
                            isObservationSuspended: { state.isObservationSuspended },
                            isSending: { false },
                            cancelledObservationTask: { nil },
                            unwindingObservationTask: { nil },
                            waitForSharedPreAckHandoff: {},
                            adoptRecovery: {},
                            hasPendingDispatchedSubmission: { state.hasPendingDispatchedSubmission },
                            resolvePendingDispatchedSubmission: {
                                await resumeReconcileGate.enterAndWaitForRelease()
                                guard !Task.isCancelled, state.isSessionValid else { return }
                                state.hasPendingDispatchedSubmission = false
                                state.events.append("reconcile-resolved")
                            },
                            reattachActiveTurn: { .noActiveTurn },
                            refreshHistory: { _ in },
                            markReadyForHandoffIfEligible: {
                                if state.isSessionValid
                                    && !Task.isCancelled
                                    && !state.isObservationSuspended
                                    && state.didLoad
                                    && !state.isReadyForHandoff
                                    && !state.isAwaitingSharedSubmission {
                                    state.isReadyForHandoff = true
                                    state.evaluateHandoffGate()
                                }
                            },
                            refreshActivity: {
                                state.activityRefreshCount += 1
                            }
                        )
                        if outcome != .aborted,
                           state.isSessionValid,
                           !Task.isCancelled,
                           !state.isObservationSuspended,
                           !state.isAwaitingSharedSubmission,
                           state.isReadyForHandoff {
                            state.needsPostLoadResumeRecovery = false
                        }
                        return !Task.isCancelled && state.isActiveSession && !state.isObservationSuspended
                    },
                    perform: { _ in .completed },
                    onReplyAcknowledged: { state.acknowledge($0) }
                )
            }

            // While resume reconciliation is still in flight, pending handoff must remain blocked (no early POST).
            await resumeReconcileGate.waitUntilEntered()
            state.evaluateHandoffGate()
            XCTAssertFalse(state.isReadyForHandoff)
            XCTAssertTrue(state.sentHandoffPrompts.isEmpty, "Handoff must remain blocked during in-flight reconciliation")
            XCTAssertTrue(state.needsPostLoadResumeRecovery)

            // Once reconciliation resolves safely, handoff unlocks and fires strictly once after reconciliation.
            resumeReconcileGate.release()
            let resumed = await resumeTask.value
            XCTAssertTrue(resumed)
            XCTAssertTrue(state.isReadyForHandoff)
            XCTAssertFalse(state.needsPostLoadResumeRecovery)
            XCTAssertEqual(state.sentHandoffPrompts, ["Follow-up after reconcile"])
            XCTAssertNil(state.pendingHandoff)
            XCTAssertEqual(
                state.events,
                ["apply-reply-1", "ack-1", "reconcile-resolved", "handoff-post:Follow-up after reconcile"]
            )
            XCTAssertEqual(state.acknowledgedRevisions, [1], "Cold reply target must never duplicate acknowledgement")
        }

        // Scenario 2: Reconciliation completes cleanly, then .inactive interrupts ONLY during refreshActivity().
        // Valid handoff readiness must be preserved while needsPostLoadResumeRecovery remains true for refresh.
        do {
            let state = HandoffRecoveryHarness(openingReplyTarget: "reply-2", replyOpenRevision: 2)
            let orchestrator = ChatWarmOpenOrchestrator(initialReplyRevision: 2, initialProactiveRevision: 0)
            let refreshGate = WarmOpenGate()

            let coldTask = Task<Bool, Never> { @MainActor in
                await orchestrator.runActiveResume(
                    isActiveSession: { state.isActiveSession },
                    isObservationSuspended: { state.isObservationSuspended },
                    isSessionInvalidated: { state.isSessionInvalidated },
                    hasReplyTarget: { state.openingReplyTarget != nil },
                    currentReplyRevision: { state.replyOpenRevision },
                    beforeDrain: {
                        let outcome = await orchestrator.runColdPrimaryLoad(
                            isSessionInvalidated: { state.isSessionInvalidated },
                            hasReplyTarget: { state.openingReplyTarget != nil },
                            currentReplyRevision: { state.replyOpenRevision },
                            clearInitialReplyTarget: { state.modelReplyTarget = nil },
                            loadPrimary: { onReplyTargetApplied in
                                state.didLoad = true
                                let generation = state.historyCoordinator.beginPrimaryLoad()
                                var completedHistoryLoad = false
                                var recoverySettled = false
                                defer {
                                    let cleanup = state.historyCoordinator.finishPrimaryLoad(
                                        generation,
                                        completed: completedHistoryLoad,
                                        isObservationSuspended: state.isObservationSuspended,
                                        hasActiveSharedPreAckSubmission: state.isAwaitingSharedSubmission,
                                        isSessionValid: state.isSessionValid,
                                        recoverySettled: recoverySettled,
                                        taskCancelled: Task.isCancelled,
                                        needsPostLoadResumeRecovery: state.needsPostLoadResumeRecovery
                                    )
                                    if cleanup.markReadyForHandoff {
                                        state.isReadyForHandoff = true
                                    }
                                }
                                if let target = state.modelReplyTarget {
                                    state.modelReplyTarget = nil
                                    state.events.append("apply-\(target)")
                                    completedHistoryLoad = true
                                    onReplyTargetApplied()
                                }
                                state.historyCoordinator.endPrimaryLoad(generation)
                                // Reconciliation completes before refreshActivity.
                                state.hasPendingDispatchedSubmission = false
                                state.events.append("reconcile-resolved")
                                recoverySettled = true
                                state.isReadyForHandoff = true
                                // Interruption happens only during refreshActivity().
                                await refreshGate.enterAndWaitForRelease()
                                guard !Task.isCancelled, !state.isObservationSuspended else {
                                    state.needsPostLoadResumeRecovery = true
                                    return .interrupted
                                }
                                state.needsPostLoadResumeRecovery = false
                                return .completed
                            },
                            onReplyAcknowledged: { state.acknowledge($0) }
                        )
                        return outcome == .completed
                    },
                    perform: { _ in .completed },
                    onReplyAcknowledged: { state.acknowledge($0) }
                )
            }

            await refreshGate.waitUntilEntered()
            XCTAssertTrue(state.isReadyForHandoff)
            state.isActiveSession = false
            orchestrator.cancelForInactivity()
            refreshGate.release()
            _ = await coldTask.value

            XCTAssertTrue(state.isReadyForHandoff, "Completed reconciliation must preserve valid readiness when interrupted only during refresh")
            XCTAssertTrue(state.needsPostLoadResumeRecovery, "Refresh interruption must keep pending recovery true")
            XCTAssertEqual(state.acknowledgedRevisions, [2])

            state.pendingHandoff = "Prompt after refresh cancel"
            state.isActiveSession = true
            state.evaluateHandoffGate()
            XCTAssertEqual(state.sentHandoffPrompts, ["Prompt after refresh cancel"])

            // Subsequent active resume completes activity refresh and clears needsPostLoadResumeRecovery without duplicating ack.
            let resumed = await orchestrator.runActiveResume(
                isActiveSession: { state.isActiveSession },
                isObservationSuspended: { state.isObservationSuspended },
                isSessionInvalidated: { state.isSessionInvalidated },
                hasReplyTarget: { state.openingReplyTarget != nil },
                currentReplyRevision: { state.replyOpenRevision },
                beforeDrain: {
                    let outcome = await ChatResumeCoordinator.run(
                        isSessionValid: { state.isSessionValid },
                        isObservationSuspended: { state.isObservationSuspended },
                        isSending: { false },
                        cancelledObservationTask: { nil },
                        unwindingObservationTask: { nil },
                        waitForSharedPreAckHandoff: {},
                        adoptRecovery: {},
                        hasPendingDispatchedSubmission: { false },
                        resolvePendingDispatchedSubmission: {},
                        reattachActiveTurn: { .noActiveTurn },
                        refreshHistory: { _ in },
                        markReadyForHandoffIfEligible: {},
                        refreshActivity: { state.activityRefreshCount += 1 }
                    )
                    if outcome != .aborted, state.isReadyForHandoff {
                        state.needsPostLoadResumeRecovery = false
                    }
                    return true
                },
                perform: { _ in .completed },
                onReplyAcknowledged: { state.acknowledge($0) }
            )
            XCTAssertTrue(resumed)
            XCTAssertFalse(state.needsPostLoadResumeRecovery)
            XCTAssertEqual(state.activityRefreshCount, 1)
            XCTAssertEqual(state.acknowledgedRevisions, [2])
        }

        // Scenario 3: Supersession by newer warm reply (rev 2) during .inactive after pre-recovery interruption,
        // followed by active resume with a pending handoff: reconciliation settles first, handoff sends once,
        // and warm reply(2) drains and acknowledges once with zero duplicate ack of rev 1.
        do {
            let state = HandoffRecoveryHarness(openingReplyTarget: "reply-1", replyOpenRevision: 1)
            let orchestrator = ChatWarmOpenOrchestrator(initialReplyRevision: 1, initialProactiveRevision: 0)
            let coldGate = WarmOpenGate()
            let reattachGate = WarmOpenGate()

            let coldTask = Task<Bool, Never> { @MainActor in
                await orchestrator.runActiveResume(
                    isActiveSession: { state.isActiveSession },
                    isObservationSuspended: { state.isObservationSuspended },
                    isSessionInvalidated: { state.isSessionInvalidated },
                    hasReplyTarget: { state.openingReplyTarget != nil },
                    currentReplyRevision: { state.replyOpenRevision },
                    beforeDrain: {
                        let outcome = await orchestrator.runColdPrimaryLoad(
                            isSessionInvalidated: { state.isSessionInvalidated },
                            hasReplyTarget: { state.openingReplyTarget != nil },
                            currentReplyRevision: { state.replyOpenRevision },
                            clearInitialReplyTarget: { state.modelReplyTarget = nil },
                            loadPrimary: { onReplyTargetApplied in
                                state.didLoad = true
                                let generation = state.historyCoordinator.beginPrimaryLoad()
                                var completedHistoryLoad = false
                                let recoverySettled = false
                                defer {
                                    let cleanup = state.historyCoordinator.finishPrimaryLoad(
                                        generation,
                                        completed: completedHistoryLoad,
                                        isObservationSuspended: state.isObservationSuspended,
                                        hasActiveSharedPreAckSubmission: false,
                                        isSessionValid: state.isSessionValid,
                                        recoverySettled: recoverySettled,
                                        taskCancelled: Task.isCancelled,
                                        needsPostLoadResumeRecovery: state.needsPostLoadResumeRecovery
                                    )
                                    if cleanup.markReadyForHandoff { state.isReadyForHandoff = true }
                                }
                                if let target = state.modelReplyTarget {
                                    state.modelReplyTarget = nil
                                    state.events.append("apply-\(target)")
                                    completedHistoryLoad = true
                                    onReplyTargetApplied()
                                }
                                await coldGate.enterAndWaitForRelease()
                                state.needsPostLoadResumeRecovery = true
                                return .interrupted
                            },
                            onReplyAcknowledged: { state.acknowledge($0) }
                        )
                        return outcome == .completed
                    },
                    perform: { _ in .completed },
                    onReplyAcknowledged: { state.acknowledge($0) }
                )
            }

            await coldGate.waitUntilEntered()
            state.isActiveSession = false
            orchestrator.cancelForInactivity()
            coldGate.release()
            _ = await coldTask.value
            XCTAssertFalse(state.isReadyForHandoff)
            XCTAssertEqual(state.acknowledgedRevisions, [1])

            // Newer warm reply (rev 2) and pending handoff arrive while inactive.
            state.openingReplyTarget = "reply-2"
            state.replyOpenRevision = 2
            XCTAssertTrue(orchestrator.noteReplyRevision(2, hasTarget: true))
            state.pendingHandoff = "Prompt after warm supersession"
            state.isActiveSession = true
            state.evaluateHandoffGate()
            XCTAssertTrue(state.sentHandoffPrompts.isEmpty, "Must not POST before resume reattach settles")

            let resumeTask = Task<Bool, Never> { @MainActor in
                await orchestrator.runActiveResume(
                    isActiveSession: { state.isActiveSession },
                    isObservationSuspended: { state.isObservationSuspended },
                    isSessionInvalidated: { state.isSessionInvalidated },
                    hasReplyTarget: { state.openingReplyTarget != nil },
                    currentReplyRevision: { state.replyOpenRevision },
                    beforeDrain: {
                        let outcome = await ChatResumeCoordinator.run(
                            isSessionValid: { state.isSessionValid },
                            isObservationSuspended: { state.isObservationSuspended },
                            isSending: { false },
                            cancelledObservationTask: { nil },
                            unwindingObservationTask: { nil },
                            waitForSharedPreAckHandoff: {},
                            adoptRecovery: {},
                            hasPendingDispatchedSubmission: { false },
                            resolvePendingDispatchedSubmission: {},
                            reattachActiveTurn: {
                                await reattachGate.enterAndWaitForRelease()
                                state.events.append("reattach-settled")
                                return .noActiveTurn
                            },
                            refreshHistory: { _ in },
                            markReadyForHandoffIfEligible: {
                                state.isReadyForHandoff = true
                                state.evaluateHandoffGate()
                            },
                            refreshActivity: {}
                        )
                        if outcome != .aborted, state.isReadyForHandoff {
                            state.needsPostLoadResumeRecovery = false
                        }
                        return true
                    },
                    perform: { kind in
                        if case .reply = kind, let target = state.openingReplyTarget {
                            state.events.append("warm-\(target)")
                        }
                        return .completed
                    },
                    onReplyAcknowledged: { state.acknowledge($0) }
                )
            }

            await reattachGate.waitUntilEntered()
            state.evaluateHandoffGate()
            XCTAssertFalse(state.isReadyForHandoff)
            XCTAssertTrue(state.sentHandoffPrompts.isEmpty)

            reattachGate.release()
            let resumed = await resumeTask.value
            XCTAssertTrue(resumed)
            XCTAssertTrue(state.isReadyForHandoff)
            XCTAssertFalse(state.needsPostLoadResumeRecovery)
            XCTAssertEqual(state.sentHandoffPrompts, ["Prompt after warm supersession"])
            XCTAssertEqual(state.acknowledgedRevisions, [1, 2])
            XCTAssertNil(state.openingReplyTarget)
            XCTAssertEqual(
                state.events,
                [
                    "apply-reply-1",
                    "ack-1",
                    "reattach-settled",
                    "handoff-post:Prompt after warm supersession",
                    "warm-reply-2",
                    "ack-2"
                ]
            )
        }

        // Scenario 4: Session invalidation / sign-out during delayed recovery never unlocks handoff or sends POST.
        do {
            let state = HandoffRecoveryHarness(openingReplyTarget: "reply-3", replyOpenRevision: 3)
            let orchestrator = ChatWarmOpenOrchestrator(initialReplyRevision: 3, initialProactiveRevision: 0)
            let invalidationGate = WarmOpenGate()
            state.pendingHandoff = "Must never post"

            let coldTask = Task<Bool, Never> { @MainActor in
                await orchestrator.runActiveResume(
                    isActiveSession: { state.isActiveSession },
                    isObservationSuspended: { state.isObservationSuspended },
                    isSessionInvalidated: { state.isSessionInvalidated },
                    hasReplyTarget: { state.openingReplyTarget != nil },
                    currentReplyRevision: { state.replyOpenRevision },
                    beforeDrain: {
                        let outcome = await orchestrator.runColdPrimaryLoad(
                            isSessionInvalidated: { state.isSessionInvalidated },
                            hasReplyTarget: { state.openingReplyTarget != nil },
                            currentReplyRevision: { state.replyOpenRevision },
                            clearInitialReplyTarget: { state.modelReplyTarget = nil },
                            loadPrimary: { onReplyTargetApplied in
                                state.didLoad = true
                                let generation = state.historyCoordinator.beginPrimaryLoad()
                                var completedHistoryLoad = false
                                let recoverySettled = false
                                defer {
                                    let cleanup = state.historyCoordinator.finishPrimaryLoad(
                                        generation,
                                        completed: completedHistoryLoad,
                                        isObservationSuspended: state.isObservationSuspended,
                                        hasActiveSharedPreAckSubmission: false,
                                        isSessionValid: state.isSessionValid,
                                        recoverySettled: recoverySettled,
                                        taskCancelled: Task.isCancelled,
                                        needsPostLoadResumeRecovery: state.needsPostLoadResumeRecovery
                                    )
                                    if cleanup.markReadyForHandoff {
                                        state.isReadyForHandoff = true
                                        state.evaluateHandoffGate()
                                    }
                                }
                                if state.modelReplyTarget != nil {
                                    state.modelReplyTarget = nil
                                    completedHistoryLoad = true
                                    onReplyTargetApplied()
                                }
                                await invalidationGate.enterAndWaitForRelease()
                                guard state.isSessionValid else { return .supersededOrInvalidated }
                                return .completed
                            },
                            onReplyAcknowledged: { state.acknowledge($0) }
                        )
                        return outcome == .completed
                    },
                    perform: { _ in .completed },
                    onReplyAcknowledged: { state.acknowledge($0) }
                )
            }

            await invalidationGate.waitUntilEntered()
            state.invalidateSession()
            orchestrator.teardown()
            invalidationGate.release()
            let continued = await coldTask.value

            XCTAssertFalse(continued)
            XCTAssertFalse(state.isReadyForHandoff)
            XCTAssertTrue(state.sentHandoffPrompts.isEmpty, "Invalidated session must never send a pending handoff")
            XCTAssertEqual(state.pendingHandoff, "Must never post")
        }
    }
}

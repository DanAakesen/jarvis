import Foundation
import XCTest
@testable import JarvisCore

final class JarvisNotificationGateTests: XCTestCase {
    let now = Date(timeIntervalSince1970: 1_800_000_000)

    func testColdStartPreservesBothActionsAndOnlyTheLastNavigation() throws {
        let first = JarvisNotificationTap(.response(.change("a", "One")), account: "A", date: now)
        let second = JarvisNotificationTap(.response(.change("b", "Two")), account: "A", date: now)
        let old = JarvisNotificationTap(.link(try XCTUnwrap(URL(string: "jarvis://chat"))), account: "A", date: now)
        let new = JarvisNotificationTap(.notification(.proactive(itemID: "item")), account: "A", date: now)
        var cold = JarvisNotificationGate()
        for tap in [first, old, second, new] {
            XCTAssertEqual(cold.receive(tap, access: .authenticating, now: now), .held)
        }
        XCTAssertEqual(cold.receive(first, access: .authenticating, now: now), .nothing)
        var gate = JarvisNotificationGate()
        for case .open(let tap) in cold.accessChanged(.open, now: now) {
            XCTAssertEqual(gate.receive(tap, access: .authenticating, now: now), .held)
        }
        gate.fellBackToPasscode()
        XCTAssertTrue(gate.accessChanged(.passcode, now: now).isEmpty)
        XCTAssertEqual(gate.accessChanged(.open, now: now), [.open(first), .open(second), .open(new)])
        XCTAssertTrue(gate.accessChanged(.open, now: now).isEmpty)
    }

    func testFailureBackgroundAndExpiryRetireEachTapWithoutRenewingOrReplaying() {
        let first = JarvisNotificationTap(.response(.change("a", "One")), account: "A", date: now)
        let later = now.addingTimeInterval(30)
        let second = JarvisNotificationTap(.response(.change("b", "Two")), account: "A", date: later)
        var gate = JarvisNotificationGate()
        for access in [JarvisLinkAccess.refused, .signedOut, .passcode, .authenticating] {
            for tap in [first, second] {
                XCTAssertEqual(gate.receive(tap, access: .authenticating, now: later), .held)
            }
            let retired = access == .authenticating ? gate.abandon() : gate.accessChanged(access, now: later)
            XCTAssertEqual(retired, [.dropped(first), .dropped(second)])
            XCTAssertTrue(gate.accessChanged(.open, now: later).isEmpty)
        }
        let expired = now.addingTimeInterval(61)
        XCTAssertEqual(gate.receive(first, access: .open, now: expired), .dropped(first))
        XCTAssertEqual(gate.receive(first, access: .authenticating, now: later), .held)
        XCTAssertEqual(gate.receive(second, access: .authenticating, now: later), .held)
        XCTAssertEqual(gate.nextExpiry, now.addingTimeInterval(60))
        XCTAssertEqual(gate.expire(now: expired), [.dropped(first)])
        XCTAssertEqual(gate.nextExpiry, later.addingTimeInterval(60))
        XCTAssertEqual(gate.accessChanged(.open, now: expired), [.open(second)])
        XCTAssertNil(gate.nextExpiry)
    }

    func testOnlyAnActionThatNeverLeftIsCalledUnsentForReplyDeleteAndReminder() throws {
        typealias Receipt = JarvisNotificationResults.Receipt
        let undo = JarvisNotificationAction.undo(try XCTUnwrap(ChatSubmissionID(UUID().uuidString)),
            try XCTUnwrap(JarvisReplyNotificationTarget(sessionID: "7", messageID: "31")))
        let reminder = try XCTUnwrap(JarvisReminderAction(occurrence: UUID().uuidString, decision: .done))
        var results = JarvisNotificationResults()
        for (item, place) in [(JarvisGateItem.response(.change("a", "One")), "Needs you in Chat."),
                              (.response(undo), "Tasks."), (.reminder(reminder), "Tasks.")] {
            let first = JarvisNotificationTap(item, account: "A")
            let unsent = Receipt(interrupted: first)
            XCTAssertEqual(unsent.text, "Not sent. Check " + place)
            XCTAssertNil(unsent.retry)
            let lost = first.after(wrote: true, settled: false)
            let retry = Receipt(interrupted: lost)
            XCTAssertEqual(retry.text, "Couldn’t confirm the result. Check " + place)
            XCTAssertEqual(retry.retry, lost)
            XCTAssertFalse(retry.openTasks)
            // A later read or a second interruption cannot turn it back into an unsent action.
            XCTAssertTrue(lost.after(wrote: false, settled: false).unconfirmed)
            XCTAssertFalse(lost.after(wrote: false, settled: true).unconfirmed)
            results.append(unsent)
            results.append(retry)
        }
        XCTAssertEqual(results.unconfirmed.count, 3)
        XCTAssertFalse(JarvisReminderOutcome.unavailable.isSettled)
        XCTAssertTrue(JarvisReminderOutcome.alreadyDone.isSettled)
        XCTAssertFalse(JarvisNotificationResult.retryLookup.isSettled)
        XCTAssertTrue(JarvisNotificationResult.unavailable.isSettled)
    }

    func testIndependentFailureAnswerAndUndoRemainUntilTheirOwnDismissal() throws {
        typealias Receipt = JarvisNotificationResults.Receipt
        let question = JarvisNotificationTap(.response(.change("a", "Private words")), account: "A", label: "Draft")
        let undo = JarvisNotificationTap(.response(.undo(try XCTUnwrap(ChatSubmissionID(UUID().uuidString)),
            try XCTUnwrap(JarvisReplyNotificationTarget(sessionID: "7", messageID: "31")))), account: "A", label: "Added")
        var results = JarvisNotificationResults()
        let failure = Receipt("Offline", for: question, retry: true)
        let saved = Receipt("Answer saved.", transient: true)
        let preview = Receipt("Review", for: undo, preview: "One task")
        for receipt in [failure, saved, preview] { results.append(receipt) }
        XCTAssertTrue(results.awaitingDecision(try XCTUnwrap(undo.item.actionKey)))
        XCTAssertEqual(results.first?.text, "Draft\nOffline")
        XCTAssertNil(results.take(saved.id))
        XCTAssertEqual(results.take(failure.id)?.retry, question)
        XCTAssertFalse(results.awaitingDecision(try XCTUnwrap(question.item.actionKey)))
        XCTAssertNil(results.take(failure.id))
        XCTAssertTrue(try XCTUnwrap(results.take(saved.id)).transient)
        XCTAssertEqual(results.first?.preview, "One task")
        results.cancelPreviews()
        XCTAssertNil(results.take(preview.id))
        XCTAssertNil(results.first?.preview)
        XCTAssertEqual(results.first?.retry, undo)
        XCTAssertFalse(try XCTUnwrap(results.first).text.contains("One task"))
    }
}

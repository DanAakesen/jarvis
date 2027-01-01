import Foundation
import XCTest
@testable import JarvisCore

final class WatchNotificationQueueTests: XCTestCase {
    private let time = Date(timeIntervalSince1970: 1_800_000_000)
    private let first = UUID()
    private let second = UUID()
    private typealias Queue = WatchNotificationQueue<String>

    func testLockedRestartKeepsAccountWhileStaleAndSuspendedRequestsDoNotSignOut() throws {
        let suite = UUID().uuidString
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let memory = JarvisOpeningMemory(defaults: defaults)
        let session = try XCTUnwrap(memory.watchNotificationSession)
        let reminder = try XCTUnwrap(JarvisReminderAction(occurrence: first.uuidString, decision: .tomorrow))
        let request = try WatchRequest.answerReminder(reminder, session: session)
        let restarted = JarvisOpeningMemory(defaults: try XCTUnwrap(UserDefaults(suiteName: suite)))
        let persisted = try XCTUnwrap(restarted.watchNotificationSession)
        XCTAssertEqual(persisted, session)
        XCTAssertNoThrow(try request.checkNotificationSession(persisted, suspended: false))
        for action in [request, WatchRequest(action: .dashboard)] {
            XCTAssertThrowsError(try action.checkNotificationSession(persisted, suspended: true)) {
                XCTAssertEqual($0 as? WatchFailure, .unavailable)
            }
        }
        restarted.startAccount()
        XCTAssertThrowsError(try request.checkNotificationSession(restarted.watchNotificationSession, suspended: false)) {
            XCTAssertEqual($0 as? WatchFailure, .failed)
        }
        XCTAssertThrowsError(try request.checkNotificationSession(nil, suspended: false)) {
            XCTAssertEqual($0 as? WatchFailure, .failed)
        }
    }

    func testTwoTapsBeforeDashboardReadKeepBothTargetsAndReceiptsAndSendEachOnce() throws {
        var queue = Queue()
        XCTAssertTrue(queue.enqueue("first", key: "1", retry: "first", receivedAt: time, session: nil, label: "One"))
        XCTAssertFalse(queue.enqueue("duplicate", key: "1", retry: "duplicate", receivedAt: time, session: nil, label: nil))
        XCTAssertTrue(queue.enqueue("second", key: "2", retry: "second", receivedAt: time, session: nil, label: "Two"))
        let a = try XCTUnwrap(queue.next(confirmed: first, now: time))
        XCTAssertEqual(a.tap, "first")
        XCTAssertNil(queue.next(confirmed: first, now: time))
        try queue.leaving(a, confirmed: first, now: time)
        XCTAssertThrowsError(try queue.leaving(a, confirmed: first, now: time))
        XCTAssertTrue(queue.finish(a, message: "Done"))
        let b = try XCTUnwrap(queue.next(confirmed: first, now: time))
        XCTAssertEqual(b.tap, "second")
        try queue.leaving(b, confirmed: first, now: time)
        XCTAssertTrue(queue.finish(b, message: "Moved"))
        XCTAssertFalse(queue.finish(b, message: "Duplicate"))
        XCTAssertEqual(queue.receipts.map(\.message), ["Done", "Moved"])
        XCTAssertEqual(queue.receipts.map { $0.title(confirmed: first) }, ["One", "Two"])
        XCTAssertEqual(queue.receipts.first?.title(confirmed: second), "Notification")
        let firstResult = try XCTUnwrap(queue.receipts.first?.id)
        queue.dismiss(firstResult)
        queue.dismiss(firstResult)
        XCTAssertEqual(queue.receipts.map(\.message), ["Moved"])
        XCTAssertNil(queue.next(confirmed: first, now: time))
    }

    func testGoingToBackgroundBeforeDashboardOrSendKeepsNotSentAndOnlyManualRetry() throws {
        var queue = Queue()
        queue.enqueue("A", key: "a", retry: "A", receivedAt: time, session: first, label: "First task")
        queue.enqueue("B", key: "b", retry: "B", receivedAt: time, session: first, label: "Next task")
        let item = try XCTUnwrap(queue.next(confirmed: first, now: time))
        queue.background()
        XCTAssertThrowsError(try queue.leaving(item, confirmed: first, now: time))
        XCTAssertFalse(queue.finish(item, message: "Unexpected"))
        XCTAssertNil(queue.next(confirmed: first, now: time))
        XCTAssertEqual(queue.receipts.compactMap(\.retry), ["A", "B"])
        XCTAssertTrue(queue.receipts.allSatisfy { $0.message.hasPrefix("Not sent") })
        XCTAssertTrue(queue.receipts.allSatisfy { $0.title(confirmed: nil) == "Notification" })
        queue.signOut()
        XCTAssertTrue(queue.receipts.isEmpty)
    }

    func testChangedAccountDeadlineAndFailedRecheckNeverDispatch() throws {
        var queue = Queue()
        queue.enqueue("stale", key: "1", retry: "stale", receivedAt: time, session: first, label: "Old")
        XCTAssertNil(queue.next(confirmed: second, now: time))
        XCTAssertNil(queue.receipts.last?.retry)
        queue.enqueue("offline", key: "2", retry: "offline", receivedAt: time, session: first, label: "Two")
        XCTAssertNil(queue.next(confirmed: nil, now: time))
        XCTAssertEqual(queue.receipts.last?.retry, "offline")
        queue.enqueue("late", key: "3", retry: "late", receivedAt: time, session: first, label: "Three")
        let late = try XCTUnwrap(queue.next(confirmed: first, now: time))
        XCTAssertThrowsError(try queue.leaving(late, confirmed: first, now: time.addingTimeInterval(61)))
        XCTAssertFalse(queue.finish(late, message: "Sent"))
        XCTAssertTrue(queue.receipts.last?.message.hasPrefix("Not sent") == true)
        queue.enqueue("switched", key: "4", retry: "switched", receivedAt: time, session: first, label: nil)
        let switched = try XCTUnwrap(queue.next(confirmed: first, now: time))
        XCTAssertThrowsError(try queue.leaving(switched, confirmed: second, now: time))
        queue.signOut()
        XCTAssertFalse(queue.finish(switched, message: "Old response"))
        XCTAssertNil(queue.receipts.first?.retry)
    }

    func testInterruptedRetryOfALostSendStaysUnconfirmedAndKeepsItsTitle() throws {
        var queue = Queue()
        queue.enqueue("done", key: "a", retry: "done", receivedAt: time, session: first, label: "Bins")
        let item = try XCTUnwrap(queue.next(confirmed: first, now: time))
        try queue.leaving(item, confirmed: first, now: time)
        XCTAssertTrue(queue.finish(item, message: "Lost", retry: true, unconfirmed: true))
        for backgrounded in [true, false] {
            let lost = try XCTUnwrap(queue.receipts.first)
            queue.dismiss(lost.id)
            queue.enqueue("done", key: "a", retry: "done", receivedAt: time, session: lost.session,
                          label: lost.retryLabel, unconfirmed: lost.unconfirmed)
            if backgrounded { queue.background() }
            else { XCTAssertNil(queue.next(confirmed: nil, now: time)) }
            let receipt = try XCTUnwrap(queue.receipts.first)
            XCTAssertEqual(receipt.message, "Couldn’t confirm the result. Check Jarvis on your iPhone.")
            XCTAssertEqual(receipt.retry, "done")
            XCTAssertEqual(receipt.title(confirmed: first), "Bins")
        }
        // A lapsed session keeps only a generic note for the unread result, however often it is reported.
        queue.signOut()
        queue.signOut()
        XCTAssertEqual(queue.receipts.map(\.message),
                       ["Couldn’t confirm the result. Sign in on your iPhone and check Jarvis."])
        XCTAssertNil(queue.receipts.first?.retry)
        XCTAssertNil(queue.receipts.first?.retryLabel)
    }

    func testInFlightBackgroundReceiptSurvivesButDeleteConfirmationDoesNot() throws {
        var queue = Queue()
        queue.enqueue("done", key: "one", retry: "done", receivedAt: time, session: first, label: "First")
        let active = try XCTUnwrap(queue.next(confirmed: first, now: time))
        try queue.leaving(active, confirmed: first, now: time)
        queue.background()
        XCTAssertTrue(queue.finish(active, message: "Saved"))
        queue.enqueue("preview", key: "two", retry: "preview", receivedAt: time, session: first, label: nil)
        let preview = try XCTUnwrap(queue.next(confirmed: first, now: time))
        try queue.leaving(preview, confirmed: first, now: time)
        XCTAssertTrue(queue.finish(preview, message: "Delete?", confirmDelete: "delete"))
        queue.background()
        XCTAssertEqual(queue.receipts.map(\.message), ["Saved"])
        queue.confirmed(second)
        XCTAssertEqual(queue.receipts.count, 1)
        XCTAssertNil(queue.receipts.first?.retry)
        XCTAssertEqual(queue.receipts.first?.title(confirmed: first), "Notification")
        XCTAssertFalse(queue.receipts.first?.message.contains("Saved") == true)
    }
}

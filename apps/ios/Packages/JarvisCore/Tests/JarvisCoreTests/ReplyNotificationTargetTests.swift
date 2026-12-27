import Foundation
import XCTest
@testable import JarvisCore

final class ReplyNotificationTargetTests: XCTestCase {
    func testDecodesExactNotificationIdentity() throws {
        let target = try XCTUnwrap(JarvisReplyNotificationTarget(userInfo: [
            "sessionID": "41",
            "messageID": "42",
            "kind": "reply",
        ]))

        XCTAssertEqual(target.sessionID, "41")
        XCTAssertEqual(target.messageID, "42")
    }

    func testOnlyTappedPIReplyCarriesSelectionIntent() throws {
        let newer = try XCTUnwrap(JarvisReplyNotificationTarget(userInfo: [
            "sessionID": "44", "messageID": "32", "proactive": true,
        ]))
        let older = try XCTUnwrap(JarvisReplyNotificationTarget(userInfo: [
            "sessionID": "44", "messageID": "31", "proactive": true,
        ]))
        XCTAssertTrue(older.isProactive)
        XCTAssertNotEqual(older, newer)
        XCTAssertEqual(older.messageID, "31")
        XCTAssertFalse(try XCTUnwrap(JarvisReplyNotificationTarget(sessionID: "44", messageID: "31")).isProactive)
        let stored = try JSONEncoder().encode(older)
        XCTAssertFalse(try JSONDecoder().decode(JarvisReplyNotificationTarget.self, from: stored).isProactive)
    }

    func testRejectsMalformedOrMissingIdentity() {
        XCTAssertNil(JarvisReplyNotificationTarget(userInfo: [
            "sessionID": "41",
            "messageID": "0",
        ]))
        XCTAssertNil(JarvisReplyNotificationTarget(userInfo: [
            "proactiveItemID": "9a400b82-bb18-45a6-bb35-e6da757a3d27",
        ]))
        XCTAssertNil(JarvisReplyNotificationTarget(sessionID: "41", messageID: "not-a-message"))
    }

    func testOnlyAPassingSelectionFailureLeavesTheSavedMessageReadable() throws {
        func readable(_ error: any Error, sessionID: String? = "44") -> JarvisReplyNotificationTarget? {
            .readableAfterFailedSelection(sessionID: sessionID, messageID: "31", error: error)
        }
        for passing: JarvisClientError in [
            .networkFailure, .timedOut, .serviceUnavailable, .rateLimited(retryAfter: nil), .httpStatus(500),
        ] {
            let target = try XCTUnwrap(readable(passing), "\(passing)")
            XCTAssertEqual(target, JarvisReplyNotificationTarget(sessionID: "44", messageID: "31"))
            XCTAssertFalse(target.isProactive, "opening it must not select it again")
        }
        for refusal: any Error in [
            JarvisClientError.httpStatus(404), JarvisClientError.httpStatus(400), JarvisClientError.signInRequired,
            JarvisClientError.notOwner, JarvisInsightsError.invalidResponse, CancellationError(),
        ] {
            XCTAssertNil(readable(refusal), "\(refusal)")
        }
        XCTAssertNil(readable(JarvisClientError.networkFailure, sessionID: nil), "no exact conversation is known")
    }

    func testEventAlertNamesTheEventItOpens() throws {
        let target = try XCTUnwrap(JarvisCalendarEventTarget(userInfo: [
            "proactiveItemID": "9a400b82-bb18-45a6-bb35-e6da757a3d27",
            "calendarEventID": "abc123_20261211T090000Z",
            "calendarID": "team@group.calendar.google.com",
        ]))
        XCTAssertEqual(target.eventID, "abc123_20261211T090000Z")
        XCTAssertEqual(target.calendarID, "team@group.calendar.google.com")
        XCTAssertNil(try XCTUnwrap(JarvisCalendarEventTarget(userInfo: ["calendarEventID": "abc123"])).calendarID)

        XCTAssertNil(JarvisCalendarEventTarget(userInfo: ["proactiveItemID": "9a400b82-bb18-45a6-bb35-e6da757a3d27"]))
        XCTAssertNil(JarvisCalendarEventTarget(userInfo: ["calendarEventID": "../events"]))
        XCTAssertNil(JarvisCalendarEventTarget(userInfo: ["calendarEventID": "abc123", "calendarID": ".."]))
        XCTAssertNil(JarvisCalendarEventTarget(userInfo: ["calendarEventID": "abc123", "calendarID": 7]))
    }

    func testPersistsLatestExactTargetOnly() throws {
        let suiteName = "ReplyNotificationTargetTests.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suiteName))
        defer { defaults.removePersistentDomain(forName: suiteName) }
        let first = try XCTUnwrap(JarvisReplyNotificationTarget(sessionID: "41", messageID: "42"))
        let second = try XCTUnwrap(JarvisReplyNotificationTarget(sessionID: "71", messageID: "72"))

        first.store(in: defaults)
        second.store(in: defaults)

        XCTAssertEqual(JarvisReplyNotificationTarget.pending(in: defaults), second)
        first.clear(in: defaults)
        XCTAssertEqual(JarvisReplyNotificationTarget.pending(in: defaults), second)
        second.clear(in: defaults)
        XCTAssertNil(JarvisReplyNotificationTarget.pending(in: defaults))
    }

    func testMovesOpenedTargetFromPendingToActiveWithoutLosingExactIdentity() throws {
        let suiteName = "ReplyNotificationTargetTests.active.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suiteName))
        defer { defaults.removePersistentDomain(forName: suiteName) }
        let target = try XCTUnwrap(JarvisReplyNotificationTarget(sessionID: "41", messageID: "42"))

        target.store(in: defaults)
        target.activate(in: defaults)

        XCTAssertNil(JarvisReplyNotificationTarget.pending(in: defaults))
        XCTAssertEqual(JarvisReplyNotificationTarget.active(in: defaults), target)
        target.clearActive(in: defaults)
        XCTAssertNil(JarvisReplyNotificationTarget.active(in: defaults))
    }
}

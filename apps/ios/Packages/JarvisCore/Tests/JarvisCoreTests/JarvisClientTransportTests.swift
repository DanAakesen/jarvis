import Foundation
import XCTest
@testable import JarvisCore

// Minimal guard set: session token storage, auth failure mapping, and the HTTP transport contract.
final class JarvisClientTransportTests: XCTestCase {
    func testNotificationActionChangeRejectsBlankInputAndOnlyAcceptsItsConfirmation() async throws {
        let id = String(repeating: "a", count: 43)
        let transport = FakeHTTPTransport([
            .response(HTTPResponse(statusCode: 204)), .response(HTTPResponse(statusCode: 404)),
            .response(HTTPResponse(statusCode: 204)),
        ])
        let api = JarvisApprovalsClient(client: try makeClient(transport: transport, tokenStore: FakeTokenStore(token: "js.fixture")))
        let blank = try await api.respond(to: .change(id, "   "))
        XCTAssertEqual(blank, .invalidText)
        let tap = try XCTUnwrap(JarvisNotificationAction(
            category: "jarvis.approval.edit", identifier: "jarvis.approval.change", userInfo: ["confirmationID": id],
            text: "Archive instead"
        ))
        let changed = try await api.respond(to: tap)
        let stale = try await api.respond(to: tap)
        XCTAssertEqual(changed, .correctionSent)
        XCTAssertEqual(stale, .unavailable)
        XCTAssertNil(JarvisNotificationAction(category: "jarvis.approval.private", identifier: "jarvis.approval.change",
                                              userInfo: ["confirmationID": id], text: "Archive instead"))
        try await api.registerDeviceToken(String(repeating: "fa", count: 32), showActions: false, timeZone: "UTC",
                                          reminderActions: true, notificationKinds: [.reminder, .needsYou])
        let requests = await transport.recordedRequests()
        XCTAssertEqual(requests.count, 3)
        XCTAssertEqual(requests[0].url.path, "/api/now/confirmations/" + id)
        XCTAssertEqual(try JSONDecoder().decode([String: String].self, from: XCTUnwrap(requests[0].body)),
                       ["decision": "change", "text": "Archive instead"])
        let registration = try JSONSerialization.jsonObject(with: XCTUnwrap(requests[2].body)) as? [String: Any]
        XCTAssertEqual(registration?["notificationKinds"] as? [String], ["needsYou", "reminder"])
        XCTAssertEqual(registration?["showActions"] as? Bool, false)
    }

    func testNotificationActionQuestionRequiresItsLiveTargetAndChatReceipt() async throws {
        let id = UUID().uuidString.lowercased()
        let tap = try XCTUnwrap(JarvisNotificationAction(category: "jarvis.question", identifier: "jarvis.question.answer",
            userInfo: ["sessionID": "7", "messageID": "31", "questionID": id, "proactive": true], text: "Earlier"))
        let stamp = "2027-01-02T06:00:00Z"
        func now(_ message: String) -> HTTPResponse {
            jsonResponse(status: 200, body: [
                "updatedAt": stamp, "confirmations": [], "notificationActions": true,
                "questions": [["id": id, "sessionId": "7", "messageId": message, "options": ["Earlier", "Later"],
                               "summary": "When?", "expiresAt": stamp]]
            ])
        }
        func event(_ echo: String) -> HTTPResponse {
            let body = "event: user\ndata: {\"id\":\"55\",\"role\":\"dan\",\"at\":\"\(stamp)\",\"sessionId\":\"7\",\"text\":\"Earlier\",\"submissionId\":\"\(echo)\"}\n\n"
            return HTTPResponse(statusCode: 200, headers: ["Content-Type": "text/event-stream"], body: Data(body.utf8))
        }
        let transport = FakeHTTPTransport([
            .response(now("32")), .response(now("31")), .response(event(id)),
            .response(now("31")), .response(event(UUID().uuidString)),
            .response(now("31")), .response(jsonResponse(status: 409, body: [
                "code": "submission_received", "submissionId": id, "sessionId": "7", "messageId": "55", "kind": "turn", "sourceTurnId": "55"
            ])),
            .response(now("31")),
        ])
        let api = JarvisApprovalsClient(client: try makeClient(transport: transport, tokenStore: FakeTokenStore(token: "js.fixture")))
        let wrongMessage = try await api.respond(to: tap)
        let accepted = try await api.respond(to: tap)
        let wrongReceipt = try await api.respond(to: tap)
        let duplicate = try await api.respond(to: tap)
        XCTAssertEqual(wrongMessage, .unavailable)
        XCTAssertEqual(accepted, .answerSaved)
        XCTAssertEqual(wrongReceipt, .unverified)
        XCTAssertEqual(duplicate, .answerSaved)
        do {
            _ = try await api.respond(to: tap, beforeAnswer: { throw CancellationError() })
            XCTFail("Session changed after the question was read")
        } catch is CancellationError {}
        let requests = await transport.recordedRequests()
        XCTAssertEqual(requests.count, 8)
        XCTAssertEqual(requests.last?.url.path, "/api/now")
        XCTAssertEqual(requests[2].url.path, "/api/conversation/sessions/7/turns")
        XCTAssertEqual(try JSONDecoder().decode([String: String].self, from: XCTUnwrap(requests[2].body)),
                       ["text": "Earlier", "submissionId": id, "notificationQuestionId": id])
    }

    func testNotificationActionReconcilesClosedQuestionWithoutPostingAndChecksWhoAnsweredWhat() async throws {
        let id = UUID().uuidString.lowercased()
        let tap = try XCTUnwrap(JarvisNotificationAction(category: "jarvis.question", identifier: "jarvis.question.answer",
            userInfo: ["sessionID": "7", "messageID": "31", "questionID": id, "proactive": true], text: "Earlier"))
        let stamp = "2027-01-02T06:00:00Z"
        let closed = jsonResponse(status: 200, body: [
            "updatedAt": stamp, "confirmations": [], "questions": [], "notificationActions": true
        ])
        let open = jsonResponse(status: 200, body: [
            "updatedAt": stamp, "confirmations": [], "notificationActions": true,
            "questions": [["id": id, "sessionId": "7", "messageId": "31", "options": [],
                           "summary": "When?", "expiresAt": stamp]]
        ])
        let stored = jsonResponse(status: 200, body: [
            "submissionId": id, "sessionId": "7", "messageId": "55", "kind": "turn", "channel": "chat", "sourceTurnId": "55"
        ])
        func row(_ answer: String, _ message: String = "55") -> HTTPResponse {
            jsonResponse(status: 200, body: ["messages": [[
                "id": message, "sessionId": "7", "channel": "chat", "language": "en", "role": "dan",
                "text": answer, "interrupted": false, "at": stamp, "toolCalls": [], "attachments": [],
                "submissionKind": "turn", "submissionId": id
            ]]])
        }
        let transport = FakeHTTPTransport([
            .response(open), .failure(.network),
            .response(closed), .response(stored), .response(row("Earlier")),
            .response(closed), .response(stored), .response(row("Later")),
            .response(closed), .response(stored), .response(row("Earlier", "54")),
            .response(closed), .response(HTTPResponse(statusCode: 404)),
        ])
        let api = JarvisApprovalsClient(client: try makeClient(transport: transport, tokenStore: FakeTokenStore(token: "js.fixture")))
        do {
            _ = try await api.respond(to: tap)
            XCTFail("The original response was lost")
        } catch JarvisClientError.networkFailure {}
        for expected in [JarvisNotificationResult.answerSaved, .unavailable, .unverified, .unavailable] {
            let result = try await api.respond(to: tap)
            XCTAssertEqual(result, expected)
        }
        let requests = await transport.recordedRequests()
        XCTAssertEqual(requests.filter { $0.method == .post }.map(\.url.path), ["/api/conversation/sessions/7/turns"])
        XCTAssertTrue(requests.dropFirst(2).allSatisfy { $0.method == .get })
        XCTAssertEqual(requests[3].url.path, "/api/conversation/submissions/" + id)
        XCTAssertEqual(requests[4].url.query, "limit=1&before=56&sessionId=7")
    }

    func testNotificationActionRetryThatOnlyReadsBackNeverBecomesNotSent() async throws {
        let id = UUID().uuidString.lowercased()
        let action = try XCTUnwrap(JarvisNotificationAction(category: "jarvis.question", identifier: "jarvis.question.answer",
            userInfo: ["sessionID": "7", "messageID": "31", "questionID": id, "proactive": true], text: "Earlier"))
        let stamp = "2027-01-02T06:00:00Z"
        let transport = FakeHTTPTransport([
            .response(jsonResponse(status: 200, body: [
                "updatedAt": stamp, "confirmations": [], "notificationActions": true,
                "questions": [["id": id, "sessionId": "7", "messageId": "31", "options": [],
                               "summary": "When?", "expiresAt": stamp]]
            ])),
            .failure(.network),
            .response(jsonResponse(status: 200, body: [
                "updatedAt": stamp, "confirmations": [], "questions": [], "notificationActions": true
            ])),
            .failure(.network),
        ])
        let api = JarvisApprovalsClient(client: try makeClient(transport: transport, tokenStore: FakeTokenStore(token: "js.fixture")))
        let leaving = LeavingCount()
        let tap = JarvisNotificationTap(.response(action), account: "A")
        do {
            _ = try await api.respond(to: action, beforeAnswer: { await leaving.add() })
            XCTFail("The saved reply's response was lost")
        } catch JarvisClientError.networkFailure {}
        var sent = await leaving.count
        let retry = tap.after(wrote: sent == 1, settled: false)
        let readBack = try await api.respond(to: action, beforeAnswer: { await leaving.add() })
        sent = await leaving.count
        XCTAssertEqual(sent, 1, "A read-back sends nothing, so the app still counts this Retry as unsent")
        XCTAssertEqual(readBack, .unverified)
        XCTAssertFalse(readBack.isSettled)
        XCTAssertTrue(retry.after(wrote: false, settled: readBack.isSettled).unconfirmed)
        let interrupted = JarvisNotificationResults.Receipt(interrupted: retry)
        XCTAssertEqual(interrupted.text, "Couldn’t confirm the result. Check Needs you in Chat.")
        XCTAssertEqual(interrupted.retry, retry)
        let posts = await transport.recordedRequests().filter { $0.method == .post }
        XCTAssertEqual(posts.count, 1)
    }

    func testNotificationActionRegistersDespiteUnknownSupportWithoutEnablingAnOptedOutKind() async throws {
        let transport = FakeHTTPTransport([
            .response(HTTPResponse(statusCode: 204)), .response(HTTPResponse(statusCode: 400)),
            .response(HTTPResponse(statusCode: 400)), .response(HTTPResponse(statusCode: 204))
        ])
        let api = JarvisApprovalsClient(client: try makeClient(transport: transport, tokenStore: FakeTokenStore(token: "js.fixture")))
        let token = String(repeating: "fa", count: 32)
        let modern = try await api.registerNotificationChoices(token, showActions: false, timeZone: "UTC",
                                                                enabled: [.updates], supported: nil)
        XCTAssertTrue(modern)
        do {
            _ = try await api.registerNotificationChoices(token, showActions: false, timeZone: "UTC", enabled: [], supported: nil)
            XCTFail("Must not discard a disabled kind")
        } catch JarvisClientError.httpStatus(400) {}
        let legacy = try await api.registerNotificationChoices(token, showActions: false, timeZone: "UTC",
                                                                enabled: Set(JarvisPushKind.allCases), supported: nil)
        XCTAssertFalse(legacy)
        let requests = await transport.recordedRequests()
        let bodies = try requests.map { try JSONSerialization.jsonObject(with: XCTUnwrap($0.body)) as? [String: Any] }
        XCTAssertEqual(bodies.count, 4)
        XCTAssertEqual(bodies[0]?["notificationKinds"] as? [String], ["updates"])
        XCTAssertEqual(bodies[1]?["notificationKinds"] as? [String], [])
        XCTAssertEqual(bodies[2]?["notificationKinds"] as? [String], JarvisPushKind.allCases.map(\.rawValue))
        XCTAssertNil(bodies[3]?["notificationKinds"])
        XCTAssertTrue(bodies.allSatisfy { $0?["showActions"] as? Bool == false })
    }

    func testNotificationActionUndoPreviewsBeforeDeletionAndHonoursChanges() async throws {
        let id = UUID().uuidString.lowercased()
        let info: [String: Any] = ["sessionID": "7", "messageID": "31", "undoID": id, "proactive": true]
        let undo = try XCTUnwrap(JarvisNotificationAction(category: "jarvis.done", identifier: "jarvis.done.undo",
                                                          userInfo: info, text: nil))
        let session = UUID()
        let watch = try WatchRequest.respond(to: undo, session: session)
        XCTAssertTrue(watch.isValid)
        XCTAssertEqual(watch.flag, false)
        XCTAssertNil(watch.response(for: UUID()))
        XCTAssertEqual(watch.response(for: session)?.key, undo.key)
        XCTAssertFalse(try WatchRequest.respond(to: .change("wrong", "Wait"), session: session, confirmDelete: true).isValid)
        XCTAssertNil(JarvisNotificationAction(category: "jarvis.reply", identifier: "jarvis.done.undo", userInfo: info, text: nil))
        let transport = FakeHTTPTransport([
            .response(jsonResponse(status: 200, body: ["status": "ready", "task": "Check the invoice"])),
            .response(jsonResponse(status: 409, body: ["status": "changed"])),
            .response(jsonResponse(status: 503, body: ["status": "retry"])),
            .response(jsonResponse(status: 200, body: ["status": "undone"]))
        ])
        let api = JarvisApprovalsClient(client: try makeClient(transport: transport, tokenStore: FakeTokenStore(token: "js.fixture")))
        let preview = try await api.respond(to: undo)
        let changed = try await api.respond(to: undo, confirmDelete: true)
        let retry = try await api.respond(to: undo, confirmDelete: true)
        let confirmed = try await api.respond(to: undo, confirmDelete: true)
        XCTAssertEqual(preview, .undoPreview("Check the invoice"))
        XCTAssertEqual(changed, .unavailable)
        XCTAssertEqual(retry, .retryLookup)
        XCTAssertTrue(retry.canRetry)
        XCTAssertFalse(JarvisNotificationResult.unverified.canRetry)
        XCTAssertEqual(try JSONDecoder().decode(JarvisNotificationResult.self, from: WatchCodec.encode(retry)), retry)
        XCTAssertEqual(confirmed, .undone)
        let requests = await transport.recordedRequests()
        for (request, operation) in zip(requests, ["preview", "delete", "delete", "delete"]) {
            XCTAssertEqual(request.url.path, "/api/now/actions/" + id + "/undo")
            XCTAssertEqual(try JSONDecoder().decode([String: String].self, from: XCTUnwrap(request.body)),
                           ["sessionId": "7", "messageId": "31", "operation": operation])
        }
    }

    func testNotificationActionChecksTheAccountAgainAfterTokenReadBeforeSendingReminder() async throws {
        let transport = FakeHTTPTransport([])
        let api = JarvisApprovalsClient(client: try makeClient(transport: transport, tokenStore: FakeTokenStore(token: "js.fixture")))
        let tap = try XCTUnwrap(JarvisReminderAction(occurrence: UUID().uuidString, decision: .done))
        let stale = try WatchRequest.answerReminder(tap, session: UUID())
        do {
            _ = try await api.answerReminder(tap) {
                try stale.checkNotificationSession(UUID(), suspended: false)
            }
            XCTFail("New owner must not send an earlier owner's tap")
        } catch { XCTAssertEqual(error as? WatchFailure, .failed) }
        let writes = await transport.recordedRequests()
        XCTAssertTrue(writes.isEmpty)
    }

    func testNotificationActionMirroredOnWatchRequiresTheSamePhoneSessionAndReturnsTheWinningReceipt() async throws {
        let session = UUID()
        let info = ["reminderActionID": UUID().uuidString, "proactiveItemID": UUID().uuidString]
        let transport = FakeHTTPTransport([
            .response(jsonResponse(status: 200, body: ["status": "done"])),
            .response(jsonResponse(status: 200, body: ["status": "moved", "fireAt": "2027-01-02T08:00:00Z"])),
            .response(jsonResponse(status: 200, body: ["status": "moved", "fireAt": "2027-01-02T06:00:00Z"]))
        ])
        let api = JarvisApprovalsClient(client: try makeClient(transport: transport, tokenStore: FakeTokenStore(token: "js.fixture")))
        for decision in JarvisReminderAction.Decision.allCases {
            let tap = try XCTUnwrap(JarvisReminderAction(category: "jarvis.reminder", identifier: decision.identifier, userInfo: info))
            let request = try WatchRequest.answerReminder(tap, session: session)
            let wire = try JSONDecoder().decode(WatchRequest.self, from: WatchCodec.encode(request))
            XCTAssertTrue(wire.isValid)
            XCTAssertNil(wire.reminder(for: UUID()))
            let forwarded = try XCTUnwrap(wire.reminder(for: session))
            XCTAssertEqual(tap, forwarded)
            let result = try await api.answerReminder(forwarded)
            let data = try WatchCodec.encode(result)
            XCTAssertEqual(try JSONDecoder().decode(JarvisReminderOutcome.self, from: data), result)
            if decision == .done { XCTAssertEqual(result, .done) }
            else {
                let expected = decision == .tomorrow ? "2027-01-02T06:00:00Z" : "2027-01-02T08:00:00Z"
                XCTAssertEqual(result, .moved(try XCTUnwrap(ISO8601DateFormatter().date(from: expected))))
            }
            var bad = wire
            bad.action = .completeWatchTask
            XCTAssertNil(bad.reminder(for: session))
            bad = wire
            bad.itemID = "row"
            XCTAssertFalse(bad.isValid)
        }
        let requests = await transport.recordedRequests()
        XCTAssertEqual(requests.count, 3)
        XCTAssertTrue(requests.allSatisfy { $0.url.path == "/api/now/reminders/" + info["reminderActionID"]! })
    }

    func testNotificationActionLosesAuthenticationOrGatewayResponseWithoutAutomaticReplay() async throws {
        let tap = try XCTUnwrap(JarvisReminderAction(occurrence: UUID().uuidString, decision: .done))
        let transport = FakeHTTPTransport([502, 503, 504, 401].map { .response(HTTPResponse(statusCode: $0)) })
        let tokens = FakeTokenStore(token: "js.fixture")
        let api = JarvisApprovalsClient(client: try makeClient(transport: transport, tokenStore: tokens))
        for _ in 0..<3 {
            let result = try await api.answerReminder(tap)
            XCTAssertTrue(result.canRetry)
            XCTAssertFalse(result.shouldOpenTasks)
        }
        do { _ = try await api.answerReminder(tap); XCTFail("Session expired") }
        catch JarvisClientError.signInRequired {}
        let requests = await transport.recordedRequests()
        XCTAssertEqual(requests.count, 4)
    }

    func testNotificationActionUsesOnlyTheOccurrenceAndReportsTheWinningAnswer() async throws {
        let id = UUID().uuidString
        let info = ["reminderActionID": id, "proactiveItemID": UUID().uuidString, "ownerReminderID": UUID().uuidString]
        func tap(_ decision: JarvisReminderAction.Decision) throws -> JarvisReminderAction {
            try XCTUnwrap(JarvisReminderAction(category: "jarvis.reminder", identifier: decision.identifier, userInfo: info))
        }
        let at = "2026-12-30T06:00:00.000Z"
        let moved = ["status": "moved", "fireAt": at]
        let transport = FakeHTTPTransport([
            .response(HTTPResponse(statusCode: 204)), .response(jsonResponse(status: 200, body: moved)),
            .response(jsonResponse(status: 409, body: moved)),
            .response(jsonResponse(status: 200, body: ["status": "already_done"])),
            .response(jsonResponse(status: 409, body: ["status": "too_late"])),
            .response(jsonResponse(status: 200, body: ["status": "moved"])),
            .failure(.network), .response(HTTPResponse(statusCode: 403)),
        ])
        let api = JarvisApprovalsClient(client: try makeClient(transport: transport, tokenStore: FakeTokenStore(token: "js.fixture")))
        try await api.registerDeviceToken(String(repeating: "fa", count: 32), showActions: true,
                                          timeZone: "Europe/Copenhagen", reminderActions: true)
        let expected = try XCTUnwrap(ISO8601DateFormatter().date(from: "2026-12-30T06:00:00Z"))
        let snooze = try await api.answerReminder(tap(.tomorrow))
        let conflict = try await api.answerReminder(tap(.done))
        let completed = try await api.answerReminder(tap(.inOneHour))
        let late = try await api.answerReminder(tap(.tomorrow))
        XCTAssertEqual(snooze, .moved(expected))
        XCTAssertEqual(conflict, .alreadyMoved(expected))
        XCTAssertTrue(conflict.shouldOpenTasks)
        XCTAssertTrue(conflict.message.contains("not marked done"))
        XCTAssertTrue(conflict.message.contains(expected.formatted(date: .abbreviated, time: .shortened)))
        XCTAssertEqual(completed, .alreadyDone)
        XCTAssertEqual(late, .tooLate)
        do { _ = try await api.answerReminder(tap(.tomorrow)); XCTFail("Missing server time") }
        catch JarvisApprovalsClientError.invalidResponse {}
        do { _ = try await api.answerReminder(tap(.done)); XCTFail("Offline") }
        catch JarvisClientError.networkFailure {}
        do { _ = try await api.answerReminder(tap(.done)); XCTFail("Wrong account") }
        catch JarvisClientError.notOwner {}
        let requests = await transport.recordedRequests()
        let registration = try JSONSerialization.jsonObject(with: XCTUnwrap(requests.first?.body)) as? [String: Any]
        XCTAssertEqual(registration?["reminderActions"] as? Bool, true)
        XCTAssertEqual(requests.count, 8, "No automatic retry of a write")
        for (request, answer) in zip(requests.dropFirst(), ["tomorrow", "done", "in_one_hour"]) {
            XCTAssertEqual(request.url.path, "/api/now/reminders/" + id)
            XCTAssertEqual(try JSONDecoder().decode([String: String].self, from: XCTUnwrap(request.body)), ["decision": answer])
        }
    }

    func testXWatchReadsCanonicalSettingsAndSendsAnExpectedSnapshot() async throws {
        let serverWatch: [String: Any] = ["id": "fixture", "handle": "demo_account", "interest": "Release dates",
                                           "delivery": "push", "enabled": true]
        let initial = jsonResponse(status: 200, body: [
            "settings": ["xWatchlist": ["watches": [serverWatch]]], "options": [:], "credentials": []
        ] as [String: Any])
        let updated = jsonResponse(status: 200, body: [
            "settings": ["xWatchlist": ["watches": []]], "options": [:], "credentials": []
        ] as [String: Any])
        let usage = jsonResponse(status: 200, body: ["month": "2026-12", "watches": [
            ["id": "fixture", "postReads": 3, "estimatedUsd": 0.015]
        ]] as [String: Any])
        let topic = JarvisXWatch(id: "new-topic", interest: "Battery chemistry")
        let topicJSON = try JSONSerialization.jsonObject(with: JSONEncoder().encode(topic))
        let receipt = jsonResponse(status: 200, body: [
            "settings": ["xWatchlist": ["watches": [topicJSON]]], "options": [:], "credentials": []
        ] as [String: Any])
        let transport = FakeHTTPTransport([.response(initial), .response(HTTPResponse(statusCode: 409)),
                                           .response(updated), .response(receipt), .response(usage)])
        let api = JarvisSettingsClient(client: try makeClient(transport: transport, tokenStore: FakeTokenStore(token: "js.fixture")))
        let watches = try await api.loadSettings().xWatchlist().watches
        XCTAssertEqual(watches.map(\.id), ["fixture"])
        do {
            _ = try await api.saveXWatches(watches + [topic], expected: watches)
            XCTFail("A stale snapshot must fail")
        } catch JarvisSettingsClientError.conflict {}
        let fresh = try await api.loadSettings().xWatchlist().watches
        XCTAssertTrue(fresh.isEmpty)
        let saved = try await api.saveXWatches([topic], expected: fresh).xWatchlist().watches
        XCTAssertEqual(saved, [topic])
        let report = try await api.loadXWatchUsage()
        XCTAssertEqual(report.watches.first?.postReads, 3)
        XCTAssertEqual(report.watches.first?.estimatedUsd, 0.015)
        let requests = await transport.recordedRequests()
        XCTAssertEqual(requests.map(\.url.path), ["/api/settings", "/api/settings", "/api/settings", "/api/settings", "/api/settings/x-usage"])
        XCTAssertEqual(requests[1].method, .patch)
        let data = try XCTUnwrap(requests[1].body)
        let payload = try JSONDecoder().decode(JarvisSettingsValue.self, from: data)
        XCTAssertEqual(payload["expectedXWatches"], try JSONDecoder().decode(JarvisSettingsValue.self, from: JSONEncoder().encode(watches)))
        guard case .array(let sent)? = payload["settings"]?["xWatchlist"]?["watches"] else { return XCTFail("Missing watch array") }
        XCTAssertEqual(sent.last?["handle"], .null)
        XCTAssertEqual(sent.last?["delivery"], .string("inbox"))
    }

    func testXWatchPrioritiesAreOptedInAndNeverSentUnranked() async throws {
        var watch = JarvisXWatch(id: "fixture", interest: "Release dates")
        watch.priority = .critical
        let watchJSON = try JSONSerialization.jsonObject(with: JSONEncoder().encode(watch))
        let ranked = jsonResponse(status: 200, body: [
            "settings": ["xWatchlist": ["watches": [watchJSON]]], "options": [:], "credentials": [], "watchPriorities": 1
        ] as [String: Any])
        let legacy = jsonResponse(status: 200, body: [
            "settings": ["xWatchlist": ["watches": [["id": "fixture", "interest": "Release dates", "delivery": "inbox", "enabled": true]]]],
            "options": [:], "credentials": []
        ] as [String: Any])
        let transport = FakeHTTPTransport([.response(ranked), .response(legacy), .response(ranked)])
        let api = JarvisSettingsClient(client: try makeClient(transport: transport, tokenStore: FakeTokenStore(token: "js.fixture")))
        let rankedRead = try await api.loadRankedXWatchSettings()
        XCTAssertTrue(rankedRead.ranksXWatches)
        XCTAssertEqual(try rankedRead.xWatchlist().watches.first?.priority, .critical)
        let legacyRead = try await api.loadSettings()
        XCTAssertFalse(legacyRead.ranksXWatches)
        var unranked = watch
        unranked.priority = nil
        do {
            _ = try await api.saveXWatches([unranked], expected: [watch], ranked: true)
            XCTFail("A ranked save without a priority must be refused")
        } catch JarvisSettingsClientError.invalidRequest {}
        _ = try await api.saveXWatches([watch], expected: [watch], ranked: true)
        let requests = await transport.recordedRequests()
        XCTAssertEqual(requests.count, 3)
        XCTAssertTrue(requests[0].url.absoluteString.contains("watchPriorities=1"))
        XCTAssertFalse(requests[1].url.absoluteString.contains("watchPriorities"))
        XCTAssertTrue(requests[2].url.absoluteString.contains("watchPriorities=1"))
    }

    func testXWatchValidationAndRebasePreserveChangesFromOtherDevices() {
        XCTAssertEqual(JarvisXWatch.normalizedHandle(" @Demo_ACCOUNT "), "demo_account")
        XCTAssertNil(JarvisXWatch.normalizedHandle("user name"))
        XCTAssertNil(JarvisXWatch.normalizedHandle("@@name"))
        XCTAssertEqual(JarvisXWatch.normalizedInterest("  Battery   chemistry "), "Battery chemistry")
        XCTAssertNil(JarvisXWatch.normalizedInterest("😄"))
        XCTAssertEqual(JarvisXWatch.normalizedInterest("line\r\nbreak"), "line\nbreak")
        let longInterest = String(repeating: "Codex resets ", count: 30).trimmingCharacters(in: .whitespaces)
        XCTAssertEqual(JarvisXWatch.normalizedInterest(longInterest), longInterest)
        XCTAssertNil(JarvisXWatch.normalizedInterest("Codex\u{0}resets"))
        let original = JarvisXWatch(id: "sample", interest: "Quarterly reports")
        var edited = original
        edited.interest = "Annual reports"
        var elsewhere = original
        elsewhere.enabled = false
        elsewhere.delivery = .push
        let merged = edited.applyingChanges(from: original, to: elsewhere)
        XCTAssertEqual(merged.interest, "Annual reports")
        XCTAssertEqual(merged.delivery, .push)
        XCTAssertFalse(merged.enabled)
    }

    func testNotePreferenceReorderKeepsUnseenPinsAndRemapsTasksAndVisits() throws {
        var preferences = JarvisNotesPreferences()
        for path in ["B.md", "A.md", "New.md"] { preferences.apply(.init(.pinNote, path: path)) }
        preferences.apply(.init(.orderNotes, paths: ["B.md", "A.md"]))
        XCTAssertEqual(preferences.pinnedNotePaths, ["New.md", "B.md", "A.md"])
        preferences.apply(.visit("A.md", at: Date(timeIntervalSince1970: 10)))
        preferences.apply(.visit("B.md", at: Date(timeIntervalSince1970: 20)))
        preferences.apply(.visit("A.md", at: Date(timeIntervalSince1970: 5)))
        preferences.apply(.init(.pinTask, id: "A.md#original"))
        preferences.apply(.init(.renameNote, from: "A.md", to: "C.md"))
        XCTAssertEqual(preferences.recentVisits.map(\.path), ["B.md", "C.md"])
        XCTAssertEqual(preferences.pinnedTaskIds, ["C.md#original"])
        preferences.apply(.init(.replaceTask, from: "C.md#original", to: "C.md#revised"))
        XCTAssertEqual(preferences.pinnedTaskIds, ["C.md#revised"])
        preferences.apply(.init(.removeNote, path: "C.md"))
        XCTAssertEqual(preferences.pinnedNotePaths, ["New.md", "B.md"])
        XCTAssertEqual(preferences.recentVisits.map(\.path), ["B.md"])
        XCTAssertEqual(preferences.pinnedTaskIds, [])
    }

    func testNotePreferenceWriteUsesTheExplicitOperationAndChecksItsReceipt() async throws {
        let response = jsonResponse(status: 200, body: [
            "pinnedNotePaths": ["Sample.md"], "pinnedTaskIds": [], "recentVisits": [],
            "taskSort": "due", "noteSort": "updated", "appliedSequence": 7
        ] as [String: Any])
        let transport = FakeHTTPTransport([.response(response), .response(response)])
        let api = JarvisNotesClient(client: try makeClient(transport: transport, tokenStore: FakeTokenStore(token: "owner.fixture.token")))
        let id = UUID()
        let result = try await api.updatePreferences(clientId: id, sequence: 7, change: .init(.pinNote, path: "Sample.md"))
        XCTAssertEqual(result.pinnedNotePaths, ["Sample.md"])
        do {
            _ = try await api.updatePreferences(clientId: id, sequence: 8, change: .init(.unpinNote, path: "Sample.md"))
            XCTFail("An acknowledgement of an older write must leave this write pending")
        } catch JarvisNotesClientError.invalidResponse {}
        let requests = await transport.recordedRequests()
        XCTAssertEqual(requests.first?.url.path, "/api/notes/preferences")
        let data = try XCTUnwrap(requests.first?.body)
        let object = try XCTUnwrap(try JSONSerialization.jsonObject(with: data) as? [String: Any])
        XCTAssertEqual(object["clientId"] as? String, id.uuidString.lowercased())
        XCTAssertEqual(object["sequence"] as? Int, 7)
        XCTAssertEqual(object["operations"] as? [[String: String]], [["op": "pinNote", "path": "Sample.md"]])
    }

    func testInboxItemsReadSupportsScopeFilterAndUnknownLegacyScope() async throws {
        let body: [String: Any] = [
            "items": [
                ["id": "11111111", "path": "Inbox/2026-12-01 Work idea.md", "title": "Work idea",
                 "excerpt": "Plan", "scope": "work", "date": "2026-12-01", "closed": false],
                ["id": "22222222", "path": "Inbox/Old idea.md", "title": "Old idea", "excerpt": "", "closed": false],
            ],
            "truncated": false,
        ]
        let transport = FakeHTTPTransport([
            .response(jsonResponse(status: 200, body: body)),
            .response(jsonResponse(status: 200, body: body)),
        ])
        let notes = JarvisNotesClient(client: try makeClient(transport: transport))
        let all = try await notes.inboxItems()
        XCTAssertEqual(all.count, 2)
        XCTAssertEqual(all[0].scope, .work)
        XCTAssertNil(all[1].scope)
        _ = try await notes.inboxItems(scope: .personal)
        let requests = await transport.recordedRequests()
        XCTAssertEqual(requests.map(\.url.path), ["/api/inbox/items", "/api/inbox/items"])
        XCTAssertEqual(requests[0].url.query, "limit=200")
        XCTAssertEqual(requests[1].url.query, "limit=200&scope=personal")
    }

    func testInboxPageKeepsTheServersCutFlagAndSaysItsOwnCut() async throws {
        let valid: [String: Any] = ["id": "11111111", "path": "Inbox/Ok.md", "title": "Ok", "excerpt": "", "closed": false]
        let bad: [String: Any] = ["id": "not-hex", "path": "Inbox/Bad.md", "title": "Bad", "excerpt": "", "closed": false]
        let many: [[String: Any]] = (0..<201).map { (index: Int) -> [String: Any] in
            ["id": String(format: "%08x", index), "path": "Inbox/N\(index).md", "title": "N\(index)", "excerpt": "", "closed": false]
        }
        let transport = FakeHTTPTransport([
            .response(jsonResponse(status: 200, body: ["items": [valid, bad], "truncated": true])),
            .response(jsonResponse(status: 200, body: ["items": many, "truncated": false])),
        ])
        let notes = JarvisNotesClient(client: try makeClient(transport: transport))
        let cut = try await notes.inboxPage()
        XCTAssertEqual(cut.items.map(\.id), ["11111111"], "the malformed note is left out")
        XCTAssertTrue(cut.truncated, "a malformed note does not hide the server's cut")
        let over = try await notes.inboxPage()
        XCTAssertEqual(over.items.count, 200)
        XCTAssertTrue(over.truncated, "notes dropped by the app's own limit are said as a cut")
    }

    func testInboxClosedReadAsksForClosedNotesAndKeepsTheirClosedFlag() async throws {
        let body: [String: Any] = [
            "items": [
                ["id": "11111111", "path": "Inbox/Open.md", "title": "Open", "excerpt": "", "closed": false],
                ["id": "22222222", "path": "Inbox/Closed/Done.md", "title": "Done", "excerpt": "", "closed": true],
            ],
            "truncated": false,
        ]
        let transport = FakeHTTPTransport([.response(jsonResponse(status: 200, body: body))])
        let notes = JarvisNotesClient(client: try makeClient(transport: transport))
        let items = try await notes.inboxItems(scope: .work, includeClosed: true)
        XCTAssertEqual(items.map(\.closed), [false, true])
        let requests = await transport.recordedRequests()
        XCTAssertEqual(requests.first?.url.query, "limit=200&scope=work&includeClosed=true")
    }

    func testInboxItemsKeepTheListWhenOneItemIsMalformedOrHasDotsInItsName() async throws {
        let body: [String: Any] = [
            "items": [
                ["id": "11111111", "path": "Inbox/Thinking about it... later.md", "title": "Thinking...",
                 "excerpt": "", "closed": false],
                ["id": "not-hex", "path": "Inbox/Bad.md", "title": "Bad", "excerpt": "", "closed": false],
                ["id": "33333333", "title": "No path", "excerpt": "", "closed": false],
            ],
            "truncated": false,
        ]
        let transport = FakeHTTPTransport([.response(jsonResponse(status: 200, body: body))])
        let notes = JarvisNotesClient(client: try makeClient(transport: transport))
        let items = try await notes.inboxItems()
        XCTAssertEqual(items.map(\.id), ["11111111"])
        XCTAssertNil(items[0].createdAt)
        XCTAssertNil(items[0].lastNudgedAt)
        XCTAssertNil(items[0].lastFeedback)
        XCTAssertNil(items[0].lastFeedbackAt)
    }

    func testInboxItemDatesDetailFeedbackCloseAndErrors() async throws {
        let sha1 = String(repeating: "a", count: 40)
        let sha2 = String(repeating: "b", count: 40)
        let listBody: [String: Any] = [
            "items": [
                [
                    "id": "abcdef01",
                    "path": "Inbox/Follow up.md",
                    "title": "Follow up",
                    "excerpt": "Short note",
                    "closed": false,
                    "scope": "work",
                    "date": "2026-11-16",
                    "createdAt": "2026-11-16T08:00:00.000Z",
                    "lastNudgedAt": "2026-11-16T10:30:00.000Z",
                    "lastFeedback": "up",
                    "lastFeedbackAt": "2026-11-16T11:00:00.000Z",
                ],
            ],
            "truncated": false,
        ]
        let detailBody: [String: Any] = [
            "item": [
                "id": "abcdef01",
                "path": "Inbox/Follow up.md",
                "title": "Follow up",
                "excerpt": "Short note",
                "closed": false,
                "scope": "work",
                "date": "2026-11-16",
                "createdAt": "2026-11-16T08:00:00.000Z",
                "sha": sha1,
                "content": "# Follow up\nFull body text.",
            ],
        ]
        let feedbackBody: [String: Any] = [
            "item": [
                "id": "abcdef01",
                "path": "Inbox/Follow up.md",
                "title": "Follow up",
                "excerpt": "Short note",
                "closed": false,
                "scope": "work",
                "date": "2026-11-16",
                "createdAt": "2026-11-16T08:00:00.000Z",
                "lastFeedback": "down",
                "lastFeedbackAt": "2026-11-16T12:00:00.000Z",
                "sha": sha2,
                "content": "# Follow up\nFull body text.",
            ],
        ]
        let closeBody: [String: Any] = [
            "item": [
                "id": "abcdef01",
                "path": "Inbox/Closed/Follow up.md",
                "title": "Follow up",
                "excerpt": "Short note",
                "closed": true,
                "scope": "work",
            ],
        ]
        let transport = FakeHTTPTransport([
            .response(jsonResponse(status: 200, body: listBody)),
            .response(jsonResponse(status: 200, body: detailBody)),
            .response(jsonResponse(status: 200, body: feedbackBody)),
            .response(jsonResponse(status: 200, body: closeBody)),
            .response(jsonResponse(status: 404, body: ["error": "not_found"])),
            .response(jsonResponse(status: 409, body: ["error": "conflict"])),
        ])
        let notes = JarvisNotesClient(client: try makeClient(transport: transport))

        let listed = try await notes.inboxItems()
        XCTAssertEqual(listed.count, 1)
        XCTAssertEqual(listed[0].createdAt, "2026-11-16T08:00:00.000Z")
        XCTAssertEqual(listed[0].lastNudgedAt, "2026-11-16T10:30:00.000Z")
        XCTAssertEqual(listed[0].lastFeedback, .up)
        XCTAssertEqual(listed[0].lastFeedbackAt, "2026-11-16T11:00:00.000Z")

        let detail = try await notes.inboxItem(id: "abcdef01")
        XCTAssertEqual(detail.sha, sha1)
        XCTAssertEqual(detail.content, "# Follow up\nFull body text.")

        let feedback = try await notes.sendInboxFeedback(id: "abcdef01", rating: .down, expectedSha: sha1)
        XCTAssertEqual(feedback.item.lastFeedback, .down)
        XCTAssertEqual(feedback.sha, sha2)

        let closed = try await notes.closeInboxItem(id: "abcdef01", expectedSha: sha2)
        XCTAssertTrue(closed.item.closed)
        XCTAssertEqual(closed.item.path, "Inbox/Closed/Follow up.md")

        do {
            _ = try await notes.inboxItem(id: "abcdef01")
            XCTFail("Expected 404 to map to inboxNotFound")
        } catch let error as JarvisNotesClientError {
            XCTAssertEqual(error, .inboxNotFound)
        }

        do {
            _ = try await notes.closeInboxItem(id: "abcdef01", expectedSha: sha2)
            XCTFail("Expected 409 to map to inboxConflict")
        } catch let error as JarvisNotesClientError {
            XCTAssertEqual(error, .inboxConflict)
        }

        do {
            _ = try await notes.inboxItem(id: "BAD-ID")
            XCTFail("Expected invalid ID to be rejected before network")
        } catch let error as JarvisNotesClientError {
            XCTAssertEqual(error, .invalidRequest)
        }

        do {
            _ = try await notes.closeInboxItem(id: "abcdef01", expectedSha: "UPPER" + String(repeating: "a", count: 35))
            XCTFail("Expected invalid SHA to be rejected before network")
        } catch let error as JarvisNotesClientError {
            XCTAssertEqual(error, .invalidRequest)
        }

        let requests = await transport.recordedRequests()
        XCTAssertEqual(requests.map(\.url.path), [
            "/api/inbox/items",
            "/api/inbox/items/abcdef01",
            "/api/inbox/items/abcdef01/feedback",
            "/api/inbox/items/abcdef01/close",
            "/api/inbox/items/abcdef01",
            "/api/inbox/items/abcdef01/close",
        ])
    }

    func testTodayBudgetKeepsVisibleTargetsWhenActiveEnergyIsUnknown() throws {
        let data = Data(#"{"localDate":"2026-05-02","kcal":{"restingKcal":1950,"activeKcal":null,"deficitKcal":0,"remainingKcal":null}}"#.utf8)
        let budget = try JSONDecoder().decode(JarvisTodayNutritionBudget.self, from: data)
        XCTAssertEqual(budget.kcal.restingKcal, 1950)
        XCTAssertNil(budget.kcal.activeKcal)
        XCTAssertEqual(budget.kcal.deficitKcal, 0)
        XCTAssertNil(budget.kcal.remainingKcal)
    }

    func testLocationObservationsAndPermissionUpdatesReachSettingsTransport() async throws {
        let fix = try XCTUnwrap(DeviceLocationSettings.patch(city: "Copenhagen", latitude: 55.676, longitude: 12.568))
        let patches = try [fix] + ["not_determined", "denied", "restricted"].map {
            try XCTUnwrap(DeviceLocationSettings.permissionPatch($0))
        }
        let response = jsonResponse(status: 200, body: ["settings": [:], "options": [:], "credentials": []])
        let transport = FakeHTTPTransport(patches.map { _ in .response(response) })
        let settings = JarvisSettingsClient(client: try makeClient(transport: transport, tokenStore: FakeTokenStore(token: "js.fixture")))
        for patch in patches { _ = try await settings.saveSettings(patch) }
        let requests = await transport.recordedRequests()
        XCTAssertEqual(requests.count, patches.count)
        for (request, patch) in zip(requests, patches) {
            XCTAssertEqual(request.method, .patch)
            XCTAssertEqual(request.url.path, "/api/settings")
            XCTAssertEqual(try JSONDecoder().decode(JarvisSettingsPatch.self, from: XCTUnwrap(request.body)), patch)
        }
    }

    func testAppearanceRegistryCanValidateNewFieldsBeforeSaving() async throws {
        let registry = try JSONDecoder().decode(JarvisSettingsValue.self, from: Data(#"""
        {
            "example-toggle": {"schema": {"type": "boolean"}},
            "example-strength": {"schema": {"type": "number", "minimum": 0.1, "maximum": 0.9}},
            "example-shade": {"schema": {"type": ["string", "null"]}}
        }
        """#.utf8))
        let response = jsonResponse(status: 200, body: ["settings": [:], "options": [:], "credentials": []])
        let transport = FakeHTTPTransport([.response(response)])
        let client = JarvisSettingsClient(client: try makeClient(transport: transport, tokenStore: FakeTokenStore(token: "js.fixture")))
        let valid = JarvisSettingsPatch(areas: ["appearance": [
            "example-toggle": .boolean(true), "example-strength": .number(0.5), "example-shade": .null,
        ]])

        let invalid: [[String: JarvisSettingsValue]] = [
            ["unknown": .boolean(true)], ["example-strength": .integer(1)], ["example-shade": .string("red")],
        ]
        for fields in invalid {
            do {
                _ = try await client.saveSettings(.init(areas: ["appearance": fields]), appearanceRegistry: registry)
                XCTFail("Invalid appearance field reached the transport")
            } catch JarvisSettingsClientError.invalidRequest {}
        }

        _ = try await client.saveSettings(valid, appearanceRegistry: registry)
        let requests = await transport.recordedRequests()
        XCTAssertEqual(requests.count, 1)
        let body = try XCTUnwrap(requests.first?.body)
        XCTAssertEqual(try JSONDecoder().decode(JarvisSettingsPatch.self, from: body), valid)
    }

    func testBackdropPictureUploadSendsOneMultipartFileAndReadsTheStoredRevision() async throws {
        let revision = String(repeating: "ab", count: 16)
        let reply = jsonResponse(status: 201, body: ["revision": revision, "width": 1200, "height": 800, "size": 90_000])
        let transport = FakeHTTPTransport([.response(reply)])
        let settings = JarvisSettingsClient(client: try makeClient(transport: transport, tokenStore: FakeTokenStore(token: "js.fixture")))
        let png = Data([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 0])

        let upload = try await settings.uploadBackdropPicture(png)

        XCTAssertEqual(upload, JarvisBackdropUpload(revision: revision, width: 1200, height: 800, size: 90_000))
        let requests = await transport.recordedRequests()
        let request = try XCTUnwrap(requests.first)
        XCTAssertEqual(request.method, .post)
        XCTAssertEqual(request.url.path, "/api/settings/appearance/backdrop")
        XCTAssertEqual(request.headers["Authorization"], authorization("js.fixture"))
        XCTAssertTrue(try XCTUnwrap(request.headers["Content-Type"]).hasPrefix("multipart/form-data; boundary=jarvis-"))
        let body = try XCTUnwrap(request.body)
        XCTAssertNotNil(body.range(of: Data(#"name="file"; filename="backdrop.png""#.utf8)))
        XCTAssertNotNil(body.range(of: Data("Content-Type: image/png".utf8)))
    }

    func testBackdropPictureUploadKeepsTheServersSentenceAndNeverSendsAnUnreadableFile() async throws {
        let sentence = "That picture is too large. Choose one under 10 MB."
        let transport = FakeHTTPTransport([
            .response(jsonResponse(status: 413, body: ["error": sentence])),
            .response(HTTPResponse(statusCode: 503)),
        ])
        let settings = JarvisSettingsClient(client: try makeClient(transport: transport, tokenStore: FakeTokenStore(token: "js.fixture")))
        let jpeg = Data([0xFF, 0xD8, 0xFF, 0xE0, 0, 0])

        do {
            _ = try await settings.uploadBackdropPicture(jpeg)
            XCTFail("A refused picture was accepted")
        } catch JarvisBackdropError.refused(let text) {
            XCTAssertEqual(text, sentence)
        }
        do {
            _ = try await settings.uploadBackdropPicture(jpeg)
            XCTFail("An unavailable store was accepted")
        } catch JarvisSettingsClientError.unavailable {}
        for data in [Data(), Data("not a picture".utf8), Data(repeating: 0xFF, count: 4)] {
            do {
                _ = try await settings.uploadBackdropPicture(data)
                XCTFail("A file that is not a picture reached the transport")
            } catch JarvisBackdropError.refused {}
        }
        let tooLarge = Data([0xFF, 0xD8, 0xFF]) + Data(count: JarvisBackdropRules.uploadLimit)
        do {
            _ = try await settings.uploadBackdropPicture(tooLarge)
            XCTFail("An oversized picture reached the transport")
        } catch JarvisBackdropError.refused {}
        let sent = await transport.recordedRequests().count
        XCTAssertEqual(sent, 2)
    }

    func testBackdropPictureDownloadAcceptsOnlyAStoredJpegOfThatRevision() async throws {
        let revision = String(repeating: "0f", count: 16)
        let jpeg = Data([0xFF, 0xD8, 0xFF, 0xE0, 1, 2, 3])
        let transport = FakeHTTPTransport([
            .response(HTTPResponse(statusCode: 200, headers: ["content-type": "image/jpeg"], body: jpeg)),
            .response(HTTPResponse(statusCode: 200, headers: ["content-type": "text/html"], body: Data("<!doctype html>".utf8))),
            .response(HTTPResponse(statusCode: 404)),
        ])
        let settings = JarvisSettingsClient(client: try makeClient(transport: transport, tokenStore: FakeTokenStore(token: "js.fixture")))

        let loaded = try await settings.loadBackdropPicture(revision: revision)
        XCTAssertEqual(loaded, jpeg)
        for expected: JarvisSettingsClientError in [.invalidResponse, .notFound] {
            do {
                _ = try await settings.loadBackdropPicture(revision: revision)
                XCTFail("An unreadable answer was accepted")
            } catch {
                XCTAssertEqual(error as? JarvisSettingsClientError, expected)
            }
        }
        do {
            _ = try await settings.loadBackdropPicture(revision: "../../settings")
            XCTFail("A path was accepted as a revision")
        } catch JarvisSettingsClientError.invalidRequest {}
        let requests = await transport.recordedRequests()
        XCTAssertEqual(requests.map(\.url.path), Array(repeating: "/api/settings/appearance/backdrop/\(revision)", count: 3))
        XCTAssertEqual(requests.first?.headers["Accept"], "image/jpeg")
    }

    func testBackdropFieldsValidateAgainstTheSyncedRegistryBeforeSaving() async throws {
        let registry = try JSONDecoder().decode(JarvisSettingsValue.self, from: Data(#"""
        {
            "backdrop": {"schema": {"type": "string", "enum": ["dots", "color", "image"]}},
            "backdrop-color": {"schema": {"type": ["string", "null"], "pattern": "^#[0-9a-fA-F]{6}$", "maxLength": 7}},
            "backdrop-image": {"schema": {"type": ["string", "null"], "pattern": "^[0-9a-f]{32}$", "minLength": 32, "maxLength": 32}}
        }
        """#.utf8))
        let revision = String(repeating: "c3", count: 16)
        let response = jsonResponse(status: 200, body: ["settings": [:], "options": [:], "credentials": []])
        let transport = FakeHTTPTransport([.response(response), .response(response)])
        let settings = JarvisSettingsClient(client: try makeClient(transport: transport, tokenStore: FakeTokenStore(token: "js.fixture")))

        let invalid: [[String: JarvisSettingsValue]] = [
            ["backdrop": .string("video")], ["backdrop-image": .string("#FFAA00")], ["backdrop-image": .string(String(repeating: "A", count: 32))],
            ["backdrop-image": .string("abc")], ["backdrop-color": .string(revision)], ["backdrop-color": .integer(1)],
        ]
        for fields in invalid {
            do {
                _ = try await settings.saveSettings(.init(areas: ["appearance": fields]), appearanceRegistry: registry)
                XCTFail("An invalid backdrop field reached the transport")
            } catch JarvisSettingsClientError.invalidRequest {}
        }
        let valid = JarvisSettingsPatch(areas: ["appearance": [
            "backdrop": .string("image"), "backdrop-image": .string(revision), "backdrop-color": .string("#2A2523"),
        ]])
        _ = try await settings.saveSettings(valid, appearanceRegistry: registry)
        let reverted = JarvisSettingsPatch(areas: ["appearance": [
            "backdrop": .string("dots"), "backdrop-image": .null, "backdrop-color": .null,
        ]])
        _ = try await settings.saveSettings(reverted, appearanceRegistry: registry)
        let sent = await transport.recordedRequests().count
        XCTAssertEqual(sent, 2)
    }

    func testOnlyThePresentStandingInstructionIsAcceptedAsAModeInstruction() throws {
        func patch(_ mode: String) -> JarvisSettingsPatch {
            .init(areas: ["personality": ["modeInstructions": .object([mode: .string("Be brief.")])]])
        }
        try JarvisSettingsLogic.validateSettingsPatch(patch("present"))
        for retired in ["away", "on_the_move"] {
            XCTAssertThrowsError(try JarvisSettingsLogic.validateSettingsPatch(patch(retired)))
        }
    }

    func testSharedViewInstructionIsAnOrdinarySettingThatKeepsABlankAndNeverTouchesTheDeviceVoiceRoute() async throws {
        func patch(_ text: String) -> JarvisSettingsPatch {
            .init(areas: ["voice": ["sharedViewInstruction": .string(text)]])
        }
        XCTAssertEqual(JarvisSettingsSaveModel.patch("voice.sharedViewInstruction", .string("")), patch(""))
        for accepted in ["", "Watch for errors.\nTell me.\t", String(repeating: "a", count: 2_000)] {
            try JarvisSettingsLogic.validateSettingsPatch(patch(accepted))
        }
        for refused in [String(repeating: "a", count: 2_001), "bad\u{0007}bell"] {
            XCTAssertThrowsError(try JarvisSettingsLogic.validateSettingsPatch(patch(refused)))
        }
        XCTAssertThrowsError(try JarvisSettingsLogic.validateSettingsPatch(.init(areas: ["voice": ["sharedViewInstruction": .null]])))

        let kept = jsonResponse(status: 200, body: ["settings": ["voice": ["sharedViewInstruction": ""]], "options": [:], "credentials": []])
        let transport = FakeHTTPTransport([.response(kept)])
        let settings = JarvisSettingsClient(client: try makeClient(transport: transport, tokenStore: FakeTokenStore(token: "js.fixture")))
        let saved = try await settings.saveSettings(patch(""))
        XCTAssertEqual(saved.settings, .object(["voice": .object(["sharedViewInstruction": .string("")])]), "the server's blank stays blank")
        let requests = await transport.recordedRequests()
        let request = try XCTUnwrap(requests.first)
        XCTAssertEqual(request.method, .patch)
        XCTAssertEqual(request.url.path, "/api/settings")
        XCTAssertEqual(try JSONDecoder().decode(JarvisSettingsPatch.self, from: XCTUnwrap(request.body)), patch(""))
    }

    func testNowFeedDecodesWithAndWithoutTheRetiredAwayModeField() throws {
        let base = #""running":[],"items":[],"updatedAt":"2026-10-30T09:34:00Z","confirmations":[]"#
        for body in ["{\(base),\"awayMode\":false}", "{\(base)}"] {
            let feed = try JSONDecoder().decode(JarvisNowFeed.self, from: Data(body.utf8))
            XCTAssertEqual(feed.updatedAt, "2026-10-30T09:34:00Z")
        }
    }

    func testChatNowBarShowsOnlyForWorkThatNeedsDanOrUnreadableActivity() throws {
        let now = ISO8601DateFormatter().string(from: Date())
        let quiet = BackgroundTaskPresentation(tasks: [
            BackgroundTaskRecord(jobId: "1", kind: "research", title: "Running", status: .running,
                                 startedAt: now, updatedAt: now),
            BackgroundTaskRecord(jobId: "2", kind: "image", title: "Quiet failure", status: .failed,
                                 startedAt: now, updatedAt: now),
        ])
        func feed(_ category: String, confirmations: String = "") throws -> JarvisNowFeed {
            let body = #"{"running":[],"items":[{"id":"1","category":"\#(category)","title":"Item","at":"\#(now)"}],"#
                + #""updatedAt":"\#(now)","confirmations":[\#(confirmations)]}"#
            return try JSONDecoder().decode(JarvisNowFeed.self, from: Data(body.utf8))
        }
        func title(_ feed: JarvisNowFeed?, isUnavailable: Bool = false) -> String? {
            JarvisNowBar.title(needsYou: JarvisNowBar.needsYouCount(feed: feed, tasks: quiet),
                               isUnavailable: isUnavailable)
        }

        XCTAssertNil(title(nil))
        XCTAssertNil(title(try feed("release")))
        XCTAssertEqual(title(try feed("release"), isUnavailable: true), "Now unavailable · Retry")
        let approval = #"{"id":"c","actionKind":"delete","summary":"Delete","expiresAt":"\#(now)"}"#
        XCTAssertEqual(title(try feed("release", confirmations: approval)), "Needs you · 1")
        XCTAssertEqual(title(try feed("alert"), isUnavailable: true), "Needs you · 1")
    }

    func testOwnerCanReadEditAndReopenBothTargetPages() async throws {
        for training in [true, false] {
            let kind = training ? "training" : "nutrition"
            let keys = training ? ["gymSessionsPerWeek", "runSessionsPerWeek", "dailySteps"] : ["deficitKcal", "restingKcal", "proteinGrams"]
            let values = training ? [(0, 21, "sessions/week"), (0, 21, "sessions/week"), (0, 100_000, "steps/day")] :
                [(0, 2000, "kcal"), (1000, 4000, "kcal"), (30, 400, "g")]
            let bounds: [String: [String: Any]] = Dictionary(uniqueKeysWithValues: zip(keys, values).map { key, value in
                (key, ["label": key, "min": value.0, "max": value.1, "unit": value.2])
            })
            var targets: [String: Any] = Dictionary(uniqueKeysWithValues: keys.map { ($0, NSNull()) })
            let empty = jsonResponse(status: 200, body: ["targets": targets, "bounds": bounds, "missing": keys, "updatedAt": NSNull()])
            targets[keys[0]] = 0
            let saved = jsonResponse(status: 200, body: ["targets": targets, "bounds": bounds, "missing": Array(keys.dropFirst()), "updatedAt": "2026-11-22T18:05:43.917Z"])
            let transport = FakeHTTPTransport([.response(empty), .response(saved), .response(saved)])
            let settings = JarvisSettingsClient(client: try makeClient(transport: transport, tokenStore: FakeTokenStore(token: "js.fixture")))
            let initial = training ? try await settings.loadTrainingTargets() : try await settings.loadNutritionTargets()
            let changes: [String: Int?] = [keys[0]: 0]
            let written = training ? try await settings.saveTrainingTargets(changes, bounds: initial.bounds) :
                try await settings.saveNutritionTargets(changes, bounds: initial.bounds)
            let reopened = training ? try await settings.loadTrainingTargets() : try await settings.loadNutritionTargets()
            XCTAssertEqual(initial.missing, keys)
            XCTAssertEqual(written, reopened)
            XCTAssertEqual(reopened.targets[keys[0]], .integer(0))
            let requests = await transport.recordedRequests()
            XCTAssertEqual(requests.map(\.method), [.get, .patch, .get])
            XCTAssertTrue(requests.allSatisfy { $0.url.path == "/api/health/\(kind)-targets" && $0.headers["Authorization"] == authorization("js.fixture") })
            XCTAssertEqual(try JSONDecoder().decode([String: Int].self, from: XCTUnwrap(requests[1].body)), [keys[0]: 0])
        }
    }

    func testTargetPagesDistinguishEmptyWebAndMalformedRepliesFromRouteErrors() async throws {
        let cases: [(HTTPResponse, JarvisSettingsClientError)] = [
            (HTTPResponse(statusCode: 200), .emptyResponse),
            (HTTPResponse(statusCode: 200, headers: ["content-type": "text/html; charset=utf-8"],
                          body: Data("<!doctype html>".utf8)), .webPageResponse),
            (jsonResponse(status: 200, body: ["targets": [:]]), .invalidResponse),
            (HTTPResponse(statusCode: 404), .notFound),
        ]
        for (reply, expected) in cases {
            let transport = FakeHTTPTransport([.response(reply), .response(reply)])
            let settings = JarvisSettingsClient(client: try makeClient(transport: transport))
            for isTraining in [true, false] {
                do {
                    _ = isTraining ? try await settings.loadTrainingTargets() : try await settings.loadNutritionTargets()
                    XCTFail("Expected target load failure")
                } catch {
                    XCTAssertEqual(error as? JarvisSettingsClientError, expected)
                }
            }
        }
    }

    func testCalendarWindowOnlyRestoresTheSameSelectionAndKeepsPartialResults() async throws {
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        let range = DateInterval(start: now, duration: 86400)
        let page = JarvisCalendarEventsPage(
            entries: [.init(id: "1", title: "Test", start: now, end: range.end, calendarId: "a", readOnly: true)],
            truncated: true, failedCalendarIds: ["b"]
        )
        let cache = JarvisCache(storage: JarvisInMemoryCacheStorage(), now: { now })
        await cache.bind(account: "test")
        let repository = JarvisRepository<JarvisCalendarWindow>(cache: cache, kind: .calendar, scope: "window") { _ in
            .modified(.init(range: range, calendars: ["a", "b"], page: page, readAt: now), validator: nil)
        }
        _ = await repository.resolve(force: true)
        let offline = JarvisRepository<JarvisCalendarWindow>(cache: cache, kind: .calendar, scope: "window") { _ in
            throw JarvisTodayDataError.offline
        }
        let read = await offline.resolve(force: true)
        let copy = try XCTUnwrap(read.value)
        XCTAssertEqual(read.error as? JarvisTodayDataError, .offline)
        XCTAssertEqual(copy.page, page)
        XCTAssertTrue(copy.matches(range: range, calendars: ["a", "b"]))
        XCTAssertFalse(copy.matches(range: range, calendars: ["b"]))
        XCTAssertFalse(copy.matches(range: .init(start: range.end, duration: 86400), calendars: ["a", "b"]))
        await cache.invalidateAll(kind: .calendar)
        let afterEdit = await offline.cachedValue()
        XCTAssertNil(afterEdit)
    }

    func testCalendarReadDecodesCalendarFieldsAndWritesCarryTheCalendarId() async throws {
        let event: [String: Any] = [
            "id": "e1", "subject": "Planning", "start": "2026-12-07T09:00:00.000Z", "end": "2026-12-07T10:00:00.000Z",
            "allDay": false, "etag": "\"1\"", "calendarId": "team#group@example.invalid", "readOnly": true,
            "transparency": "free", "reminders": ["useDefault": false, "minutes": [10, 1440]], "noteId": "note-1",
            "canDelete": false,
        ]
        let transport = FakeHTTPTransport([
            .response(jsonResponse(status: 200, body: [
                "status": "ok", "calendars": [["id": "primary", "name": "Personal", "colour": "#3366cc",
                                              "accessRole": "owner", "primary": true, "selected": true]],
            ] as [String: Any])),
            .response(jsonResponse(status: 200, body: [
                "timeZone": "UTC", "truncated": false, "events": [event], "failedCalendarIds": ["gone@example.invalid"],
            ] as [String: Any])),
            .response(jsonResponse(status: 200, body: ["id": "series-2"])),
            .response(jsonResponse(status: 400, body: ["error": "This series has guests."])),
            .response(HTTPResponse(statusCode: 204)),
            .response(jsonResponse(status: 503, body: ["error": "Only partly changed.", "code": "series_partly_changed"])),
            .response(jsonResponse(status: 503, body: ["error": "iCloud Calendar is unavailable."])),
        ])
        let source = JarvisBackendCalendarSource(client: try makeClient(transport: transport))
        let list = try await source.calendars()
        XCTAssertFalse(list.needsConsent)
        XCTAssertEqual(list.defaultWritable?.id, "primary")

        let page = try await source.fetch(
            from: Date(timeIntervalSince1970: 0), to: Date(timeIntervalSince1970: 86_400), query: "plan",
            calendarIds: ["primary", "team#group@example.invalid", "a+b@example.invalid"]
        )
        let entry = try XCTUnwrap(page.entries.first)
        XCTAssertEqual(page.failedCalendarIds, ["gone@example.invalid"])
        XCTAssertEqual(entry.calendarId, "team#group@example.invalid")
        XCTAssertEqual(entry.readOnly, true)
        XCTAssertEqual(entry.transparency, "free")
        XCTAssertEqual(entry.reminders, JarvisCalendarReminders(useDefault: false, minutes: [10, 1440]))
        XCTAssertEqual(entry.noteId, "note-1")
        XCTAssertEqual(CalendarEventDraft(entry).canDelete, false)

        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = try XCTUnwrap(TimeZone(secondsFromGMT: 0))
        let newSeries = try await source.save(
            id: "e1", title: "Planning", start: entry.start, end: entry.end, allDay: false, calendar: calendar,
            version: "\"1\"", location: "", description: nil, recurrence: nil, calendarId: "team#group@example.invalid",
            reminders: JarvisCalendarReminders(useDefault: false, minutes: []), noteLink: .remove, following: true
        )
        XCTAssertEqual(newSeries, "series-2")
        do {
            try await source.delete(id: "e1", version: "\"1\"", calendarId: "team#group@example.invalid", following: true)
            XCTFail("Expected the server's reason")
        } catch {
            XCTAssertEqual(error as? JarvisCalendarSourceError, .refused("This series has guests."))
        }
        try await source.delete(id: "e1", version: "\"1\"", calendarId: "team#group@example.invalid")

        // A partly saved series change carries the server's sentence; any other 503 stays an outage.
        func saveSeries() async throws {
            _ = try await source.save(
                id: "e1", title: "Planning", start: entry.start, end: entry.end, allDay: false, calendar: calendar,
                version: "\"1\"", location: nil, description: nil, recurrence: nil, following: true
            )
        }
        do {
            try await saveSeries()
            XCTFail("Expected the partial change")
        } catch {
            XCTAssertEqual(error as? JarvisCalendarSourceError, .partlyChanged("Only partly changed."))
        }
        do {
            try await saveSeries()
            XCTFail("Expected the outage")
        } catch {
            XCTAssertEqual(error as? JarvisClientError, .serviceUnavailable)
        }
        let requests = await transport.recordedRequests()
        let query = try XCTUnwrap(URLComponents(url: requests[1].url, resolvingAgainstBaseURL: false)?.percentEncodedQuery)
        XCTAssertTrue(query.contains("calendarIds=primary,team%23group@example.invalid,a%2Bb@example.invalid"))
        XCTAssertTrue(query.contains("q=plan"))
        let body = try XCTUnwrap(requests[2].body)
        let object = try XCTUnwrap(try JSONSerialization.jsonObject(with: body) as? [String: Any])
        XCTAssertEqual(object["calendarId"] as? String, "team#group@example.invalid")
        XCTAssertEqual(object["scope"] as? String, "following")
        XCTAssertTrue(object["noteId"] is NSNull)
        XCTAssertEqual((object["reminders"] as? [String: Any])?["minutes"] as? [Int], [])
        let following = try XCTUnwrap(URLComponents(url: requests[3].url, resolvingAgainstBaseURL: false)?.percentEncodedQuery)
        XCTAssertTrue(following.contains("calendarId=team%23group@example.invalid"))
        XCTAssertTrue(following.contains("scope=following"))
        let plain = try XCTUnwrap(URLComponents(url: requests[4].url, resolvingAgainstBaseURL: false)?.percentEncodedQuery)
        XCTAssertFalse(plain.contains("scope"))
    }

    @MainActor
    func testICloudSplitSurvivesPartialConflictAndMissingOldOccurrenceUntilVerified() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("drafts-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let store = JarvisDraftStore(directory: directory, account: "a")
        let calendarId = "icloud:aaaaaaaaaaaaaaaa"
        let occurrence = "icloud_aaaaaaaaaaaaaaaa_20260406T170000_swim"
        let series = "icloud_aaaaaaaaaaaaaaaa__swim"
        func event(_ id: String) -> HTTPResponse {
            var value: [String: Any] = [
                "id": id, "calendarId": calendarId, "etag": "\"v1\"", "subject": "Swim", "canDelete": false,
                "start": "2026-04-06T15:00:00Z", "end": "2026-04-06T16:00:00Z", "allDay": false,
            ]
            if id == series { value["recurrence"] = ["RRULE:FREQ=WEEKLY;COUNT=5"] }
            else { value["recurringEventId"] = series }
            return jsonResponse(status: 200, body: ["event": value, "timeZone": "Europe/Copenhagen"])
        }
        let transport = FakeHTTPTransport([
            .response(event(occurrence)), .response(event(series)),
            .response(jsonResponse(status: 503, body: ["error": "Check the series.", "code": "series_partly_changed"])),
            .response(HTTPResponse(statusCode: 409)), .response(HTTPResponse(statusCode: 404)),
            .response(HTTPResponse(statusCode: 404)), .response(HTTPResponse(statusCode: 204)),
        ])
        let source = JarvisBackendCalendarSource(client: try makeClient(transport: transport))
        let start = Date(timeIntervalSince1970: 1_775_487_600)
        let draft = CalendarEventDraft(JarvisTodayCalendarEntry(
            id: occurrence, title: "Swim", start: start, end: start.addingTimeInterval(3600),
            recurringEventId: series, etag: "\"v1\"", calendarId: calendarId
        ))
        func open() -> JarvisCalendarEditSession {
            JarvisCalendarEditSession(draft: draft, source: source, calendar: Calendar(identifier: .gregorian),
                                      readOnly: false, calendarName: nil, drafts: store, onSaved: {}, onDeleted: { _ in })
        }
        let session = open()
        await session.load()
        await session.choose(.following)
        session.update { $0.title = "Swim club" }
        let first = await session.save()
        XCTAssertFalse(first)
        XCTAssertEqual(session.failure, "Check the series.")
        let retry = await session.save()
        XCTAssertFalse(retry)
        XCTAssertFalse(session.deletedOnServer)
        XCTAssertTrue(session.draftStored)
        XCTAssertTrue(session.canSave)
        let reopened = open()
        await reopened.load()
        XCTAssertEqual(reopened.scope, .following)
        XCTAssertEqual(reopened.active.title, "Swim club")
        XCTAssertFalse(reopened.deletedOnServer)
        XCTAssertTrue(reopened.canSave)
        let confirmed = await reopened.finish(confirmed: true)
        XCTAssertTrue(confirmed)
        XCTAssertTrue(reopened.isSplit)
        XCTAssertTrue(store.all(.event).isEmpty)
        let requests = await transport.recordedRequests()
        XCTAssertEqual(requests.map(\.method), [.get, .get, .patch, .patch, .get, .get, .patch])
        for request in requests {
            XCTAssertEqual(request.headers["X-Jarvis-iCloud-Series"], "1")
            guard request.method == .patch else { continue }
            XCTAssertEqual(request.headers["If-Match"], "\"v1\"")
            XCTAssertEqual(request.url.path, "/api/calendar/events/\(occurrence)")
            let body = try XCTUnwrap(try JSONSerialization.jsonObject(with: XCTUnwrap(request.body)) as? [String: Any])
            XCTAssertEqual(body["subject"] as? String, "Swim club")
            XCTAssertEqual(body["scope"] as? String, "following")
        }
    }

    @MainActor
    func testICloudRereadKeepsWindowsTitleAndLocalTypingWithTheSameRevision() async throws {
        let calendarId = "icloud:aaaaaaaaaaaaaaaa"
        let id = "icloud_aaaaaaaaaaaaaaaa_20260406T170000_swim"
        func event(_ title: String, _ tag: String, _ place: String) -> HTTPResponse {
            jsonResponse(status: 200, body: ["timeZone": "Europe/Copenhagen", "event": [
                "id": id, "calendarId": calendarId, "recurringEventId": "icloud_aaaaaaaaaaaaaaaa__swim",
                "subject": title, "etag": tag, "location": place, "start": "2026-04-06T15:00:00Z",
                "end": "2026-04-06T16:00:00Z", "allDay": false, "canDelete": false,
            ] as [String: Any]])
        }
        let transport = FakeHTTPTransport([.response(event("Swim", "\"v1\"", "Hall")), .response(HTTPResponse(statusCode: 204))])
        let source = JarvisBackendCalendarSource(client: try makeClient(transport: transport))
        let start = Date(timeIntervalSince1970: 1_775_487_600)
        let session = JarvisCalendarEditSession(
            draft: CalendarEventDraft(JarvisTodayCalendarEntry(
                id: id, title: "Swim", start: start, end: start.addingTimeInterval(3600), calendarId: calendarId
            )), source: source, calendar: Calendar(identifier: .gregorian), readOnly: false,
            calendarName: nil, onSaved: {}, onDeleted: { _ in }
        )
        await session.load()
        session.update { $0.title = "iPhone title" }
        let reread = event("Windows title", "\"v3\"", "Hall")
        await transport.append([
            .duringRead { @MainActor in
                session.update { $0.location = "Pool" }
                return reread
            },
            .response(HTTPResponse(statusCode: 204)), .response(event("Windows title", "\"v4\"", "Pool")),
        ])
        let finished = await session.finish(confirmed: true)
        XCTAssertTrue(finished)
        XCTAssertEqual(session.active.title, "Windows title")
        XCTAssertEqual(session.active.location, "Pool")
        let requests = await transport.recordedRequests()
        XCTAssertEqual(requests.map(\.method), [.get, .patch, .get, .patch, .get])
        let sent = try XCTUnwrap(requests.last(where: { $0.method == .patch }))
        XCTAssertEqual(sent.headers["If-Match"], "\"v3\"")
        let body = try XCTUnwrap(try JSONSerialization.jsonObject(with: XCTUnwrap(sent.body)) as? [String: Any])
        XCTAssertEqual(body["subject"] as? String, "Windows title")
        XCTAssertEqual(body["location"] as? String, "Pool")
    }

    @MainActor
    func testKeepOriginalUsesOnlyTheOfferedSplitAndRetainsDraft() async throws {
        let calendarId = "icloud:aaaaaaaaaaaaaaaa"
        let occurrence = "icloud_aaaaaaaaaaaaaaaa_20260406T170000_swim"
        let series = "icloud_aaaaaaaaaaaaaaaa__swim"
        let token = String(repeating: "a1", count: 16)
        func event(_ id: String) -> HTTPResponse {
            var value: [String: Any] = [
                "id": id, "calendarId": calendarId, "etag": "\"v1\"", "subject": "Swim", "canDelete": false,
                "start": "2026-04-06T15:00:00Z", "end": "2026-04-06T16:00:00Z", "allDay": false,
            ]
            if id == series { value["recurrence"] = ["RRULE:FREQ=WEEKLY;COUNT=5"] }
            else { value["recurringEventId"] = series }
            return jsonResponse(status: 200, body: ["event": value, "timeZone": "Europe/Copenhagen"])
        }
        for scenario in ["keep", "edit", "restart", "stale", "permission", "account", "legacy", "badReply"] {
            let directory = FileManager.default.temporaryDirectory.appendingPathComponent("drafts-" + UUID().uuidString)
            defer { try? FileManager.default.removeItem(at: directory) }
            let store = JarvisDraftStore(directory: directory, account: "a")
            let tokens = FakeTokenStore(token: "session.one")
            let transport = FakeHTTPTransport([
                .response(event(occurrence)), .response(event(series)),
                .response(jsonResponse(status: 503, body: ["code": "series_partly_changed", "error": "Check the series.",
                    "keepOriginalToken": scenario == "legacy" ? "invalid" : token])),
            ])
            let source = JarvisBackendCalendarSource(client: try makeClient(transport: transport, tokenStore: tokens))
            let start = Date(timeIntervalSince1970: 1_775_487_600)
            func open() -> JarvisCalendarEditSession {
                JarvisCalendarEditSession(draft: CalendarEventDraft(JarvisTodayCalendarEntry(
                    id: occurrence, title: "Swim", start: start, end: start.addingTimeInterval(3600),
                    recurringEventId: series, calendarId: calendarId
                )), source: source, calendar: Calendar(identifier: .gregorian), readOnly: false,
                calendarName: nil, drafts: store, onSaved: {}, onDeleted: { _ in })
            }
            var session = open()
            await session.load()
            await session.choose(.following)
            session.update { $0.title = "Club"; $0.location = "Pool" }
            let saved = await session.finish(confirmed: true)
            XCTAssertFalse(saved)
            XCTAssertEqual(session.canKeepOriginal, scenario != "legacy")
            let before = await transport.recordedRequests()
            XCTAssertEqual(before.map(\.method), [.get, .get, .patch])
            let persisted = try XCTUnwrap(store.eventDraft(eventID: occurrence, calendarID: calendarId, primaryCalendarID: nil))
            XCTAssertFalse(String(decoding: persisted.payload, as: UTF8.self).contains(token))
            switch scenario {
            case "edit": session.update { $0.title = "New" }
            case "account": try await tokens.write("session.two")
            case "restart":
                await transport.append([.response(event(occurrence))])
                session = open()
                await session.load()
            case "legacy": XCTAssertEqual(session.failure, "Check the series.")
            case "permission": await transport.append([.response(HTTPResponse(statusCode: 403))])
            case "stale": await transport.append([.response(HTTPResponse(statusCode: 409))])
            case "badReply": await transport.append([.response(HTTPResponse(statusCode: 204))])
            default:
                await transport.append([.response(jsonResponse(status: 200, body: ["resolution": "original_kept"])),
                                        .response(event(occurrence))])
            }
            await session.keepOriginal()
            await session.keepOriginal()
            XCTAssertFalse(session.canKeepOriginal)
            XCTAssertFalse(session.isSplit)
            XCTAssertTrue(session.draftStored)
            XCTAssertEqual(session.scope, .following)
            XCTAssertEqual(session.active.title, scenario == "edit" ? "New" : "Club")
            XCTAssertEqual(session.active.location, "Pool")
            XCTAssertEqual(session.recoveryNotice?.contains("not applied") == true, scenario == "keep")
            let requests = await transport.recordedRequests()
            let posts = requests.filter { $0.method == .post }
            XCTAssertEqual(posts.count, ["keep", "stale", "permission", "badReply"].contains(scenario) ? 1 : 0)
            if let post = posts.first {
                XCTAssertEqual(post.url.path, "/api/calendar/events/\(occurrence)/keep-original")
                XCTAssertEqual(post.headers["If-Match"], "\"v1\"")
                XCTAssertEqual(post.headers["X-Jarvis-iCloud-Series"], "1")
                XCTAssertEqual(post.headers["X-Jarvis-Recovery"], token)
                XCTAssertEqual(post.body, before.last?.body)
            }
            if scenario == "keep" { XCTAssertEqual(requests.map(\.method), [.get, .get, .patch, .post, .get]) }
            session.discardDraft()
        }
    }

    @MainActor
    func testReadOnlyICloudFollowingDraftSurvivesTwoRestartsUntilSavedOrDiscarded() async throws {
        let calendarId = "icloud:aaaaaaaaaaaaaaaa"
        let master = "icloud_aaaaaaaaaaaaaaaa__swim"
        let occurrence = "icloud_aaaaaaaaaaaaaaaa_20260406T170000_swim"
        func read(_ id: String) -> HTTPResponse {
            var value: [String: Any] = [
                "id": id, "calendarId": calendarId, "etag": "\"v1\"", "subject": "Weekly", "location": "Hall",
                "start": "2026-04-06T15:00:00Z", "end": "2026-04-06T16:00:00Z", "allDay": false,
            ]
            if id == master { value["recurrence"] = ["RRULE:FREQ=WEEKLY;COUNT=8"] }
            else { value["recurringEventId"] = master }
            return jsonResponse(status: 200, body: ["event": value, "timeZone": "Europe/Copenhagen"])
        }
        for discard in [false, true] {
            let directory = FileManager.default.temporaryDirectory.appendingPathComponent("drafts-" + UUID().uuidString)
            defer { try? FileManager.default.removeItem(at: directory) }
            let transport = FakeHTTPTransport([
                .response(read(occurrence)), .response(read(master)), .response(HTTPResponse(statusCode: 403)),
                .response(read(occurrence)), .response(read(occurrence)), .response(read(occurrence)),
                .response(HTTPResponse(statusCode: 204))
            ])
            let source = JarvisBackendCalendarSource(client: try makeClient(transport: transport))
            let start = Date(timeIntervalSince1970: 1_775_487_600)
            func store() -> JarvisDraftStore { JarvisDraftStore(directory: directory, account: "a") }
            func open(readOnly: Bool) async -> JarvisCalendarEditSession {
                let session = JarvisCalendarEditSession(draft: CalendarEventDraft(JarvisTodayCalendarEntry(
                    id: occurrence, title: "Weekly", start: start, end: start.addingTimeInterval(3600),
                    recurringEventId: master, calendarId: calendarId
                )), source: source, calendar: Calendar(identifier: .gregorian), readOnly: readOnly,
                calendarName: nil, drafts: store(), onSaved: {}, onDeleted: { _ in })
                await session.load()
                return session
            }
            var session = await open(readOnly: false)
            await session.choose(.following)
            session.update { $0.title = "Pending title"; $0.location = "Pool" }
            let denied = await session.finish(confirmed: true)
            XCTAssertFalse(denied)
            for _ in 0..<2 {
                session = await open(readOnly: true)
                XCTAssertFalse(session.canSave)
                XCTAssertEqual(session.scope, .following)
                XCTAssertEqual(session.active.title, "Pending title")
                XCTAssertEqual(session.active.location, "Pool")
                XCTAssertTrue(session.keepDraft())
                XCTAssertTrue(session.persistDraft())
                XCTAssertNotNil(store().eventDraft(eventID: occurrence, calendarID: calendarId, primaryCalendarID: nil))
            }
            if discard {
                session.discardDraft()
                XCTAssertTrue(session.persistDraft())
            } else {
                session = await open(readOnly: false)
                XCTAssertEqual(session.scope, .following)
                let saved = await session.finish(confirmed: true)
                XCTAssertTrue(saved)
            }
            XCTAssertNil(store().eventDraft(eventID: occurrence, calendarID: calendarId, primaryCalendarID: nil))
            let requests = await transport.recordedRequests().filter { $0.method == .patch }
            XCTAssertEqual(requests.count, discard ? 1 : 2)
            let body = try XCTUnwrap(try JSONSerialization.jsonObject(with: XCTUnwrap(requests.last?.body)) as? [String: Any])
            XCTAssertEqual(body["subject"] as? String, "Pending title")
            XCTAssertEqual(body["location"] as? String, "Pool")
            XCTAssertEqual(body["scope"] as? String, "following")
        }
    }

    @MainActor
    func testICloudFollowingIntervalConflictUsesMatchingMasterOnRetryAndRestore() async throws {
        let calendarId = "icloud:aaaaaaaaaaaaaaaa"
        let master = "icloud_aaaaaaaaaaaaaaaa__swim"
        let occurrence = "icloud_aaaaaaaaaaaaaaaa_20260406T170000_swim"
        func event(_ id: String, _ revision: String, _ end: String) -> HTTPResponse {
            var value: [String: Any] = [
                "id": id, "calendarId": calendarId, "etag": revision, "subject": "Swim", "canDelete": false,
                "start": "2026-04-06T15:00:00Z", "end": "2026-04-06T16:00:00Z", "allDay": false,
            ]
            if id == master { value["recurrence"] = ["RRULE:FREQ=WEEKLY;" + end] }
            else { value["recurringEventId"] = master }
            return jsonResponse(status: 200, body: ["event": value, "timeZone": "Europe/Copenhagen"])
        }
        for end in ["COUNT=8", "UNTIL=20260511T145959Z", "COUNT=9"] {
            let directory = FileManager.default.temporaryDirectory.appendingPathComponent("drafts-" + UUID().uuidString)
            defer { try? FileManager.default.removeItem(at: directory) }
            let store = JarvisDraftStore(directory: directory, account: "a")
            let transport = FakeHTTPTransport([
                .response(event(occurrence, "\"v1\"", "COUNT=5")), .response(event(master, "\"v1\"", "COUNT=5")),
                .response(HTTPResponse(statusCode: 409)), .response(event(occurrence, "\"v2\"", end)),
                .response(event(master, end == "COUNT=9" ? "\"v3\"" : "\"v2\"", end)),
            ])
            let source = JarvisBackendCalendarSource(client: try makeClient(transport: transport))
            let start = Date(timeIntervalSince1970: 1_775_487_600)
            func open() -> JarvisCalendarEditSession {
                JarvisCalendarEditSession(draft: CalendarEventDraft(JarvisTodayCalendarEntry(
                    id: occurrence, title: "Swim", start: start, end: start.addingTimeInterval(3600),
                    recurringEventId: master, calendarId: calendarId
                )), source: source, calendar: Calendar(identifier: .gregorian), readOnly: false,
                calendarName: nil, drafts: store, onSaved: {}, onDeleted: { _ in })
            }
            var session = open()
            await session.load()
            await session.choose(.following)
            session.updateRepeat { rule, _, _ in rule.setInterval(2) }
            let saved = await session.save()
            XCTAssertFalse(saved)
            if end == "COUNT=9" {
                XCTAssertNil(session.conflict)
                XCTAssertNotNil(session.failure)
                XCTAssertTrue(session.draftStored)
                XCTAssertEqual(session.active.version, "\"v1\"")
                XCTAssertEqual(session.repeatRule.interval, 2)
                await transport.append([
                    .response(HTTPResponse(statusCode: 409)), .response(event(occurrence, "\"v2\"", end)),
                    .response(event(master, "\"v2\"", end)),
                ])
                let retry = await session.save()
                XCTAssertFalse(retry)
            }
            XCTAssertNotNil(session.conflict)
            if end.hasPrefix("UNTIL") {
                await transport.append([.response(event(occurrence, "\"v2\"", end)), .response(event(master, "\"v2\"", end))])
                session = open()
                await session.load()
                XCTAssertNotNil(session.conflict)
            }
            session.keepMyChanges()
            XCTAssertEqual(session.repeatRule.choice, .weekly)
            await transport.append([.response(HTTPResponse(statusCode: 204))])
            let retry = await session.finish(confirmed: true)
            XCTAssertTrue(retry)
            let requests = await transport.recordedRequests()
            let sent = try XCTUnwrap(requests.last(where: { $0.method == .patch }))
            XCTAssertEqual(sent.headers["If-Match"], "\"v2\"")
            XCTAssertEqual(sent.url.path, "/api/calendar/events/\(occurrence)")
            let body = try XCTUnwrap(try JSONSerialization.jsonObject(with: XCTUnwrap(sent.body)) as? [String: Any])
            XCTAssertEqual(body["scope"] as? String, "following")
            XCTAssertEqual(body["recurrence"] as? [String], ["RRULE:FREQ=WEEKLY;INTERVAL=2;" + end])
        }
    }

    @MainActor
    func testICloudPendingIntervalNeverRestoresAnOlderSeriesEnd() async throws {
        let calendarId = "icloud:aaaaaaaaaaaaaaaa"
        let master = "icloud_aaaaaaaaaaaaaaaa__swim"
        let occurrence = "icloud_aaaaaaaaaaaaaaaa_20260406T170000_swim"
        let original = "COUNT=5"
        for (end, sentCount) in [(original, nil), ("COUNT=8", nil), ("UNTIL=20260420T145959Z", nil), ("COUNT=8", 6)] {
            func event(_ id: String, _ revision: String, _ rule: String, _ location: String) -> HTTPResponse {
                var item: [String: Any] = [
                    "id": id, "calendarId": calendarId, "etag": revision, "location": location, "subject": "Swim",
                    "start": "2026-04-06T15:00:00Z", "end": "2026-04-06T16:00:00Z", "allDay": false, "canDelete": false,
                ]
                if id == master { item["recurrence"] = ["RRULE:FREQ=WEEKLY;" + rule] }
                else { item["recurringEventId"] = master }
                return jsonResponse(status: 200, body: ["timeZone": "Europe/Copenhagen", "event": item])
            }
            let transport = FakeHTTPTransport([
                .response(event(occurrence, "\"v1\"", original, "Hall")),
                .response(event(master, "\"v1\"", original, "Hall")), .response(HTTPResponse(statusCode: 204)),
            ])
            let source = JarvisBackendCalendarSource(client: try makeClient(transport: transport))
            let start = Date(timeIntervalSince1970: 1_775_487_600)
            let session = JarvisCalendarEditSession(
                draft: CalendarEventDraft(JarvisTodayCalendarEntry(
                    id: occurrence, title: "Swim", start: start, end: start.addingTimeInterval(3600),
                    recurringEventId: master, calendarId: calendarId
                )), source: source, calendar: Calendar(identifier: .gregorian), readOnly: false,
                calendarName: nil, onSaved: {}, onDeleted: { _ in }
            )
            await session.load()
            await session.choose(.all)
            session.update { $0.location = "Pool" }
            if let sentCount { session.updateRepeat { rule, _, _ in rule.setCount(sentCount) } }
            let latest = event(master, "\"v3\"", end, "Pool")
            await transport.append([
                .duringRead { @MainActor in
                    session.updateRepeat { rule, _, _ in rule.setInterval(2) }
                    return latest
                },
                .response(HTTPResponse(statusCode: 204)), .response(event(master, "\"v4\"", "INTERVAL=2;" + end, "Pool")),
            ])
            let first = await session.finish(confirmed: true)
            XCTAssertEqual(first, end == original, end)
            if end != original {
                XCTAssertEqual(session.conflict?.version, "\"v3\"", end)
                XCTAssertEqual(session.repeatRule.interval, 2)
                let blocked = await session.save()
                XCTAssertFalse(blocked)
                let prior = await transport.recordedRequests()
                XCTAssertEqual(prior.filter { $0.method == .patch }.count, 1)
                session.keepMyChanges()
                let saved = await session.finish(confirmed: true)
                XCTAssertTrue(saved)
            }
            let requests = await transport.recordedRequests()
            let edits = requests.filter { $0.method == .patch }
            XCTAssertEqual(edits.count, 2)
            let sent = try XCTUnwrap(edits.last)
            XCTAssertEqual(sent.headers["If-Match"], "\"v3\"")
            let body = try XCTUnwrap(try JSONSerialization.jsonObject(with: XCTUnwrap(sent.body)) as? [String: Any])
            XCTAssertEqual(body["recurrence"] as? [String], ["RRULE:FREQ=WEEKLY;INTERVAL=2;" + end])
            XCTAssertFalse(session.hasUnsavedChanges)
        }
    }

    @MainActor
    func testThisAndLaterSendsTheOccurrencesIdAndVersionNotTheSeriesMasters() async throws {
        func event(_ id: String, _ etag: String, start: String, recurrence: Any) -> [String: Any] {
            var body: [String: Any] = [
                "id": id, "subject": "Standup", "start": start, "end": start.replacingOccurrences(of: "09", with: "10"),
                "allDay": false, "etag": etag, "recurrence": recurrence,
            ]
            if id != "s1" { body["recurringEventId"] = "s1" }
            return ["event": body, "timeZone": "UTC"]
        }
        let occurrenceId = "s1_20261214T090000Z"
        let loads: [HTTPResponse] = [
            jsonResponse(status: 200, body: event(occurrenceId, "\"occ\"", start: "2026-12-14T09:00:00.000Z", recurrence: [])),
            jsonResponse(status: 200, body: event("s1", "\"master\"", start: "2026-11-02T09:00:00.000Z",
                                                  recurrence: ["RRULE:FREQ=WEEKLY"])),
        ]
        let stubs: [FakeHTTPTransport.Stub] = [
            .response(loads[0]), .response(loads[1]), .response(jsonResponse(status: 200, body: ["id": "s2"])),
            .response(loads[0]), .response(loads[1]), .response(HTTPResponse(statusCode: 204)),
        ]
        let transport = FakeHTTPTransport(stubs)
        let source = JarvisBackendCalendarSource(client: try makeClient(transport: transport))
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = try XCTUnwrap(TimeZone(secondsFromGMT: 0))
        let start = Date(timeIntervalSince1970: 1_797_238_800)
        let draft = CalendarEventDraft(JarvisTodayCalendarEntry(
            id: occurrenceId, title: "Standup", start: start, end: start.addingTimeInterval(3_600),
            recurringEventId: "s1", etag: "\"stale\""
        ))
        func openSession() async -> JarvisCalendarEditSession {
            let session = JarvisCalendarEditSession(
                draft: draft, source: source, calendar: calendar, readOnly: false, calendarName: nil,
                onSaved: {}, onDeleted: { _ in }
            )
            await session.load()
            await session.choose(.following)
            return session
        }

        let saving = await openSession()
        saving.update { $0.title = "Daily standup" }
        let closedWithoutDone = await saving.finish()
        XCTAssertFalse(closedWithoutDone)
        let sentBeforeDone = await transport.recordedRequests().count
        XCTAssertEqual(sentBeforeDone, 2)
        await saving.save()
        let deleting = await openSession()
        await deleting.delete()

        let requests = await transport.recordedRequests()
        XCTAssertEqual(requests.map(\.method), [.get, .get, .patch, .get, .get, .delete])
        let patch = requests[2]
        XCTAssertEqual(patch.url.path, "/api/calendar/events/\(occurrenceId)")
        XCTAssertEqual(patch.headers["If-Match"], "\"occ\"")
        let body = try XCTUnwrap(try JSONSerialization.jsonObject(with: try XCTUnwrap(patch.body)) as? [String: Any])
        XCTAssertEqual(body["scope"] as? String, "following")
        XCTAssertEqual(body["subject"] as? String, "Daily standup")
        XCTAssertNil(body["location"])
        XCTAssertNil(body["description"])
        let delete = requests[5]
        XCTAssertEqual(delete.url.path, "/api/calendar/events/\(occurrenceId)")
        XCTAssertEqual(delete.headers["If-Match"], "\"occ\"")
        XCTAssertEqual(delete.url.query, "scope=following")
    }

    @MainActor
    func testFieldsWaitWhileAThisAndLaterSaveRuns() async throws {
        let occurrenceId = "s1_20261214T090000Z"
        func event(_ id: String, _ etag: String, start: String, recurrence: Any) -> HTTPResponse {
            var body: [String: Any] = [
                "id": id, "subject": "Standup", "start": start, "end": start.replacingOccurrences(of: "09", with: "10"),
                "allDay": false, "etag": etag, "recurrence": recurrence,
            ]
            if id != "s1" { body["recurringEventId"] = "s1" }
            return jsonResponse(status: 200, body: ["event": body, "timeZone": "UTC"])
        }
        let transport = FakeHTTPTransport([
            .response(event(occurrenceId, "\"occ\"", start: "2026-12-14T09:00:00.000Z", recurrence: [])),
            .response(event("s1", "\"master\"", start: "2026-11-02T09:00:00.000Z", recurrence: ["RRULE:FREQ=WEEKLY"])),
            .suspend,
        ])
        let source = JarvisBackendCalendarSource(client: try makeClient(transport: transport))
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = try XCTUnwrap(TimeZone(secondsFromGMT: 0))
        let start = Date(timeIntervalSince1970: 1_797_238_800)
        let session = JarvisCalendarEditSession(
            draft: CalendarEventDraft(JarvisTodayCalendarEntry(
                id: occurrenceId, title: "Standup", start: start, end: start.addingTimeInterval(3_600),
                recurringEventId: "s1", etag: "\"stale\""
            )),
            source: source, calendar: calendar, readOnly: false, calendarName: nil, onSaved: {}, onDeleted: { _ in }
        )
        await session.load()
        await session.choose(.following)
        session.update { $0.title = "Daily standup" }

        let saving = Task { await session.save() }
        while await transport.recordedRequests().count < 3 { await Task.yield() }
        XCTAssertTrue(session.fieldsLocked)
        session.update { $0.title = "Lost" }
        XCTAssertEqual(session.occurrence.title, "Daily standup")
        saving.cancel()
        _ = await saving.value
        XCTAssertFalse(session.fieldsLocked)
    }

    @MainActor
    func testRetriedCreateThatAlreadyLandedAdoptsTheEventInsteadOfSendingASecond() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("drafts-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let store = JarvisDraftStore(directory: directory, account: "a")
        let draft = CalendarEventDraft(start: Date(timeIntervalSince1970: 1_797_238_800))
        let landed = jsonResponse(status: 200, body: [
            "event": [
                "id": draft.id, "subject": "Planning", "start": "2026-12-14T09:00:00.000Z",
                "end": "2026-12-14T10:00:00.000Z", "allDay": false, "etag": "\"1\"",
            ],
            "timeZone": "UTC",
        ])
        let transport = FakeHTTPTransport([.response(HTTPResponse(statusCode: 409)), .response(landed)])
        let source = JarvisBackendCalendarSource(client: try makeClient(transport: transport))
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = try XCTUnwrap(TimeZone(secondsFromGMT: 0))
        let session = JarvisCalendarEditSession(
            draft: draft, source: source, calendar: calendar, readOnly: false, calendarName: nil, drafts: store,
            onSaved: {}, onDeleted: { _ in }
        )
        session.update { $0.title = "Planning" }

        let saved = await session.save()

        XCTAssertTrue(saved)
        XCTAssertFalse(session.hasUnsavedChanges)
        XCTAssertNil(session.conflict)
        XCTAssertTrue(store.all(.event).isEmpty)
        let requests = await transport.recordedRequests()
        XCTAssertEqual(requests.map(\.method), [.post, .get])
    }

    @MainActor
    func testThisAndLaterDraftKeepsItsScopeWhenReopenedAndSent() async throws {
        func event(_ id: String, _ etag: String, start: String, recurrence: Any) -> HTTPResponse {
            var body: [String: Any] = [
                "id": id, "subject": "Standup", "start": start, "end": start.replacingOccurrences(of: "09", with: "10"),
                "allDay": false, "etag": etag, "recurrence": recurrence,
            ]
            if id != "s1" { body["recurringEventId"] = "s1" }
            return jsonResponse(status: 200, body: ["event": body, "timeZone": "UTC"])
        }
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("drafts-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let store = JarvisDraftStore(directory: directory, account: "a")
        let occurrenceId = "s1_20261214T090000Z"
        let occurrence = event(occurrenceId, "\"occ\"", start: "2026-12-14T09:00:00.000Z", recurrence: [])
        let transport = FakeHTTPTransport([
            .response(occurrence),
            .response(event("s1", "\"master\"", start: "2026-11-02T09:00:00.000Z", recurrence: ["RRULE:FREQ=WEEKLY"])),
            .response(occurrence), .response(HTTPResponse(statusCode: 204)),
        ])
        let source = JarvisBackendCalendarSource(client: try makeClient(transport: transport))
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = try XCTUnwrap(TimeZone(secondsFromGMT: 0))
        let start = Date(timeIntervalSince1970: 1_797_238_800)
        let draft = CalendarEventDraft(JarvisTodayCalendarEntry(
            id: occurrenceId, title: "Standup", start: start, end: start.addingTimeInterval(3_600),
            recurringEventId: "s1", etag: "\"stale\""
        ))
        func openSession() -> JarvisCalendarEditSession {
            JarvisCalendarEditSession(draft: draft, source: source, calendar: calendar, readOnly: false,
                                      calendarName: nil, drafts: store, onSaved: {}, onDeleted: { _ in })
        }

        let first = openSession()
        await first.load()
        await first.choose(.following)
        first.update { $0.title = "Daily standup" }
        XCTAssertTrue(first.persistDraft())

        let reopened = openSession()
        await reopened.load()
        XCTAssertEqual(reopened.scope, .following)
        XCTAssertEqual(reopened.occurrence.title, "Daily standup")
        let saved = await reopened.save()

        XCTAssertTrue(saved)
        let requests = await transport.recordedRequests()
        let patch = try XCTUnwrap(requests.last)
        XCTAssertEqual(patch.method, .patch)
        XCTAssertEqual(patch.url.path, "/api/calendar/events/\(occurrenceId)")
        let body = try XCTUnwrap(try JSONSerialization.jsonObject(with: try XCTUnwrap(patch.body)) as? [String: Any])
        XCTAssertEqual(body["scope"] as? String, "following")
    }

    @MainActor
    func testFailedCreateIsKeptOnDiskAndReopensWithTheOwnersText() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("drafts-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let store = JarvisDraftStore(directory: directory, account: "a")
        let transport = FakeHTTPTransport([.response(HTTPResponse(statusCode: 500))])
        let source = JarvisBackendCalendarSource(client: try makeClient(transport: transport))
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = try XCTUnwrap(TimeZone(secondsFromGMT: 0))
        let start = Date(timeIntervalSince1970: 1_797_238_800)
        let draft = CalendarEventDraft(start: start)
        let session = JarvisCalendarEditSession(
            draft: draft, source: source, calendar: calendar, readOnly: false, calendarName: nil, drafts: store,
            onSaved: {}, onDeleted: { _ in }
        )
        session.update { $0.title = "Planning" }

        let saved = await session.save()

        XCTAssertFalse(saved)
        XCTAssertTrue(session.draftStored)
        XCTAssertEqual(session.failure, "Could not save. Kept on this phone.")
        let record = try XCTUnwrap(store.read(.event, key: draft.id))
        let reopened = JarvisCalendarEditSession(
            draft: CalendarEventDraft(start: start), source: source, calendar: calendar, readOnly: false,
            calendarName: nil, drafts: store, restoring: record, onSaved: {}, onDeleted: { _ in }
        )
        XCTAssertEqual(reopened.occurrence.id, draft.id)
        XCTAssertEqual(reopened.occurrence.title, "Planning")
        XCTAssertTrue(reopened.isNew)
        XCTAssertTrue(reopened.draftStored)

        // The create landed but its answer was lost: the event is now in the list under the draft's own id.
        let existing = JarvisCalendarEditSession(
            draft: CalendarEventDraft(JarvisTodayCalendarEntry(
                id: draft.id, title: "Planning", start: start, end: start.addingTimeInterval(3_600), etag: "\"1\""
            )), source: source, calendar: calendar, readOnly: false, calendarName: nil, drafts: store,
            onSaved: {}, onDeleted: { _ in }
        )
        XCTAssertEqual(existing.phase, .ready, "a stored new event never waits for a load that does not run")
        XCTAssertEqual(existing.occurrence.title, "Planning")
    }

    @MainActor
    func testALateSendLeavesTheReopenedDraft() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("drafts-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let store = JarvisDraftStore(directory: directory, account: "a")
        func response(_ title: String, _ tag: String) -> HTTPResponse {
            jsonResponse(status: 200, body: ["timeZone": "UTC", "event": [
                "id": "e1", "etag": tag, "subject": title,
                "start": "2026-12-14T09:00:00.000Z", "end": "2026-12-14T10:00:00.000Z", "allDay": false,
            ] as [String: Any]])
        }
        let start = Date(timeIntervalSince1970: 1_797_238_800)
        func open(_ transport: FakeHTTPTransport) async throws -> JarvisCalendarEditSession {
            let session = JarvisCalendarEditSession(
                draft: CalendarEventDraft(JarvisTodayCalendarEntry(
                    id: "e1", title: "Swim", start: start, end: start.addingTimeInterval(3_600), etag: "\"1\""
                )), source: JarvisBackendCalendarSource(client: try makeClient(transport: transport)),
                calendar: Calendar(identifier: .gregorian), readOnly: false, calendarName: nil, drafts: store,
                onSaved: {}, onDeleted: { _ in }
            )
            await session.load()
            session.cancelPending()
            return session
        }
        func storedTitle() -> String? {
            store.eventDraft(eventID: "e1", calendarID: nil, primaryCalendarID: nil)?
                .body(JarvisEventDraftBody.self)?.occurrence.title
        }
        for status in [204, 500] {
            let olderTransport = FakeHTTPTransport([
                .response(response("Swim", "\"1\"")), .response(HTTPResponse(statusCode: status)),
                .response(response("First", "\"2\"")),
            ])
            let older = try await open(olderTransport)
            older.update { $0.title = "First" }
            older.cancelPending()
            XCTAssertTrue(older.persistDraft())

            let newer = try await open(FakeHTTPTransport([.response(response("Swim", "\"1\""))]))
            newer.update { $0.title = "Second" }
            newer.cancelPending()
            XCTAssertTrue(newer.persistDraft())

            let saved = await older.finish()
            XCTAssertEqual(saved, status == 204)
            XCTAssertEqual(storedTitle(), "Second", "status \(status)")
            older.discardDraft()
            XCTAssertEqual(storedTitle(), "Second")
            newer.discardDraft()
            XCTAssertNil(storedTitle())
        }
    }

    @MainActor
    func testLeavingDoesNotRepeatAFailedSend() async throws {
        @MainActor final class Leaving { var task: Task<Void, Never>? }
        let response = jsonResponse(status: 200, body: ["timeZone": "UTC", "event": [
            "id": "e1", "etag": "\"1\"", "subject": "Swim",
            "start": "2026-12-14T09:00:00.000Z", "end": "2026-12-14T10:00:00.000Z", "allDay": false,
        ] as [String: Any]])
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("drafts-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let transport = FakeHTTPTransport([.response(response)])
        let start = Date(timeIntervalSince1970: 1_797_238_800)
        let session = JarvisCalendarEditSession(
            draft: CalendarEventDraft(JarvisTodayCalendarEntry(
                id: "e1", title: "Swim", start: start, end: start.addingTimeInterval(3_600), etag: "\"1\""
            )), source: JarvisBackendCalendarSource(client: try makeClient(transport: transport)),
            calendar: Calendar(identifier: .gregorian), readOnly: false, calendarName: nil,
            drafts: JarvisDraftStore(directory: directory, account: "a"), onSaved: {}, onDeleted: { _ in }
        )
        func sends() async -> Int { await transport.recordedRequests().filter { $0.method == .patch }.count }
        await session.load()
        session.update { $0.title = "Club" }
        session.cancelPending()

        // Dan swipes away while the send that will fail is still out, and again after it failed.
        let leaving = Leaving()
        await transport.append([.duringRead { @MainActor in
            leaving.task = Task { await session.leave() }
            return HTTPResponse(statusCode: 500)
        }])
        let saved = await session.save()
        XCTAssertFalse(saved)
        await leaving.task?.value
        await session.leave()
        let afterFailure = await sends()
        XCTAssertEqual(afterFailure, 1)
        XCTAssertTrue(session.draftStored)

        // A change made after the failure is a new one, sent on leaving as usual.
        session.update { $0.title = "Swim club" }
        await transport.append([.response(HTTPResponse(statusCode: 204)), .response(response)])
        await session.leave()
        let afterEdit = await sends()
        XCTAssertEqual(afterEdit, 2)
    }

    @MainActor
    func testCalendarsSharingAnEventIdKeepTheirOwnDrafts() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("drafts-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let store = JarvisDraftStore(directory: directory, account: "a")
        let team = "team@group.calendar.google.com", address = "owner@example.com"
        func response(_ calendarId: String, _ title: String) -> HTTPResponse {
            jsonResponse(status: 200, body: ["timeZone": "UTC", "event": [
                "id": "shared", "calendarId": calendarId, "etag": "\"1\"", "subject": title,
                "start": "2026-12-14T09:00:00.000Z", "end": "2026-12-14T10:00:00.000Z", "allDay": false,
            ] as [String: Any]])
        }
        let transport = FakeHTTPTransport([
            .response(response("primary", "Mine")), .response(response(team, "Team")),
            .response(response("primary", "Mine")), .response(HTTPResponse(statusCode: 204)),
            .response(response(team, "Team edit")),
        ])
        let source = JarvisBackendCalendarSource(client: try makeClient(transport: transport))
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = try XCTUnwrap(TimeZone(secondsFromGMT: 0))
        let start = Date(timeIntervalSince1970: 1_797_238_800)
        func entry(_ calendarId: String) -> CalendarEventDraft {
            CalendarEventDraft(JarvisTodayCalendarEntry(
                id: "shared", title: "Team", start: start, end: start.addingTimeInterval(3_600),
                etag: "\"1\"", calendarId: calendarId
            ))
        }
        func open(_ calendarId: String) async -> JarvisCalendarEditSession {
            let session = JarvisCalendarEditSession(
                draft: entry(calendarId), source: source, calendar: calendar, readOnly: false, calendarName: nil,
                drafts: store, primaryCalendarID: address, onSaved: {}, onDeleted: { _ in }
            )
            await session.load()
            session.cancelPending()
            return session
        }
        // An older build keyed the team calendar's unsent edit by the event id alone.
        var edited = entry(team)
        edited.title = "Team edit"
        try store.write(JarvisEventDraftBody(
            scope: .event, occurrence: edited, occurrenceBase: entry(team), series: entry(team), seriesBase: nil,
            seriesLoaded: false, repeatRule: JarvisCalendarRecurrenceDraft()
        ).record(idempotencyKey: "older"))

        let mine = await open("primary")
        XCTAssertEqual(mine.occurrence.title, "Mine", "another calendar's edit is not restored")
        XCTAssertTrue(mine.persistDraft())
        XCTAssertNotNil(store.read(.event, key: "shared"), "nothing to keep here removes nothing there")
        mine.update { $0.title = "Mine edit" }
        mine.cancelPending()
        XCTAssertTrue(mine.persistDraft())
        XCTAssertEqual(store.all(.event).count, 2)

        let theirs = await open(team)
        XCTAssertEqual(theirs.occurrence.title, "Team edit")
        let again = await open(address)
        XCTAssertEqual(again.occurrence.title, "Mine edit", "the main calendar under its address")
        again.discardDraft()
        XCTAssertEqual(store.all(.event).map { $0.body(JarvisEventDraftBody.self)?.calendarID }, [team])

        let saved = await theirs.finish()
        XCTAssertTrue(saved)
        let patches = await transport.recordedRequests().filter { $0.method == .patch }
        XCTAssertEqual(patches.count, 1)
        let body = try XCTUnwrap(try JSONSerialization.jsonObject(with: try XCTUnwrap(patches.first?.body)) as? [String: Any])
        XCTAssertEqual(body["calendarId"] as? String, team)
        XCTAssertEqual(body["subject"] as? String, "Team edit")
        XCTAssertTrue(store.all(.event).isEmpty)
    }

    @MainActor
    func testOnlyWhatTheOwnerChangedIsSent() async throws {
        func event(_ etag: String) -> HTTPResponse {
            jsonResponse(status: 200, body: [
                "event": [
                    "id": "e1", "subject": "Planning", "start": "2026-12-14T09:00:00.000Z",
                    "end": "2026-12-14T10:00:00.000Z", "allDay": false, "etag": etag, "description": "Agenda",
                ],
                "timeZone": "UTC",
            ])
        }
        let transport = FakeHTTPTransport([
            .response(event("\"1\"")), .response(HTTPResponse(statusCode: 204)), .response(event("\"2\"")),
            .response(HTTPResponse(statusCode: 204)), .response(event("\"3\"")),
        ])
        let source = JarvisBackendCalendarSource(client: try makeClient(transport: transport))
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = try XCTUnwrap(TimeZone(secondsFromGMT: 0))
        let start = Date(timeIntervalSince1970: 1_797_238_800)
        let session = JarvisCalendarEditSession(
            draft: CalendarEventDraft(JarvisTodayCalendarEntry(
                id: "e1", title: "Planning", start: start, end: start.addingTimeInterval(3_600), etag: "\"stale\""
            )),
            source: source, calendar: calendar, readOnly: false, calendarName: nil, onSaved: {}, onDeleted: { _ in }
        )
        await session.load()
        session.update { $0.title = "Planning 2" }
        await session.save()
        session.update { $0.location = "Room 4" }
        await session.save()

        let requests = await transport.recordedRequests()
        XCTAssertEqual(requests.map(\.method), [.get, .patch, .get, .patch, .get])
        let titleOnly = try XCTUnwrap(try JSONSerialization.jsonObject(with: try XCTUnwrap(requests[1].body)) as? [String: Any])
        XCTAssertEqual(titleOnly["subject"] as? String, "Planning 2")
        XCTAssertNil(titleOnly["location"])
        XCTAssertNil(titleOnly["description"])
        let place = try XCTUnwrap(try JSONSerialization.jsonObject(with: try XCTUnwrap(requests[3].body)) as? [String: Any])
        XCTAssertEqual(place["location"] as? String, "Room 4")
        XCTAssertNil(place["description"])
    }

    /// #3036: "Review changes" shows what the two choices would leave, and only where they differ.
    @MainActor
    func testAReviewShowsOnlyWhatTheChoiceDecides() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("drafts-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let store = JarvisDraftStore(directory: directory, account: "a")
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = try XCTUnwrap(TimeZone(identifier: "Europe/Copenhagen"))
        let start = Date(timeIntervalSince1970: 1_799_292_600)
        let base = CalendarEventDraft(JarvisTodayCalendarEntry(
            id: "series1_20270107T033000Z", title: "Alpha", start: start, end: start.addingTimeInterval(12_600),
            location: "Hall", recurringEventId: "series1", etag: "\"1\""
        ))
        var edited = base
        edited.title = "Alpha Delta"
        edited.allDay = true
        edited.start = calendar.startOfDay(for: start)
        edited.end = try XCTUnwrap(calendar.date(byAdding: .day, value: 1, to: edited.start))
        try store.write(JarvisEventDraftBody(
            scope: .event, occurrence: edited, occurrenceBase: base, series: base, seriesBase: nil,
            seriesLoaded: false, repeatRule: JarvisCalendarRecurrenceDraft()
        ).record(idempotencyKey: "kept"))
        let transport = FakeHTTPTransport([.response(jsonResponse(status: 200, body: ["timeZone": "Europe/Copenhagen", "event": [
            "id": "series1_20270107T033000Z", "recurringEventId": "series1", "etag": "\"2\"", "subject": "Alpha",
            "location": "Pool", "start": "2027-01-07T03:30:00.000Z", "end": "2027-01-07T07:00:00.000Z", "allDay": false,
        ] as [String: Any]]))])
        let session = JarvisCalendarEditSession(
            draft: base, source: JarvisBackendCalendarSource(client: try makeClient(transport: transport)),
            calendar: calendar, readOnly: false, calendarName: nil, drafts: store, onSaved: {}, onDeleted: { _ in }
        )
        // The editor row and the Review button both ask for the event.
        async let row: Void = session.load()
        async let button: Void = session.load()
        _ = await (row, button)
        let requests = await transport.recordedRequests()
        XCTAssertEqual(requests.map(\.method), [.get])

        let review = try XCTUnwrap(session.conflictReview)
        XCTAssertEqual(review.differences, [.title, .when])
        XCTAssertEqual(review.scope, .event)
        XCTAssertTrue(review.mine.allDay)
        XCTAssertFalse(review.latest.allDay)
        session.keepMyChanges()
        session.cancelPending()
        XCTAssertNil(session.conflictReview)
        XCTAssertEqual(session.occurrence, review.mine)
    }

    /// #3036: the calendar trims a title, and a save can go out while the owner is between two words.
    @MainActor
    func testATitleTrimmedByItsOwnSaveIsNotAConflict() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("drafts-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let store = JarvisDraftStore(directory: directory, account: "a")
        let id = "series1_20270107T033000Z"
        func event(_ title: String, _ tag: String) -> HTTPResponse {
            jsonResponse(status: 200, body: ["timeZone": "Europe/Copenhagen", "event": [
                "id": id, "recurringEventId": "series1", "etag": tag, "subject": title, "workMirror": true,
                "start": "2027-01-07T03:30:00.000Z", "end": "2027-01-07T07:00:00.000Z", "allDay": false,
            ] as [String: Any]])
        }
        let start = Date(timeIntervalSince1970: 1_799_292_600)
        func open(_ transport: FakeHTTPTransport) async throws -> JarvisCalendarEditSession {
            let session = JarvisCalendarEditSession(
                draft: CalendarEventDraft(JarvisTodayCalendarEntry(
                    id: id, title: "Alpha Bravo Charlie", start: start, end: start.addingTimeInterval(12_600),
                    recurringEventId: "series1", etag: "\"1\""
                )), source: JarvisBackendCalendarSource(client: try makeClient(transport: transport)),
                calendar: Calendar(identifier: .gregorian), readOnly: false, calendarName: nil, drafts: store,
                onSaved: {}, onDeleted: { _ in }
            )
            await session.load()
            session.cancelPending()
            return session
        }
        func sent(_ request: HTTPRequest) throws -> [String: Any] {
            try XCTUnwrap(try JSONSerialization.jsonObject(with: try XCTUnwrap(request.body)) as? [String: Any])
        }

        // A pause after a space: the field keeps the space and nothing is left to send.
        let paused = FakeHTTPTransport([
            .response(event("Alpha Bravo Charlie", "\"1\"")), .response(HTTPResponse(statusCode: 204)),
            .response(event("Alpha Bravo", "\"2\"")),
        ])
        let first = try await open(paused)
        first.update { $0.title = "Alpha Bravo " }
        let pausedSave = await first.save()
        XCTAssertTrue(pausedSave)
        XCTAssertNil(first.conflict)
        XCTAssertEqual(first.active.title, "Alpha Bravo ")
        XCTAssertFalse(first.hasUnsavedChanges)
        XCTAssertFalse(first.draftStored)
        let pausedDone = await first.finish(confirmed: true)
        XCTAssertTrue(pausedDone)
        let pausedRequests = await paused.recordedRequests()
        XCTAssertEqual(pausedRequests.map(\.method), [.get, .patch, .get])

        // Typing goes on while that save is out: no conflict, and the rest survives a reopen.
        let typing = FakeHTTPTransport([.response(event("Alpha Bravo Charlie", "\"1\""))])
        let second = try await open(typing)
        second.update { $0.title = "Alpha Bravo " }
        await typing.append([
            .duringRead { @MainActor in
                second.update { $0.title = "Alpha Bravo Delta" }
                return HTTPResponse(statusCode: 204)
            },
            .response(event("Alpha Bravo", "\"2\"")),
        ])
        let typingSave = await second.save()
        second.cancelPending()
        XCTAssertTrue(typingSave)
        XCTAssertNil(second.conflict)
        XCTAssertEqual(second.active.title, "Alpha Bravo Delta")

        let reopened = FakeHTTPTransport([
            .response(event("Alpha Bravo", "\"2\"")), .response(HTTPResponse(statusCode: 204)),
            .response(event("Alpha Bravo Delta", "\"3\"")),
        ])
        let third = try await open(reopened)
        XCTAssertNil(third.conflict)
        let done = await third.finish(confirmed: true)
        XCTAssertTrue(done)
        XCTAssertTrue(store.all(.event).isEmpty)
        let patches = await reopened.recordedRequests().filter { $0.method == .patch }
        XCTAssertEqual(patches.count, 1)
        let patch = try XCTUnwrap(patches.first)
        XCTAssertEqual(patch.url.lastPathComponent, id)
        XCTAssertEqual(patch.headers["If-Match"], "\"2\"")
        let body = try sent(patch)
        XCTAssertEqual(body["subject"] as? String, "Alpha Bravo Delta")
        XCTAssertEqual(body["start"] as? String, "2027-01-07T03:30:00Z")
        XCTAssertEqual(body["end"] as? String, "2027-01-07T07:00:00Z")
        XCTAssertEqual(body["allDay"] as? Bool, false)
        XCTAssertNil(body["scope"])
        XCTAssertNil(body["recurrence"])

        // The answer to the send was lost: the retry finds its own trimmed title, not another device's change.
        let lost = FakeHTTPTransport([
            .response(event("Alpha Bravo Charlie", "\"1\"")), .failure(.network),
            .response(HTTPResponse(statusCode: 409)), .response(event("Alpha Bravo", "\"2\"")),
        ])
        let fourth = try await open(lost)
        fourth.update { $0.title = "Alpha Bravo " }
        let unanswered = await fourth.save()
        XCTAssertFalse(unanswered)
        let retried = await fourth.save()
        XCTAssertTrue(retried)
        XCTAssertNil(fourth.conflict)
    }

    @MainActor
    func testARealTitleChangeDuringASaveWaitsForTheOwnersChoice() async throws {
        func event(_ title: String, _ tag: String) -> HTTPResponse {
            jsonResponse(status: 200, body: ["timeZone": "UTC", "event": [
                "id": "e1", "etag": tag, "subject": title,
                "start": "2027-01-07T03:30:00.000Z", "end": "2027-01-07T07:00:00.000Z", "allDay": false,
            ] as [String: Any]])
        }
        let start = Date(timeIntervalSince1970: 1_799_292_600)
        let transport = FakeHTTPTransport([.response(event("Alpha", "\"1\""))])
        let session = JarvisCalendarEditSession(
            draft: CalendarEventDraft(JarvisTodayCalendarEntry(
                id: "e1", title: "Alpha", start: start, end: start.addingTimeInterval(12_600), etag: "\"1\""
            )), source: JarvisBackendCalendarSource(client: try makeClient(transport: transport)),
            calendar: Calendar(identifier: .gregorian), readOnly: false, calendarName: nil,
            onSaved: {}, onDeleted: { _ in }
        )
        await session.load()
        session.update { $0.title = "Bravo " }
        await transport.append([
            .duringRead { @MainActor in
                session.update { $0.title = "Bravo Delta" }
                return HTTPResponse(statusCode: 204)
            },
            .response(event("Elsewhere", "\"2\"")),
        ])
        let saved = await session.save()
        XCTAssertFalse(saved)
        XCTAssertEqual(session.conflict?.title, "Elsewhere")

        let blocked = await session.finish(confirmed: true)
        XCTAssertFalse(blocked)
        let waiting = await transport.recordedRequests()
        XCTAssertEqual(waiting.map(\.method), [.get, .patch, .get])

        session.keepMyChanges()
        await transport.append([.response(HTTPResponse(statusCode: 204)), .response(event("Bravo Delta", "\"3\""))])
        let done = await session.finish(confirmed: true)
        XCTAssertTrue(done)
        let last = await transport.recordedRequests().last { $0.method == .patch }
        XCTAssertEqual(last?.headers["If-Match"], "\"2\"")
    }

    func testAMoveFromAStalePlaceIsRefusedAndUndoRestoresTheExactTimes() async throws {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = try XCTUnwrap(TimeZone(identifier: "Europe/Copenhagen"))
        func event(_ start: String, _ end: String, _ etag: String) -> HTTPResponse {
            jsonResponse(status: 200, body: [
                "event": ["id": "e1", "subject": "Review", "start": start, "end": end, "allDay": false, "etag": etag],
                "timeZone": "Europe/Copenhagen",
            ])
        }
        // 26 March 2027 is winter time; the clocks go forward on Sunday the 28th. Three days later 12:00 is still
        // 12:00 (10:00Z) and 150 minutes on is 14:30 local (12:30Z); a fixed number of seconds would give 13:30Z.
        let first = try XCTUnwrap(calendar.date(from: DateComponents(year: 2027, month: 3, day: 26, hour: 12)))
        let last = try XCTUnwrap(calendar.date(from: DateComponents(year: 2027, month: 3, day: 26, hour: 13)))
        let originalStart = "2027-03-26T11:00:00.000Z", originalEnd = "2027-03-26T12:00:00.000Z"
        let movedStart = "2027-03-29T12:30:00.000Z", movedEnd = "2027-03-29T13:30:00.000Z"
        let transport = FakeHTTPTransport([
            .response(event(originalStart, originalEnd, "\"1\"")), .response(HTTPResponse(statusCode: 204)),
            .response(event(movedStart, movedEnd, "\"2\"")),
            .response(event(movedStart, movedEnd, "\"2\"")), .response(HTTPResponse(statusCode: 204)),
        ])
        let source = JarvisBackendCalendarSource(client: try makeClient(transport: transport))
        let delta = DateComponents(day: 3, minute: 150)

        let record = try await source.move(
            id: "e1", calendarId: nil, expectedStart: first, expectedEnd: last, by: delta, calendar: calendar
        )
        do {
            _ = try await source.move(
                id: "e1", calendarId: nil, expectedStart: first, expectedEnd: last, by: delta, calendar: calendar
            )
            XCTFail("A second move from the old place must be refused")
        } catch {
            XCTAssertEqual(error as? JarvisCalendarSourceError, .changed)
        }
        try await source.undo(record, calendar: calendar)

        let requests = await transport.recordedRequests()
        XCTAssertEqual(requests.map(\.method), [.get, .patch, .get, .get, .patch])
        func sent(_ request: HTTPRequest) throws -> [String: Any] {
            try XCTUnwrap(try JSONSerialization.jsonObject(with: try XCTUnwrap(request.body)) as? [String: Any])
        }
        let moved = try sent(requests[1])
        XCTAssertEqual(moved["start"] as? String, "2027-03-29T12:30:00Z")
        XCTAssertEqual(moved["end"] as? String, "2027-03-29T13:30:00Z")
        XCTAssertNil(moved["location"])
        XCTAssertNil(moved["description"])
        XCTAssertEqual(requests[1].headers["If-Match"], "\"1\"")
        let undone = try sent(requests[4])
        XCTAssertEqual(undone["start"] as? String, "2027-03-26T11:00:00Z")
        XCTAssertEqual(undone["end"] as? String, "2027-03-26T12:00:00Z")
        XCTAssertEqual(requests[4].headers["If-Match"], "\"2\"")
    }

    func testNoteDeletionUsesExactVersionAndDoesNotRetryUnknownOutcome() async throws {
        let transport = FakeHTTPTransport([
            .response(HTTPResponse(statusCode: 204)),
            .failure(.network),
        ])
        let client = JarvisNotesClient(client: try makeClient(transport: transport))
        let sha = String(repeating: "a", count: 40)
        try await client.deleteNote(path: "Personal/example.md", sha: sha)
        do {
            try await client.deleteNote(path: "Personal/example.md", sha: sha)
            XCTFail("Expected unknown outcome")
        } catch {
            XCTAssertEqual(error as? JarvisNotesClientError, .writeOutcomeUnknown)
        }
        let requests = await transport.recordedRequests()
        XCTAssertEqual(requests.count, 2)
        XCTAssertEqual(requests[0].method, .delete)
        XCTAssertEqual(requests[0].url.path, "/api/notes/note")
        let body = try XCTUnwrap(requests[0].body)
        XCTAssertEqual(try JSONSerialization.jsonObject(with: body) as? [String: String],
                       ["path": "Personal/example.md", "sha": sha])
    }

    func testSaveConflictCarriesTheLatestVersionAndTaskDeleteSendsExactIdentity() async throws {
        let latest = String(repeating: "c", count: 40)
        let transport = FakeHTTPTransport([
            .response(jsonResponse(status: 409, body: ["error": "changed", "currentSha": latest, "content": "# Newer"])),
            .response(HTTPResponse(statusCode: 204)),
        ])
        let client = JarvisNotesClient(client: try makeClient(transport: transport))
        do {
            _ = try await client.saveNote(path: "Personal/example.md", content: "# Mine", sha: String(repeating: "a", count: 40))
            XCTFail("Expected conflict")
        } catch {
            XCTAssertEqual(error as? JarvisNotesClientError, .noteConflict(currentSha: latest, content: "# Newer"))
        }
        let task = VaultTask(
            id: String(repeating: "1", count: 64), text: "Pay rent", done: false, dueDate: nil, dueTime: nil, dueAt: nil,
            priority: .normal, path: "Personal/Inbox.md", line: 3, heading: nil, version: String(repeating: "2", count: 64)
        )
        try await client.deleteTask(task)
        let requests = await transport.recordedRequests()
        XCTAssertEqual(requests[1].method, .delete)
        XCTAssertEqual(requests[1].url.path, "/api/vault/tasks")
        let body = try XCTUnwrap(requests[1].body)
        let object = try XCTUnwrap(try JSONSerialization.jsonObject(with: body) as? [String: Any])
        XCTAssertEqual(object["line"] as? Int, 3)
        XCTAssertEqual(object["text"] as? String, "Pay rent")
    }

    func testScopeEditPreservesTaskIdentityAndReopensWithSavedScope() async throws {
        let path = "Personal/Review.md"
        let task = VaultTask(id: String(repeating: "1", count: 64), text: "Review plan", done: false,
                             dueDate: nil, dueTime: nil, dueAt: nil, priority: .normal, path: path,
                             line: 4, heading: nil, version: String(repeating: "2", count: 64))
        let confirmation: [String: Any] = ["id": task.id, "path": path, "line": 4, "done": false,
                                          "version": String(repeating: "3", count: 64)]
        let updated = confirmation.merging(["scope": "work", "text": task.text, "priority": "normal"]) { _, new in new }
        let transport = FakeHTTPTransport([
            .response(jsonResponse(status: 200, body: updated)),
            .response(jsonResponse(status: 200, body: ["items": [updated], "total": 1, "truncated": false,
                                                      "today": "2026-12-01", "readAt": "2026-12-01T10:00:00Z"])),
            .response(jsonResponse(status: 200, body: confirmation)),
        ])
        let client = JarvisNotesClient(client: try makeClient(transport: transport))
        XCTAssertEqual(task.scope, .personal)
        let saved = try await client.editTask(task, text: task.text, due: nil, time: nil, priority: .normal, scope: .work)
        let list = try await client.tasks()
        let reopened = try XCTUnwrap(list.items.first)
        XCTAssertEqual(saved.scope, .work)
        XCTAssertEqual(reopened.scope, .work)
        XCTAssertEqual(reopened.path, path)
        XCTAssertEqual(reopened.id, task.id)
        do {
            _ = try await client.editTask(reopened, text: task.text, due: nil, time: nil, priority: .normal, scope: .personal)
            XCTFail("An older server did not confirm the requested scope")
        } catch { XCTAssertEqual(error as? JarvisNotesClientError, .writeOutcomeUnknown) }
        let requests = await transport.recordedRequests()
        XCTAssertEqual(requests.map(\.method), [.put, .get, .put])
        let first = try XCTUnwrap(try JSONSerialization.jsonObject(with: XCTUnwrap(requests[0].body)) as? [String: Any])
        XCTAssertEqual(first["scope"] as? String, "work")
        XCTAssertEqual(first["version"] as? String, task.version)
        XCTAssertEqual(first["path"] as? String, path)
    }

    func testNoteDeletionRejectsUnsafePathAndReportsConflict() async throws {
        let transport = FakeHTTPTransport([.response(jsonResponse(status: 409, body: ["error": "changed"]))])
        let client = JarvisNotesClient(client: try makeClient(transport: transport))
        let sha = String(repeating: "a", count: 40)
        do {
            try await client.deleteNote(path: ".hidden/example.md", sha: sha)
            XCTFail("Expected invalid path")
        } catch {
            XCTAssertEqual(error as? JarvisNotesClientError, .invalidRequest)
        }
        do {
            try await client.deleteNote(path: "example.md", sha: sha)
            XCTFail("Expected conflict")
        } catch {
            guard case .noteConflict = error as? JarvisNotesClientError else {
                return XCTFail("Expected note conflict, got \(error)")
            }
        }
        let requests = await transport.recordedRequests()
        XCTAssertEqual(requests.count, 1)
    }

    func testFolderOrderIsReadAndReplacedPerParentThroughTheBackend() async throws {
        let transport = FakeHTTPTransport([
            .response(jsonResponse(status: 200, body: ["orders": [
                ["parent": "", "folders": ["Work", "Personal"]], ["parent": "Work", "folders": ["Work/Projects"]],
            ]])),
            .response(jsonResponse(status: 200, body: ["parent": "", "folders": ["Personal", "Work"]])),
            .response(jsonResponse(status: 200, body: ["orders": [["parent": "", "folders": ["Work", "Work"]]]])),
        ])
        let client = JarvisNotesClient(client: try makeClient(transport: transport))
        let order = try await client.folderOrder()
        XCTAssertEqual(order.byParent, ["": ["Work", "Personal"], "Work": ["Work/Projects"]])
        try await client.setFolderOrder(parent: "", folders: ["Personal", "Work"])
        do {
            _ = try await client.folderOrder()
            XCTFail("Expected an invalid response")
        } catch {
            XCTAssertEqual(error as? JarvisNotesClientError, .invalidResponse)
        }
        do {
            try await client.setFolderOrder(parent: "Work", folders: ["Personal"])
            XCTFail("Expected an invalid request")
        } catch {
            XCTAssertEqual(error as? JarvisNotesClientError, .invalidRequest)
        }
        let requests = await transport.recordedRequests()
        XCTAssertEqual(requests.count, 3)
        XCTAssertEqual(requests[0].method, .get)
        XCTAssertEqual(requests[0].url.path, "/api/notes/folder-order")
        XCTAssertEqual(requests[1].method, .put)
        XCTAssertEqual(requests[1].url.path, "/api/notes/folder-order")
        let body = try XCTUnwrap(JSONSerialization.jsonObject(with: try XCTUnwrap(requests[1].body)) as? [String: Any])
        XCTAssertEqual(body["parent"] as? String, "")
        XCTAssertEqual(body["folders"] as? [String], ["Personal", "Work"])
    }

    func testSessionLifecycleUsesBearerTokensAndPersistsSessionToken() async throws {
        let transport = FakeHTTPTransport([
            .response(jsonResponse(status: 201, body: sessionJSON)),
            .response(HTTPResponse(statusCode: 200, body: Data("[]".utf8))),
            .response(HTTPResponse(statusCode: 204)),
        ])
        let tokenStore = FakeTokenStore()
        let provider = FakeAccessTokenProvider(token: "entra.fixture.token")
        let client = try makeClient(transport: transport, tokenStore: tokenStore, provider: provider)

        let session = try await client.createOwnerSession(deviceLabel: "Synthetic phone")
        _ = try await client.listTools()
        try await client.revokeCurrentSession()

        let requests = await transport.recordedRequests()
        XCTAssertEqual(requests.map(\.method), [.post, .get, .delete])
        XCTAssertEqual(requests.map { $0.headers["Authorization"] }, [
            authorization("entra.fixture.token"),
            authorization("session.fixture.token"),
            authorization("session.fixture.token"),
        ])
        XCTAssertEqual(session.sessionId, "session-fixture")
        let storedToken = try await tokenStore.read()
        XCTAssertNil(storedToken)
    }

    func testRevokesCreatedSessionWhenTokenCannotBeStored() async throws {
        let transport = FakeHTTPTransport([
            .response(jsonResponse(status: 201, body: sessionJSON)),
            .response(HTTPResponse(statusCode: 204)),
        ])
        let tokenStore = FakeTokenStore(failWrites: true)
        let client = try makeClient(transport: transport, tokenStore: tokenStore)

        do {
            _ = try await client.createOwnerSession()
            XCTFail("Expected token-store error")
        } catch {
            XCTAssertEqual(error as? JarvisClientError, .tokenStoreFailure)
        }

        let requests = await transport.recordedRequests()
        XCTAssertEqual(requests.map(\.method), [.post, .delete])
        XCTAssertEqual(requests[1].headers["Authorization"], authorization("session.fixture.token"))
    }

    func testRevokeAllSessionsUsesSharedRouteAndClearsToken() async throws {
        let transport = FakeHTTPTransport([
            .response(jsonResponse(status: 200, body: ["revoked": 3])),
        ])
        let tokenStore = FakeTokenStore(token: "session.fixture.token")
        let client = try makeClient(transport: transport, tokenStore: tokenStore)

        let response = try await client.revokeAllSessions()

        XCTAssertEqual(response.revoked, 3)
        let requests = await transport.recordedRequests()
        let request = try XCTUnwrap(requests.first)
        XCTAssertEqual(request.method, .delete)
        XCTAssertEqual(request.url.path, "/api/auth/sessions")
        let storedToken = try await tokenStore.read()
        XCTAssertNil(storedToken)
    }

    func testMapsAuthenticationAndAuthorizationFailures() async throws {
        let unauthorized = FakeHTTPTransport([.response(HTTPResponse(statusCode: 401))])
        let tokenStore = FakeTokenStore(token: "session.fixture.token")
        let provider = FakeAccessTokenProvider(token: "entra.fixture.token")
        let unauthorizedClient = try makeClient(
            transport: unauthorized,
            tokenStore: tokenStore,
            provider: provider
        )

        do {
            _ = try await unauthorizedClient.listTools()
            XCTFail("Expected sign-in-required error")
        } catch {
            XCTAssertEqual(error as? JarvisClientError, .signInRequired)
        }
        let storedToken = try await tokenStore.read()
        let signInRequests = await provider.signInRequests()
        XCTAssertNil(storedToken)
        XCTAssertEqual(signInRequests, 1)

        let forbidden = FakeHTTPTransport([.response(HTTPResponse(statusCode: 403))])
        let forbiddenClient = try makeClient(transport: forbidden)
        do {
            _ = try await forbiddenClient.listTools()
            XCTFail("Expected not-owner error")
        } catch {
            XCTAssertEqual(error as? JarvisClientError, .notOwner)
        }
    }

    func testALateRefusalNeverRemovesTheSignInThatReplacedTheRefusedOne() async throws {
        enum Replacement: CaseIterable { case beforeTheCheck, duringTheCheck, unreadable }
        for replacement in Replacement.allCases {
            for streaming in [false, true] {
                let tokenStore = FakeTokenStore(token: "session.earlier.token")
                let provider = FakeAccessTokenProvider(token: "entra.fixture.token")
                let transport = ScriptedTransport { call in
                    guard call == 1 else { return 200 }
                    switch replacement {
                    case .beforeTheCheck: try await tokenStore.write("session.newer.token")
                    case .duringTheCheck: await tokenStore.signInArrives("session.newer.token")
                    case .unreadable:
                        try await tokenStore.write("session.newer.token")
                        await tokenStore.failReads(true)
                    }
                    return 401
                }
                let client = try makeClient(transport: transport, tokenStore: tokenStore, provider: provider)

                await assertRefused(client, streaming: streaming)

                await tokenStore.failReads(false)
                let storedToken = try await tokenStore.read()
                XCTAssertEqual(storedToken, "session.newer.token", "\(replacement), streaming: \(streaming)")
                // A replacement that lands after the refused sign-in was removed was not there to be seen.
                if replacement != .duringTheCheck {
                    let signInRequests = await provider.signInRequests()
                    XCTAssertEqual(signInRequests, 0, "\(replacement), streaming: \(streaming)")
                }
                _ = try await client.listTools()
                let sent = await transport.authorizations
                XCTAssertEqual(sent.last, authorization("session.newer.token"))
            }
        }
    }

    func testRefusalsOfOneSignInArrivingAroundTheNextLeaveTheNextSignedIn() async throws {
        let tokenStore = FakeTokenStore(token: "session.earlier.token")
        let provider = FakeAccessTokenProvider(token: "entra.fixture.token")
        let (held, release) = AsyncStream<Void>.makeStream()
        let transport = ScriptedTransport { call in
            switch call {
            case 1:
                for await _ in held {}
                return 401
            case 2: return 503
            case 3: return 401
            default: return 200
            }
        }
        let client = try makeClient(
            transport: transport, tokenStore: tokenStore, provider: provider,
            retryPolicy: RetryPolicy(maximumRetries: 1, delay: .zero, maximumDelay: .zero))

        let slow = Task { await assertRefused(client, streaming: true) }
        while await transport.authorizations.isEmpty { await Task.yield() }
        // A second request of the same sign-in is retried, then refused first.
        await assertRefused(client, streaming: false)
        let afterRefusal = try await tokenStore.read()
        let promptsAfterRefusal = await provider.signInRequests()
        XCTAssertNil(afterRefusal)
        XCTAssertEqual(promptsAfterRefusal, 1)
        // Signing in again completes just as the slow refusal finds nothing stored.
        await tokenStore.signInArrives("session.newer.token")
        release.finish()
        await slow.value

        _ = try await client.listTools()
        let storedToken = try await tokenStore.read()
        let sent = await transport.authorizations
        XCTAssertEqual(storedToken, "session.newer.token")
        XCTAssertEqual(sent.last, authorization("session.newer.token"))
    }

    func testARefusedCurrentStreamAsksForSignInEvenWhenItCannotBeRemoved() async throws {
        for failRemovals in [false, true] {
            let tokenStore = FakeTokenStore(token: "session.fixture.token", failRemovals: failRemovals)
            let provider = FakeAccessTokenProvider(token: "entra.fixture.token")
            let client = try makeClient(
                transport: ScriptedTransport { _ in 401 }, tokenStore: tokenStore, provider: provider)

            await assertRefused(client, streaming: true)

            let storedToken = try await tokenStore.read()
            let signInRequests = await provider.signInRequests()
            XCTAssertEqual(storedToken, failRemovals ? "session.fixture.token" : nil)
            XCTAssertEqual(signInRequests, 1)
        }
    }

    func testSigningOutForgetsOnlyTheSessionItRevoked() async throws {
        for (allDevices, replaced) in [(false, false), (false, true), (true, false), (true, true)] {
            let tokenStore = FakeTokenStore(token: "session.earlier.token")
            let transport = ScriptedTransport { _ in
                if replaced { try await tokenStore.write("session.newer.token") }
                return allDevices ? 200 : 204
            }
            let client = try makeClient(transport: transport, tokenStore: tokenStore)

            let signedOut = try await allDevices
                ? JarvisSettingsClient(client: client).signOutAllDevices()
                : JarvisSettingsClient(client: client).signOut()

            let storedToken = try await tokenStore.read()
            let sent = await transport.authorizations
            XCTAssertEqual(signedOut, !replaced, "allDevices: \(allDevices)")
            XCTAssertEqual(storedToken, replaced ? "session.newer.token" : nil, "allDevices: \(allDevices)")
            XCTAssertEqual(sent, [authorization("session.earlier.token")])
        }
    }

    func testWithoutAProvenSignInAnActionSendsNothingOrReportsNothing() async throws {
        let empty = FakeTokenStore()
        let transport = ScriptedTransport { _ in 200 }
        let signedOut = try makeClient(transport: transport, tokenStore: empty)
        do {
            _ = try await signedOut.forCurrentSignIn { try await signedOut.listTools().count }
            XCTFail("Expected sign-in-required error")
        } catch {
            XCTAssertEqual(error as? JarvisClientError, .signInRequired)
        }
        var sent = await transport.authorizations
        XCTAssertEqual(sent, [])

        let tokenStore = FakeTokenStore(token: "session.fixture.token")
        let client = try makeClient(
            transport: ScriptedTransport { _ in
                await tokenStore.failReads(true)
                return 200
            }, tokenStore: tokenStore)
        let outcome = try await client.forCurrentSignIn { () async throws -> Int in
            do { return try await client.listTools().count } catch { return -1 }
        }
        XCTAssertNil(outcome, "an unreadable store cannot prove the result is the held sign-in's")
    }

    func testASessionRemovedBeforeTheNextSignInLandsTakesItsResultsWithIt() async throws {
        for status in [200, 500, 401] {
            let tokenStore = FakeTokenStore(token: "session.earlier.token")
            // Removed elsewhere while the answer is on its way; the next sign-in has stored nothing yet.
            let client = try makeClient(transport: ScriptedTransport { _ in
                try await tokenStore.delete()
                return status
            }, tokenStore: tokenStore)

            let outcome: Void? = try await client.forCurrentSignIn { _ = try await client.listTools() }

            XCTAssertNil(outcome, "\(status)")
        }
    }

    func testOnlyAnExplicitSignInAsksAnInteractiveProvider() async throws {
        let provider = FakeAccessTokenProvider(token: "entra.fixture.token", isInteractive: true)
        let transport = ScriptedTransport { _ in 200 }
        let client = try makeClient(transport: transport, tokenStore: FakeTokenStore(), provider: provider)
        let withoutSession: [() async throws -> Void] = [
            { _ = try await client.listTools() },
            { _ = try await client.performChatStream(method: .post, path: ["conversation", "sessions"]) },
            { _ = try await client.revokeCurrentSession() },
            { _ = try await client.revokeAllSessions() },
        ]

        for call in withoutSession {
            do {
                try await call()
                XCTFail("Expected sign-in-required error")
            } catch {
                XCTAssertEqual(error as? JarvisClientError, .signInRequired)
            }
        }

        var sent = await transport.authorizations
        let asked = await provider.tokensAsked
        let signInRequests = await provider.signInRequests()
        XCTAssertEqual(sent, [])
        XCTAssertEqual(asked, 0)
        XCTAssertEqual(signInRequests, withoutSession.count)

        _ = try? await client.createOwnerSession()
        sent = await transport.authorizations
        XCTAssertEqual(sent, [authorization("entra.fixture.token")])
    }

    func testSigningOutTellsTheServerAsTheSessionItIsLeaving() async throws {
        for (allDevices, replaced) in [(false, false), (false, true), (true, false), (true, true)] {
            let tokenStore = FakeTokenStore(token: "session.earlier.token")
            let transport = ScriptedTransport { call in call == 2 && !allDevices ? 204 : 200 }
            let client = try makeClient(transport: transport, tokenStore: tokenStore)
            let settings = JarvisSettingsClient(client: client)
            let tell: @Sendable () async -> Void = {
                _ = try? await client.listTools()
                if replaced { try? await tokenStore.write("session.newer.token") }
            }

            let signedOut = try await allDevices
                ? settings.signOutAllDevices(leaving: tell)
                : settings.signOut(leaving: tell)

            let storedToken = try await tokenStore.read()
            let sent = await transport.authorizations
            XCTAssertEqual(signedOut, !replaced, "allDevices: \(allDevices)")
            XCTAssertEqual(storedToken, replaced ? "session.newer.token" : nil)
            // A replacement that arrives first is never revoked in place of the session being left.
            XCTAssertEqual(sent, Array(repeating: authorization("session.earlier.token"), count: replaced ? 1 : 2))
        }
    }

    func testCleanupBegunUnderOneSessionIsNeverAuthorisedByItsReplacement() async throws {
        for allDevices in [false, true] {
            let tokenStore = FakeTokenStore(token: "session.earlier.token")
            let transport = ScriptedTransport { _ in 204 }
            let client = try makeClient(transport: transport, tokenStore: tokenStore)
            let settings = JarvisSettingsClient(client: client)
            // The next sign-in lands just after sign-out has read the one it is leaving.
            await tokenStore.signInArrives("session.newer.token")
            // The app's cleanup names whichever sign-in is stored when it gets to run.
            let cleanUp: @Sendable () async -> Void = {
                guard let stored = try? await tokenStore.read() else { return }
                try? await client.watchRevocation(leaving: stored)()
            }

            let signedOut = try await allDevices
                ? settings.signOutAllDevices(leaving: cleanUp)
                : settings.signOut(leaving: cleanUp)

            let sent = await transport.authorizations
            let storedToken = try await tokenStore.read()
            XCTAssertFalse(signedOut, "allDevices: \(allDevices)")
            XCTAssertEqual(sent, [], "allDevices: \(allDevices)")
            XCTAssertEqual(storedToken, "session.newer.token")
        }
        XCTAssertTrue(JarvisClient.actsFor("session.newer.token"), "work that is not a session's cleanup is not bound")
        let tokenStore = FakeTokenStore(token: "session.earlier.token")
        let client = try makeClient(transport: ScriptedTransport { _ in 204 }, tokenStore: tokenStore)
        _ = try await client.forCurrentSignIn {
            XCTAssertTrue(JarvisClient.actsFor("session.earlier.token"))
            XCTAssertFalse(JarvisClient.actsFor("session.newer.token"))
            XCTAssertFalse(JarvisClient.actsFor(nil))
        }
    }

    func testAWatchRevocationIsNeverSentOnceAnotherSignInIsStored() async throws {
        for replaced in [false, true] {
            let tokenStore = FakeTokenStore(token: "session.earlier.token")
            let transport = ScriptedTransport { _ in 200 }
            let client = try makeClient(transport: transport, tokenStore: tokenStore)
            let revoke = try await client.watchRevocation(leaving: "session.earlier.token")
            if replaced { try await tokenStore.write("session.newer.token") }

            do {
                try await revoke()
                XCTAssertFalse(replaced)
            } catch {
                XCTAssertTrue(replaced)
                XCTAssertEqual(error as? JarvisClientError, .signInRequired)
            }
            let sent = await transport.authorizations
            XCTAssertEqual(sent, replaced ? [] : [authorization("session.earlier.token")])
        }
    }

    @MainActor
    func testWatchCredentialRequestsWaitForEverythingAskedBeforeThem() async throws {
        let order = WatchCredentialOrder()
        let (held, release) = AsyncStream<Void>.makeStream()
        let log = EventLog()
        let revocation = order.enqueue {
            for await _ in held {}
            log.entries.append("revoked")
            throw JarvisClientError.serviceUnavailable
        }
        let credential = order.enqueue { log.entries.append("provisioned") }
        for _ in 0..<20 { await Task.yield() }
        XCTAssertEqual(log.entries, [])

        release.finish()
        try await credential.value
        XCTAssertEqual(log.entries, ["revoked", "provisioned"], "a failed revocation holds nothing up")
        do {
            try await revocation.value
            XCTFail("Expected unconfirmed revocation")
        } catch {
            XCTAssertEqual(error as? JarvisClientError, .serviceUnavailable)
        }
    }

    func testAnActionOfAReplacedSignInSendsNothingMoreAndReportsNothing() async throws {
        for status in [200, 401] {
            let tokenStore = FakeTokenStore(token: "session.earlier.token")
            let provider = FakeAccessTokenProvider(token: "entra.fixture.token")
            let transport = ScriptedTransport { call in
                guard call == 1 else { return 200 }
                // Dan signs in again while the first step of the action is on its way.
                try await tokenStore.write("session.newer.token")
                return status
            }
            let client = try makeClient(transport: transport, tokenStore: tokenStore, provider: provider)

            let outcome: Void? = try await client.forCurrentSignIn {
                _ = try await client.listTools()
                _ = try await client.listTools()
            }

            XCTAssertNil(outcome, "\(status)")
            var sent = await transport.authorizations
            XCTAssertEqual(sent, [authorization("session.earlier.token")], "\(status): no later step leaves")
            _ = try await client.listTools()
            sent = await transport.authorizations
            let signInRequests = await provider.signInRequests()
            XCTAssertEqual(sent.last, authorization("session.newer.token"))
            XCTAssertEqual(signInRequests, 0)
        }
    }

    func testAnActionOfTheSignInStillHeldReportsItsResultAndItsRefusal() async throws {
        let tokenStore = FakeTokenStore(token: "session.fixture.token")
        let provider = FakeAccessTokenProvider(token: "entra.fixture.token")
        let client = try makeClient(
            transport: ScriptedTransport { call in call == 1 ? 200 : 401 }, tokenStore: tokenStore, provider: provider)

        let count = try await client.forCurrentSignIn { try await client.listTools().count }
        XCTAssertEqual(count, 0)
        do {
            _ = try await client.forCurrentSignIn { try await client.listTools().count }
            XCTFail("Expected sign-in-required error")
        } catch {
            XCTAssertEqual(error as? JarvisClientError, .signInRequired)
        }
        let storedToken = try await tokenStore.read()
        let signInRequests = await provider.signInRequests()
        XCTAssertNil(storedToken)
        XCTAssertEqual(signInRequests, 1)
    }

    func testTheWatchIsToldToSignInOnlyWhileThePhoneHoldsNoSignIn() {
        let refused = WatchReply(id: UUID(), failure: .signInRequired)
        XCTAssertEqual(refused.answering(holdingSignIn: false).failure, .signInRequired)
        XCTAssertEqual(refused.answering(holdingSignIn: true).failure, .failed)
        XCTAssertEqual(WatchReply(id: UUID(), failure: .network).answering(holdingSignIn: true).failure, .network)
    }

    func testRetriesTransientIdempotentRequestWithinBound() async throws {
        let transport = FakeHTTPTransport([
            .response(HTTPResponse(statusCode: 503)),
            .response(HTTPResponse(statusCode: 503)),
            .response(HTTPResponse(statusCode: 200, body: Data("[]".utf8))),
        ])
        let client = try makeClient(
            transport: transport,
            retryPolicy: RetryPolicy(maximumRetries: 2, delay: .zero, maximumDelay: .zero)
        )

        let tools = try await client.listTools()
        let retryRequests = await transport.recordedRequests()
        XCTAssertTrue(tools.isEmpty)
        XCTAssertEqual(retryRequests.count, 3)
    }

    func testMapsNetworkAndTimeoutFailuresSeparately() async throws {
        let network = FakeHTTPTransport([.failure(.network)])
        let networkClient = try makeClient(transport: network, retryPolicy: RetryPolicy(maximumRetries: 0))
        do {
            _ = try await networkClient.listTools()
            XCTFail("Expected network error")
        } catch {
            XCTAssertEqual(error as? JarvisClientError, .networkFailure)
        }

        let timeout = FakeHTTPTransport([.failure(.timedOut)])
        let timeoutClient = try makeClient(transport: timeout, retryPolicy: RetryPolicy(maximumRetries: 0))
        do {
            _ = try await timeoutClient.listTools()
            XCTFail("Expected timeout error")
        } catch {
            XCTAssertEqual(error as? JarvisClientError, .timedOut)
        }
    }

    func testCancellationPropagatesToTransport() async throws {
        let transport = FakeHTTPTransport([.suspend])
        let client = try makeClient(transport: transport)
        let task = Task { try await client.listTools() }

        await transport.waitUntilStarted()
        task.cancel()
        do {
            _ = try await task.value
            XCTFail("Expected cancellation")
        } catch is CancellationError {}
    }

    func testWatchCredentialsUseOwnerAuthenticationWithoutReplacingOwnerToken() async throws {
        let expiry = ISO8601DateFormatter().string(from: Date().addingTimeInterval(900))
        let transport = FakeHTTPTransport([
            .response(jsonResponse(status: 200, body: ["credential": "watch.fixture.opaque", "expiresAt": expiry])),
            .response(HTTPResponse(statusCode: 204)),
        ])
        let store = FakeTokenStore(token: "session.fixture.token")
        let client = try makeClient(transport: transport, tokenStore: store,
                                    baseURL: URL(string: "https://api.example.invalid")!)
        let credential = try await client.provisionWatchCredential()
        try await client.watchRevocation(leaving: "session.fixture.token")()
        XCTAssertEqual(credential.token, "watch.fixture.opaque")
        let requests = await transport.recordedRequests()
        XCTAssertEqual(requests.map(\.method), [.post, .delete])
        XCTAssertEqual(requests.map(\.url.path), ["/voice/watch/credential", "/voice/watch/credential"])
        XCTAssertTrue(requests.allSatisfy { $0.headers["Authorization"] == authorization("session.fixture.token") })
        let stored = try await store.read()
        XCTAssertEqual(stored, "session.fixture.token")
    }

    func testWatchCredentialProvisioningNeverResendsAfterNetworkFailure() async throws {
        let transport = FakeHTTPTransport([.failure(.network)])
        let client = try makeClient(transport: transport, tokenStore: FakeTokenStore(token: "session.fixture.token"))
        do {
            _ = try await client.provisionWatchCredential()
            XCTFail("Expected failure")
        } catch {
            XCTAssertEqual(error as? JarvisClientError, .networkFailure)
        }
        let requests = await transport.recordedRequests()
        XCTAssertEqual(requests.count, 1)
    }

    func testWatchRevocationFailureIsNotReportedAsSuccess() async throws {
        let transport = FakeHTTPTransport([.response(HTTPResponse(statusCode: 503))])
        let client = try makeClient(transport: transport, tokenStore: FakeTokenStore(token: "session.fixture.token"))
        do {
            try await client.watchRevocation(leaving: "session.fixture.token")()
            XCTFail("Expected unconfirmed revocation")
        } catch { XCTAssertEqual(error as? JarvisClientError, .serviceUnavailable) }
        let requests = await transport.recordedRequests()
        XCTAssertEqual(requests.count, 1)
        XCTAssertEqual(requests.first?.method, .delete)
    }

    func testReopeningStatusWithAWarmSnapshotReadsCurrentHealth() async throws {
        let checkedAt = "2026-11-22T10:00:00.000Z"
        func response(_ databaseStatus: JarvisStatusValue) throws -> HTTPResponse {
            let entries = JarvisStatusCheckID.allCases.map { check in
                JarvisStatusEntry(id: check.rawValue, status: check == .database ? databaseStatus : .ok,
                                  checkedAt: checkedAt)
            }
            let snapshot = JarvisStatusSnapshot(checkedAt: checkedAt, entries: entries)
            return HTTPResponse(statusCode: 200, body: try JSONEncoder().encode(snapshot))
        }
        let transport = FakeHTTPTransport([.response(try response(.ok)), .response(try response(.down))])
        let client = JarvisStatusClient(client: try makeClient(transport: transport))
        let now = Date(timeIntervalSince1970: 1_795_344_000)
        let cache = JarvisCache(storage: JarvisInMemoryCacheStorage(), now: { now })
        await cache.bind(account: "fixture-owner")
        let repository = JarvisRepository<JarvisStatusSnapshot>(cache: cache, kind: .status) { _ in
            .modified(try await client.snapshot(), validator: nil)
        }

        let before = await repository.resolve()
        let after = await repository.resolve()
        XCTAssertEqual(before.value?.entries.first(where: { $0.check == .database })?.status, .ok)
        XCTAssertEqual(after.value?.entries.first(where: { $0.check == .database })?.status, .down)
        let requests = await transport.recordedRequests()
        XCTAssertEqual(requests.map(\.url.path), ["/api/status", "/api/status"])
        XCTAssertTrue(requests.allSatisfy { $0.headers["Cache-Control"] == "no-cache" })
        XCTAssertTrue(requests.allSatisfy { $0.headers["If-None-Match"] == nil })
    }

    func testNoteChangesRetireTheWarmOpenTaskListForMoveDuplicateAndUndo() async throws {
        let original = "Personal/Plan.md"
        let moved = "Work/Plan.md"
        let copy = "Work/Plan 2.md"
        func page(_ paths: [String]) -> HTTPResponse {
            let items = paths.map { path -> [String: Any] in
                let id = String(repeating: path == original ? "1" : path == moved ? "2" : "3", count: 64)
                return ["id": id, "text": "Check status", "done": false, "priority": "normal",
                        "path": path, "line": 2, "version": id, "scope": path == original ? "personal" : "work"]
            }
            return jsonResponse(status: 200, body: ["items": items, "total": paths.count, "truncated": false,
                                                      "today": "2026-12-01", "readAt": "2026-12-01T10:00:00Z"])
        }
        let pages = [[original], [moved], [moved, copy], [moved], [moved, copy]]
        let transport = FakeHTTPTransport(pages.map { .response(page($0)) })
        let notes = JarvisNotesClient(client: try makeClient(transport: transport))
        let cache = JarvisCache(storage: JarvisInMemoryCacheStorage(), now: { Date(timeIntervalSince1970: 1_795_344_000) })
        await cache.bind(account: "test")
        let tasks = JarvisRepository<VaultTaskList>(cache: cache, kind: .tasks, scope: "open") {
            try await notes.fetchOpenTasks(validator: $0)
        }
        for (index, paths) in pages.enumerated() {
            if index > 0 { await cache.invalidateAll(kind: .notes) }
            let list = await tasks.resolve()
            XCTAssertEqual(list.value?.items.map(\.path), paths)
            await cache.invalidate(kind: .notes, scope: "pins")
            let warm = await tasks.resolve()
            XCTAssertEqual(warm.value, list.value)
        }
        let requests = await transport.recordedRequests()
        XCTAssertEqual(requests.count, pages.count)
        XCTAssertTrue(requests.allSatisfy { $0.url.path == "/api/vault/tasks" && $0.url.query == "state=open" })
    }

    func testReopeningWarmPersonalFolderShowsAnOutsideWriteWithoutPullToRefresh() async throws {
        let item = ["path": "Personal/Test 2.md", "title": "Test 2", "folder": "Personal",
                    "directory": "Personal", "updatedAt": "2026-11-22T10:00:00.000Z"]
        func page(_ items: [[String: String]]) -> HTTPResponse {
            jsonResponse(status: 200, body: ["notes": items, "limit": 50, "offset": 0, "hasMore": false])
        }
        let transport = FakeHTTPTransport([.response(page([])), .response(page([item]))])
        let notes = JarvisNotesClient(client: try makeClient(transport: transport))
        let now = Date(timeIntervalSince1970: 1_795_344_000)
        let cache = JarvisCache(storage: JarvisInMemoryCacheStorage(), now: { now })
        await cache.bind(account: "fixture-owner")
        let folder = notes.directoryRepository(cache: cache, directory: "Personal")
        let before = await folder.resolve()
        XCTAssertEqual(before.value?.notes, [])
        var showedCache = false
        var freshTitles: [String]?
        // The two opens share the same clock and warm cache; the only change was in the vault.
        for await update in folder.updates() {
            switch update {
            case .cached(let page, _): showedCache = page.notes.isEmpty
            case .fresh(let page): freshTitles = page.notes.map(\.title)
            default: break
            }
        }
        XCTAssertTrue(showedCache)
        XCTAssertEqual(freshTitles, ["Test 2"])
        let requests = await transport.recordedRequests()
        XCTAssertEqual(requests.count, 2)
        XCTAssertTrue(requests.allSatisfy { $0.url.query?.contains("sort=updated") == true })
    }

    func testPullToRefreshReplacesWarmRootAndPersonalPagesWithoutValidators() async throws {
        func page(path: String, title: String, directory: String) -> HTTPResponse {
            jsonResponse(status: 200, body: [
                "notes": [["path": path, "title": title, "folder": directory,
                           "directory": directory, "updatedAt": "2026-11-22T10:01:00.000Z"]],
                "limit": 50, "offset": 0, "hasMore": false
            ])
        }
        let transport = FakeHTTPTransport([
            .response(page(path: "New root.md", title: "New root", directory: "")),
            .response(page(path: "Personal/Build 122.md", title: "Build 122", directory: "Personal"))
        ])
        let notes = JarvisNotesClient(client: try makeClient(transport: transport))
        let now = Date(timeIntervalSince1970: 1_795_344_000)
        let account = "fixture-owner"
        let storage = JarvisInMemoryCacheStorage()
        let cache = JarvisCache(storage: storage, now: { now })
        await cache.bind(account: account)
        for (directory, freshTitle) in [("", "New root"), ("Personal", "Build 122")] {
            let oldPath = directory.isEmpty ? "Old.md" : "\(directory)/Old.md"
            let oldPage = page(path: oldPath, title: "Old", directory: directory)
            await storage.write(JarvisCacheEntry(data: oldPage.body, fetchedAt: now, validator: "\"old-page\""),
                                account: account, key: JarvisRepositoryKind.notes.key(scope: "dir:\(directory)"))
            let repository = notes.directoryRepository(cache: cache, directory: directory)
            let cached = await repository.cachedValue()
            XCTAssertEqual(cached?.notes.map(\.title), ["Old"])
            let refreshed = await repository.resolve(force: true)
            XCTAssertNil(refreshed.error)
            XCTAssertEqual(refreshed.value?.notes.map(\.title), [freshTitle])
        }
        let requests = await transport.recordedRequests()
        XCTAssertEqual(requests.count, 2)
        for (request, directory) in zip(requests, ["", "Personal"]) {
            XCTAssertEqual(request.method, .get)
            XCTAssertEqual(request.url.path, "/api/notes")
            XCTAssertEqual(request.headers["Cache-Control"], "no-cache")
            XCTAssertNil(request.headers["If-None-Match"])
            let query = URLComponents(url: request.url, resolvingAgainstBaseURL: false)?.queryItems
            XCTAssertEqual(query?.first(where: { $0.name == "directory" })?.value, directory)
            XCTAssertTrue(query?.contains(URLQueryItem(name: "sort", value: "updated")) == true)
            XCTAssertTrue(query?.contains(URLQueryItem(name: "offset", value: "0")) == true)
        }
    }

    func testPinSummariesResolveByExactPathWithoutUsingGraphOrFolderPages() async throws {
        let path = "Work/Events/old-title.md"
        let item = ["path": path, "title": "New > schedule", "folder": "Work",
                    "directory": "Work/Events", "updatedAt": "2026-11-22T10:00:00.000Z"]
        let other = ["path": "Personal/other.md", "title": "Other", "folder": "Personal",
                     "directory": "Personal", "updatedAt": "2026-11-22T10:00:00.000Z"]
        let transport = FakeHTTPTransport([.response(jsonResponse(status: 200, body: ["notes": [other, item]]))])
        let notes = JarvisNotesClient(client: try makeClient(transport: transport))
        let missing = "Work/Events/missing.md"
        let summaries = try await notes.noteSummaries(paths: [path, missing, path])
        XCTAssertEqual(summaries.map(\.path), [path])
        XCTAssertEqual(summaries.map(\.title), ["New > schedule"])
        let requests = await transport.recordedRequests()
        let request = try XCTUnwrap(requests.first)
        XCTAssertEqual(requests.count, 1)
        XCTAssertEqual(request.method, .post)
        XCTAssertEqual(request.url.path, "/api/notes/summaries")
        let body = try JSONDecoder().decode([String: [String]].self, from: XCTUnwrap(request.body))
        XCTAssertEqual(body["paths"], [path, missing])
    }

    private var sessionJSON: [String: String] {
        [
            "sessionId": "session-fixture",
            "token": "session.fixture.token",
            "idleExpiresAt": "2030-01-01T00:00:00.000Z",
            "absoluteExpiresAt": "2030-01-20T00:00:00.000Z",
        ]
    }

    func testReopeningSavedImageResolvesANewOwnerURLAndRejectsAnotherStorageHost() async throws {
        let id = "13fce7d7-065f-4b24-abdb-55198659207b"
        let host = "fixture.blob.core.windows.net"
        let locations = ["https://\(host)/\(id).png?sig=one", "https://\(host)/\(id).png?sig=two",
                         "https://other.blob.core.windows.net/\(id).png?sig=three"]
        let transport = FakeHTTPTransport(locations.map { location in
            .response(jsonResponse(status: 200, body: ["url": location, "trustedBlobHost": host]))
        })
        let client = JarvisWorkspaceClient(client: try makeClient(transport: transport, tokenStore: FakeTokenStore(token: "session.fixture.token")))
        let first = try await client.imageArtifactURL(id: id)
        let reopened = try await client.imageArtifactURL(id: id)
        XCTAssertEqual(first.absoluteString, locations[0])
        XCTAssertEqual(reopened.absoluteString, locations[1])
        do {
            _ = try await client.imageArtifactURL(id: id)
            XCTFail("Accepted another storage host")
        } catch JarvisWorkspaceClientError.invalidResponse {}
        let requests = await transport.recordedRequests()
        XCTAssertEqual(requests.map(\.url.path), Array(repeating: "/api/factory/workspace-artifacts/images/\(id)", count: 3))
    }

    func testHTMLArtifactReadOptsInToTheVersionNeverTakesAnotherForAPinnedOneAndKeepsLegacyServersWorking() async throws {
        let id = "3f2504e0-4f89-41d3-9a0c-0305e82c3301"
        func body(version: Int?) -> [String: Any] {
            var artifact: [String: Any] = [
                "id": id, "kind": "html", "title": "Planner", "html": "<p>x</p>", "sources": [],
                "createdAt": "2026-11-16T16:02:00.000Z", "pinned": false,
            ]
            if let version { artifact["version"] = version }
            return artifact
        }
        let transport = FakeHTTPTransport([
            .response(jsonResponse(status: 200, body: body(version: 5))),
            .response(jsonResponse(status: 200, body: body(version: 2))),
            .response(jsonResponse(status: 200, body: body(version: 5))),
            .response(jsonResponse(status: 400, body: ["error": "Bad request"])),
            .response(jsonResponse(status: 200, body: body(version: nil))),
        ])
        let client = JarvisWorkspaceClient(client: try makeClient(transport: transport, tokenStore: FakeTokenStore(token: "session.fixture.token")))

        let latest = try await client.htmlArtifact(id: id)
        XCTAssertEqual(latest.version, 5)
        let pinned = try await client.htmlArtifact(id: id, version: 2)
        XCTAssertEqual(pinned.version, 2)
        do {
            _ = try await client.htmlArtifact(id: id, version: 2)
            XCTFail("Showed the latest version for a pinned one")
        } catch JarvisWorkspaceClientError.invalidResponse {}
        let legacy = try await client.htmlArtifact(id: id, version: 2)
        XCTAssertNil(legacy.version)

        let queries = await transport.recordedRequests().map { $0.url.query }
        XCTAssertEqual(queries, [
            "includeVersion=1", "version=2&includeVersion=1", "version=2&includeVersion=1",
            "version=2&includeVersion=1", "version=2",
        ])
    }

    func testMessagesEventAndPrivateReceiptRetryKeepTheOriginalRequest() async throws {
        let session = UUID().uuidString
        let id = UUID().uuidString
        let transport = HTMLDeliveryStreamTransport(frames: [
            "event: workspace-ready\ndata: {\"sessionId\":\"\(session)\"}\n\n",
            "event: workspace-command\ndata: " +
            #"{"command":{"commandId":"\#(id)","operation":"message-draft","target":"phone","recipient":"Alex","body":"Ten minutes.","sessionId":"7","messageId":"23"},"expiresAt":1060000}"# +
            "\n\n",
        ])
        var iterator = try workspaceClient(transport).events().makeAsyncIterator()
        guard case .workspaceReady? = try await iterator.next(),
              case .workspaceCommand(let command, _, _, let stream, _)? = try await iterator.next()
        else { return XCTFail("Missing phone command") }
        XCTAssertEqual(stream, session)
        let origin = WorkspaceConnectionOrigin(sessionGeneration: 1, streamGeneration: 1, sessionId: stream)
        let draft = try XCTUnwrap(JarvisMessageDraft(command: command, origin: origin, call: nil))
        var handoff = JarvisMessageHandoff()
        XCTAssertTrue(handoff.reserve(draft))
        XCTAssertNil(handoff.accepted(id, current: origin, call: nil, available: true))
        let receipt = try XCTUnwrap(handoff.finish(id, outcome: .cancelled, session: 1, call: nil))
        let responses = FakeHTTPTransport([.response(HTTPResponse(statusCode: 409)), .response(HTTPResponse(statusCode: 204))])
        let api = JarvisWorkspaceClient(client: try makeClient(transport: responses, tokenStore: FakeTokenStore(token: "js.fixture")))
        try await api.reportMessageDraft(receipt)
        let requests = await responses.recordedRequests()
        XCTAssertEqual(requests.count, 2)
        for request in requests {
            XCTAssertEqual(request.url.path, "/api/now/workspace/messages/receipt")
            XCTAssertEqual(try JSONDecoder().decode([String: String].self, from: XCTUnwrap(request.body)),
                           ["commandId": id, "messageId": "23", "outcome": "cancelled"])
        }
    }

    func testWorkspaceEventsAskForHTMLDeliveryAndSurfaceItOnlyForAnAnnouncedVoiceVisual() async throws {
        let session = "11111111-1111-1111-1111-111111111111"
        func command(_ id: String, _ operation: String, delivery: String?) -> String {
            let envelope = delivery.map { ",\"delivery\":\($0)" } ?? ""
            return "event: workspace-command\ndata: {\"command\":{\"commandId\":\"\(id)\",\"operation\":\"\(operation)\",\"viewId\":\"v1\"},\"expiresAt\":1060000\(envelope)}\n\n"
        }
        let transport = HTMLDeliveryStreamTransport(frames: [
            "event: workspace-ready\ndata: {\"sessionId\":\"\(session)\",\"htmlDelivery\":true}\n\n",
            command("c1", "create", delivery: #"{"id":"w_1","artifactVersion":3}"#),
            command("c2", "update", delivery: #"{"id":"w_1","artifactVersion":4}"#),
            command("c3", "dismiss", delivery: #"{"id":"w_1","artifactVersion":4}"#),
            command("c4", "create", delivery: #"{"id":"w_1"}"#),
            command("c5", "create", delivery: #"{"id":"w_1","artifactVersion":0}"#),
            command("c6", "create", delivery: #"{"id":"w_1","artifactVersion":"4"}"#),
            command("c7", "create", delivery: nil),
        ])
        var iterator = try workspaceClient(transport).events().makeAsyncIterator()

        guard case .workspaceReady? = try await iterator.next() else { return XCTFail("Expected workspaceReady") }
        var deliveries: [HTMLDeliveryIdentity?] = []
        for _ in 0..<7 {
            guard case .workspaceCommand(_, _, _, _, let delivery)? = try await iterator.next() else {
                return XCTFail("A command with a missing or malformed delivery stays a valid command")
            }
            deliveries.append(delivery)
        }

        XCTAssertEqual(deliveries, [
            HTMLDeliveryIdentity(id: "w_1", artifactVersion: 3), HTMLDeliveryIdentity(id: "w_1", artifactVersion: 4),
            nil, nil, nil, nil, nil,
        ])
        let headers = await transport.requestHeaders()
        XCTAssertEqual(headers.count, 1)
        XCTAssertEqual(headers.first?["x-jarvis-html-delivery"], "1")
    }

    func testWorkspaceEventsIgnoreADeliveryUntilTheBackendAnnouncesIt() async throws {
        let transport = HTMLDeliveryStreamTransport(frames: [
            "event: workspace-ready\ndata: {\"sessionId\":\"11111111-1111-1111-1111-111111111111\"}\n\n",
            "event: workspace-command\ndata: {\"command\":{\"commandId\":\"c1\",\"operation\":\"create\"},\"expiresAt\":1060000,\"delivery\":{\"id\":\"w_1\",\"artifactVersion\":3}}\n\n",
        ])
        var iterator = try workspaceClient(transport).events().makeAsyncIterator()

        guard case .workspaceReady? = try await iterator.next() else { return XCTFail("Expected workspaceReady") }
        guard case .workspaceCommand(_, _, _, _, let delivery)? = try await iterator.next() else {
            return XCTFail("Expected workspaceCommand")
        }
        XCTAssertNil(delivery, "An older backend never announced delivery, so its commands carry no identity")
    }

    // Resources/html-delivery.json uses the unchanged event and history payloads from packages/contracts/src/html-delivery.fixtures.json at backend
    // commit 8bbeaf7a3 (blob 11b9623), the fixture the backend generates and its own tests pin. Every payload below goes
    // through the real SSE decoder, command interpreter, ChatBlock decoding and delivery tracker; nothing is re-derived.
    func testSharedBackendFixtureDrivesExactReplayThroughTheRealDecoderAndTracker() async throws {
        let fixture = try Self.htmlDeliveryFixture()
        let ready = try XCTUnwrap(fixture["ready"] as? [String: Any])
        let deliveries = try XCTUnwrap(fixture["deliveries"] as? [[String: Any]])
        XCTAssertEqual(deliveries.count, 4)

        func sse(_ event: String, _ payload: Any) throws -> String {
            let data = try JSONSerialization.data(withJSONObject: payload)
            return "event: \(event)\ndata: \(String(decoding: data, as: UTF8.self))\n\n"
        }
        func block(_ raw: Any) throws -> ChatBlock {
            try JSONDecoder().decode(ChatBlock.self, from: JSONSerialization.data(withJSONObject: raw))
        }
        func frames(_ ready: Any, _ commands: [Any]) throws -> [String] {
            [try sse("workspace-ready", ready)] + (try commands.map { try sse("workspace-command", $0) })
        }
        func present(
            _ event: WorkspaceEvent?
        ) throws -> (viewId: String, view: GeneratedView, delivery: HTMLDeliveryIdentity?) {
            guard case .workspaceCommand(let command, _, let host, _, let delivery)? = event,
                  case .supported(.present(let viewId, let view)) = WorkspaceCommandInterpreter.interpret(
                      command, trustedBlobHost: host
                  ) else {
                XCTFail("Expected a presentable workspace command")
                throw CancellationError()
            }
            return (viewId, view, delivery)
        }

        // Negotiated stream: each live frame carries the identity of the saved block that replays it.
        let negotiated = HTMLDeliveryStreamTransport(
            frames: try frames(try XCTUnwrap(ready["negotiated"]), deliveries.map { $0["negotiatedFrame"]! })
        )
        var stream = try workspaceClient(negotiated).events().makeAsyncIterator()
        guard case .workspaceReady(let sessionId, _)? = try await stream.next() else {
            return XCTFail("Expected workspaceReady")
        }
        var live: [(viewId: String, view: GeneratedView, delivery: HTMLDeliveryIdentity)] = []
        var history: [ChatBlock] = []
        for expected in deliveries {
            let frame = try present(try await stream.next())
            let identity = try XCTUnwrap(frame.delivery, expected["name"] as? String ?? "")
            let saved = try block(try XCTUnwrap(expected["historyBlock"]))
            XCTAssertEqual(identity.id, expected["deliveryId"] as? String)
            XCTAssertEqual(identity.artifactVersion, expected["artifactVersion"] as? Int)
            XCTAssertEqual(saved.id, identity.id, "negotiatedFrame.delivery.id == historyBlock.id")
            XCTAssertEqual(saved.artifactVersion, identity.artifactVersion, "The saved block carries its version at top level")
            guard case .htmlApp(let envelope) = frame.view else { return XCTFail("Expected an html-app view") }
            XCTAssertEqual(saved.htmlAppIdentity, "\(envelope.data.artifactId.lowercased())#\(identity.artifactVersion)")
            live.append((frame.viewId, frame.view, identity))
            history.append(saved)
        }
        let archived = history + [try block(try XCTUnwrap(fixture["legacyHistoryBlock"]))]
        XCTAssertNil(archived[4].artifactVersion)
        XCTAssertNil(archived[4].htmlAppIdentity, "An older saved row has no identity of its own")
        XCTAssertEqual(Set(history.map(\.id)).count, 4)

        func apply(_ index: Int, to tracker: inout HTMLDeliveryTracker) {
            tracker.record(viewId: live[index].viewId, view: live[index].view, delivery: live[index].delivery, sessionId: sessionId)
        }
        func artifactId(_ index: Int) -> String {
            guard case .htmlApp(let envelope) = live[index].view else { return "" }
            return envelope.data.artifactId
        }
        func remaining(_ tracker: HTMLDeliveryTracker) -> [String] {
            archived.excluding(tracker.hidden(presentedViewId: live[0].viewId)).map(\.id)
        }
        let ids = archived.map(\.id)
        let viewId = live[0].viewId

        var tracker = HTMLDeliveryTracker()
        tracker.setActiveSession(sessionId)

        // First turn: pinned at once, replayed only once the page answered exactly that version.
        apply(0, to: &tracker)
        XCTAssertEqual(tracker.pinnedVersion(viewId: viewId), 1)
        XCTAssertEqual(remaining(tracker), ids)
        tracker.shown(viewId: viewId, artifactId: artifactId(0), version: 1)
        XCTAssertEqual(remaining(tracker), Array(ids[1...]))

        // Same turn, revised: the older version returns to Chat until the new one is verified, then only it goes.
        apply(1, to: &tracker)
        XCTAssertEqual(remaining(tracker), ids)
        tracker.shown(viewId: viewId, artifactId: artifactId(1), version: 2)
        XCTAssertEqual(remaining(tracker), [ids[0]] + ids[2...])

        // Later turn, same artifact and version: the verified page stays and only its own replay moves.
        apply(2, to: &tracker)
        XCTAssertEqual(remaining(tracker), [ids[0], ids[1], ids[3], ids[4]])

        // Same window, other artifact: nothing is hidden until that artifact's page reports; a late report is ignored.
        apply(3, to: &tracker)
        XCTAssertEqual(remaining(tracker), ids)
        tracker.shown(viewId: viewId, artifactId: artifactId(2), version: 2)
        XCTAssertEqual(remaining(tracker), ids)
        tracker.shown(viewId: viewId, artifactId: artifactId(3), version: 1)
        XCTAssertEqual(remaining(tracker), [ids[0], ids[1], ids[2], ids[4]])
        tracker.gone(viewId: viewId, artifactId: artifactId(0), version: 1)
        XCTAssertEqual(
            remaining(tracker), [ids[0], ids[1], ids[2], ids[4]],
            "The first artifact's late report must not end the replacement that has the same version number"
        )

        // Close: a dismiss command carrying an identity is no delivery, and closing restores every replay.
        let expiresAt = try XCTUnwrap((deliveries[0]["negotiatedFrame"] as? [String: Any])?["expiresAt"])
        let closeFrame: [String: Any] = [
            "command": ["commandId": "close-1", "operation": "close", "viewId": viewId],
            "expiresAt": expiresAt,
            "delivery": ["id": live[3].delivery.id, "artifactVersion": live[3].delivery.artifactVersion],
        ]
        let closing = HTMLDeliveryStreamTransport(frames: try frames(try XCTUnwrap(ready["negotiated"]), [closeFrame]))
        var closeStream = try workspaceClient(closing).events().makeAsyncIterator()
        _ = try await closeStream.next()
        guard case .workspaceCommand(let close, _, _, _, let closeDelivery)? = try await closeStream.next() else {
            return XCTFail("Expected the close command")
        }
        XCTAssertNil(closeDelivery)
        guard case .supported(.dismiss(let closedView)) = WorkspaceCommandInterpreter.interpret(close) else {
            return XCTFail("Expected a dismiss")
        }
        tracker.close(viewId: closedView)
        XCTAssertNil(tracker.pinnedVersion(viewId: viewId))
        XCTAssertEqual(remaining(tracker), ids)

        // Reopen: replay stays in Chat until the reopened page is verified again.
        apply(0, to: &tracker)
        XCTAssertEqual(remaining(tracker), ids)
        tracker.shown(viewId: viewId, artifactId: artifactId(0), version: 1)
        XCTAssertEqual(remaining(tracker), Array(ids[1...]))

        // Legacy: without the negotiation, or from a frame without an identity, nothing is pinned or hidden.
        for (readyKey, key) in [("legacy", "legacyFrame"), ("legacy", "negotiatedFrame"), ("negotiated", "legacyFrame")] {
            let transport = HTMLDeliveryStreamTransport(
                frames: try frames(try XCTUnwrap(ready[readyKey]), [try XCTUnwrap(deliveries[0][key])])
            )
            var legacyStream = try workspaceClient(transport).events().makeAsyncIterator()
            guard case .workspaceReady(let legacySession, _)? = try await legacyStream.next() else {
                return XCTFail("Expected workspaceReady")
            }
            let frame = try present(try await legacyStream.next())
            XCTAssertNil(frame.delivery, "\(readyKey) ready with \(key)")
            var legacyTracker = HTMLDeliveryTracker()
            legacyTracker.setActiveSession(legacySession)
            legacyTracker.record(viewId: frame.viewId, view: frame.view, delivery: frame.delivery, sessionId: legacySession)
            legacyTracker.shown(viewId: frame.viewId, artifactId: artifactId(0), version: 1)
            XCTAssertNil(legacyTracker.pinnedVersion(viewId: frame.viewId))
            XCTAssertEqual(archived.excluding(legacyTracker.hidden(presentedViewId: frame.viewId)).map(\.id), ids)
        }
    }

    private static func htmlDeliveryFixture() throws -> [String: Any] {
        let url = try XCTUnwrap(Bundle.module.url(
            forResource: "html-delivery", withExtension: "json", subdirectory: "Resources"
        ))
        return try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any])
    }

    private func workspaceClient(_ transport: any HTTPTransport) throws -> JarvisWorkspaceClient {
        JarvisWorkspaceClient(
            client: try JarvisClient(
                configuration: JarvisClientConfiguration(baseURL: URL(string: "https://api.example.invalid/api")!),
                transport: transport,
                tokenStore: FakeTokenStore(token: "session.fixture.token"),
                accessTokenProvider: FakeAccessTokenProvider(token: "entra.fixture.token")
            ),
            clock: FixedWorkspaceClock(now: Date(timeIntervalSince1970: 1_000))
        )
    }
    func testWorkspaceClientStaleStreamTeardownAndStaleAckDoNotClearReconnectedSession() async throws {
        let s1 = "11111111-1111-1111-1111-111111111111"
        let s2 = "22222222-2222-2222-2222-222222222222"
        let transport = WorkspaceReconnectTransport(streamSessions: [s1, s2])
        let fixedNow = Date(timeIntervalSince1970: 1_000)
        let expiresAt: Int64 = 1_060_000
        let client = JarvisWorkspaceClient(
            client: try JarvisClient(
                configuration: JarvisClientConfiguration(baseURL: URL(string: "https://api.example.invalid/api")!),
                transport: transport,
                tokenStore: FakeTokenStore(token: "session.fixture.token"),
                accessTokenProvider: FakeAccessTokenProvider(token: "entra.fixture.token")
            ),
            clock: FixedWorkspaceClock(now: fixedNow)
        )

        var stream1Iterator = client.events().makeAsyncIterator()
        guard case .workspaceReady(let ready1, _) = try await stream1Iterator.next() else {
            return XCTFail("Expected workspaceReady on stream 1")
        }
        XCTAssertEqual(ready1, s1)
        guard case .workspaceCommand(let cmd1, _, _, let cmd1Session, _) = try await stream1Iterator.next() else {
            return XCTFail("Expected workspaceCommand on stream 1")
        }
        XCTAssertEqual(cmd1Session, s1)

        // Start a second stream on the same JarvisWorkspaceClient before stream 1 terminates.
        var stream2Iterator = client.events().makeAsyncIterator()
        guard case .workspaceReady(let ready2, _) = try await stream2Iterator.next() else {
            return XCTFail("Expected workspaceReady on stream 2")
        }
        XCTAssertEqual(ready2, s2)

        // Trigger late stream 1 teardown after stream 2 is active and drain until S1 terminates completely.
        await transport.finishStream(index: 0)
        while (try? await stream1Iterator.next()) != nil {}

        // Stream 1's late teardown must NOT clear stream 2's active session.
        try await client.register(
            WorkspaceSnapshot(windows: [], contextPanelOpen: false, device: WorkspaceDevice(kind: .phone, label: "iPhone")),
            sessionId: s2
        )

        // Acknowledging stream 1's command must reject as stale WITHOUT hitting the server or clearing stream 2.
        do {
            try await client.acknowledge(
                commandId: cmd1.commandId,
                expiresAtMilliseconds: expiresAt,
                applied: false,
                outcome: .refused,
                reason: "Open Jarvis on the iPhone to get your current location.",
                sessionId: cmd1Session
            )
            XCTFail("Expected staleConnection for stream 1 ack after stream 2 reconnected")
        } catch JarvisWorkspaceClientError.staleConnection {}

        // Stream 2 remains usable and receives its own ack with sessionId = s2.
        guard case .workspaceCommand(let cmd2, _, _, let cmd2Session, _) = try await stream2Iterator.next() else {
            return XCTFail("Expected workspaceCommand on stream 2")
        }
        XCTAssertEqual(cmd2Session, s2)
        try await client.acknowledge(
            commandId: cmd2.commandId,
            expiresAtMilliseconds: expiresAt,
            applied: true,
            sessionId: cmd2Session
        )

        let recorded = await transport.recordedAckSessionIDs()
        XCTAssertEqual(recorded, [s2], "Stale stream 1 ack must never be posted against stream 2")
        await transport.finishStream(index: 1)
    }

    func testWorkspaceClientStale409FromOlderSessionDoesNotClearNewerSession() async throws {
        let s1 = "11111111-1111-1111-1111-111111111111"
        let s2 = "22222222-2222-2222-2222-222222222222"
        let transport = WorkspaceReconnectTransport(streamSessions: [s1, s2], holdFirstAckFor409: true)
        let fixedNow = Date(timeIntervalSince1970: 1_000)
        let expiresAt: Int64 = 1_060_000
        let client = JarvisWorkspaceClient(
            client: try JarvisClient(
                configuration: JarvisClientConfiguration(baseURL: URL(string: "https://api.example.invalid/api")!),
                transport: transport,
                tokenStore: FakeTokenStore(token: "session.fixture.token"),
                accessTokenProvider: FakeAccessTokenProvider(token: "entra.fixture.token")
            ),
            clock: FixedWorkspaceClock(now: fixedNow)
        )

        var stream1 = client.events().makeAsyncIterator()
        _ = try await stream1.next()
        guard case .workspaceCommand(let cmd1, _, _, let cmd1Session, _) = try await stream1.next() else {
            return XCTFail("Expected command on stream 1")
        }

        // Dispatch ack for S1 while S1 is active; transport holds the HTTP response until S2 connects.
        let s1AckTask = Task {
            try await client.acknowledge(
                commandId: cmd1.commandId,
                expiresAtMilliseconds: expiresAt,
                applied: false,
                outcome: .refused,
                reason: "Open Jarvis on the iPhone to get your current location.",
                sessionId: cmd1Session
            )
        }
        await transport.waitForHeldAck()

        // Reconnect stream 2 and establish S2.
        var stream2 = client.events().makeAsyncIterator()
        guard case .workspaceReady(let ready2, _) = try await stream2.next() else {
            return XCTFail("Expected workspaceReady on stream 2")
        }
        XCTAssertEqual(ready2, s2)
        guard case .workspaceCommand(let cmd2, _, _, let cmd2Session, _) = try await stream2.next() else {
            return XCTFail("Expected command on stream 2")
        }
        XCTAssertEqual(cmd2Session, s2)
        await transport.finishStream(index: 0)
        while (try? await stream1.next()) != nil {}

        // Release the held S1 ack with HTTP 409; it must throw staleConnection without clearing S2.
        await transport.releaseHeldAckWith409()
        do {
            try await s1AckTask.value
            XCTFail("Expected staleConnection on 409")
        } catch JarvisWorkspaceClientError.staleConnection {}

        // S2 must remain intact and accept both a register call on POST /api/now/workspace/state
        // and an acknowledgement for stream 2's command on POST /api/now/workspace/commands/{id}/ack.
        try await client.register(
            WorkspaceSnapshot(windows: [], contextPanelOpen: false, device: WorkspaceDevice(kind: .phone, label: "iPhone")),
            sessionId: s2
        )
        try await client.acknowledge(
            commandId: cmd2.commandId,
            expiresAtMilliseconds: expiresAt,
            applied: true,
            sessionId: cmd2Session
        )
        let registerSessions = await transport.recordedRegisterSessionIDs()
        XCTAssertEqual(registerSessions, [s2])
        let ackSessions = await transport.recordedAckSessionIDs()
        XCTAssertEqual(ackSessions, [s1, s2])
        await transport.finishStream(index: 1)
    }

    func testWorkspaceClientSupersededStreamStopsReconnectLoopAndIsolatesConcurrentRegisterAndAck() async throws {
        let s1 = "11111111-1111-1111-1111-111111111111"
        let s2 = "22222222-2222-2222-2222-222222222222"
        let transport = WorkspaceReconnectTransport(streamSessions: [s1, s2])
        let sleepClock = GatedWorkspaceClock(now: Date(timeIntervalSince1970: 1_000))
        let expiresAt: Int64 = 1_060_000
        let client = JarvisWorkspaceClient(
            client: try JarvisClient(
                configuration: JarvisClientConfiguration(baseURL: URL(string: "https://api.example.invalid/api")!),
                transport: transport,
                tokenStore: FakeTokenStore(token: "session.fixture.token"),
                accessTokenProvider: FakeAccessTokenProvider(token: "entra.fixture.token")
            ),
            clock: sleepClock
        )

        var stream1 = client.events().makeAsyncIterator()
        guard case .workspaceReady(let ready1, _) = try await stream1.next() else {
            return XCTFail("Expected workspaceReady on stream 1")
        }
        XCTAssertEqual(ready1, s1)
        guard case .workspaceCommand(let cmd1, _, _, let cmd1Session, _) = try await stream1.next() else {
            return XCTFail("Expected command on stream 1")
        }

        // Drop stream 1 with a network error so it enters reconnect backoff sleep.
        await transport.failStream(index: 0, error: HTTPTransportFailure.network)
        guard case .connectionInterrupted = try await stream1.next() else {
            return XCTFail("Expected initial connectionInterrupted before superseding stream 2 starts")
        }
        await sleepClock.waitUntilSleeping()

        // Start stream 2 while stream 1 is sleeping in its reconnect loop.
        var stream2 = client.events().makeAsyncIterator()
        guard case .workspaceReady(let ready2, _) = try await stream2.next() else {
            return XCTFail("Expected workspaceReady on stream 2")
        }
        XCTAssertEqual(ready2, s2)
        guard case .workspaceCommand(let cmd2, _, _, let cmd2Session, _) = try await stream2.next() else {
            return XCTFail("Expected command on stream 2")
        }

        // Superseded stream 1 must terminate immediately without another connectionInterrupted or a 3rd /now/events open.
        let trailingEvent = try await stream1.next()
        XCTAssertNil(trailingEvent, "Superseded stream 1 must terminate cleanly without reconnecting or yielding connectionInterrupted")
        let openedStreams = await transport.openedStreamCount()
        XCTAssertEqual(openedStreams, 2, "Superseded stream 1 must not open another /now/events connection")

        // Concurrent register + ack for S1 and S2: S1 rejects locally as stale without touching S2; S2 succeeds.
        func attempt(_ work: @Sendable () async throws -> Void) async -> Result<Void, any Error> {
            do {
                try await work()
                return .success(())
            } catch {
                return .failure(error)
            }
        }
        async let staleRegister = attempt {
            try await client.register(
                WorkspaceSnapshot(windows: [], contextPanelOpen: false, device: WorkspaceDevice(kind: .phone, label: "iPhone")),
                sessionId: s1
            )
        }
        async let staleAck = attempt {
            try await client.acknowledge(
                commandId: cmd1.commandId,
                expiresAtMilliseconds: expiresAt,
                applied: false,
                outcome: .refused,
                reason: "Stale session refusal.",
                sessionId: cmd1Session
            )
        }
        async let liveRegister: Void = client.register(
            WorkspaceSnapshot(windows: [], contextPanelOpen: false, device: WorkspaceDevice(kind: .phone, label: "iPhone")),
            sessionId: s2
        )
        async let liveAck: Void = client.acknowledge(
            commandId: cmd2.commandId,
            expiresAtMilliseconds: expiresAt,
            applied: true,
            sessionId: cmd2Session
        )

        if case .failure(let error) = await staleRegister {
            XCTAssertEqual(error as? JarvisWorkspaceClientError, .staleConnection)
        } else {
            XCTFail("Expected staleConnection for S1 register")
        }
        if case .failure(let error) = await staleAck {
            XCTAssertEqual(error as? JarvisWorkspaceClientError, .staleConnection)
        } else {
            XCTFail("Expected staleConnection for S1 ack")
        }
        try await liveRegister
        try await liveAck

        let ackSessions = await transport.recordedAckSessionIDs()
        let registerSessions = await transport.recordedRegisterSessionIDs()
        XCTAssertEqual(ackSessions, [s2])
        XCTAssertEqual(registerSessions, [s2])
        await transport.finishStream(index: 1)
    }

    private func makeClient(
        transport: any HTTPTransport,
        tokenStore: FakeTokenStore = FakeTokenStore(),
        provider: FakeAccessTokenProvider = FakeAccessTokenProvider(token: "entra.fixture.token"),
        retryPolicy: RetryPolicy = RetryPolicy(),
        baseURL: URL = URL(string: "https://api.example.invalid/api")!
    ) throws -> JarvisClient {
        try JarvisClient(
            configuration: JarvisClientConfiguration(
                baseURL: baseURL,
                retryPolicy: retryPolicy
            ),
            transport: transport,
            tokenStore: tokenStore,
            accessTokenProvider: provider
        )
    }

    private func jsonResponse(status: Int, body: Any) -> HTTPResponse {
        HTTPResponse(
            statusCode: status,
            body: try! JSONSerialization.data(withJSONObject: body, options: [.fragmentsAllowed])
        )
    }

    private func authorization(_ token: String) -> String {
        ["Bear", "er"].joined() + " " + token
    }
}

private func assertRefused(_ client: JarvisClient, streaming: Bool) async {
    do {
        if streaming {
            _ = try await client.performChatStream(method: .post, path: ["conversation", "sessions"])
        } else {
            _ = try await client.listTools()
        }
        XCTFail("Expected sign-in-required error")
    } catch {
        XCTAssertEqual(error as? JarvisClientError, .signInRequired, "the refused request still fails")
    }
}

private actor FakeHTTPTransport: HTTPTransport {
    enum Stub: Sendable {
        case response(HTTPResponse)
        case duringRead(@MainActor @Sendable () -> HTTPResponse)
        case failure(HTTPTransportFailure)
        case suspend
    }

    private var stubs: [Stub]
    private var requests: [HTTPRequest] = []
    private var hasStarted = false
    private var startWaiters: [CheckedContinuation<Void, Never>] = []

    init(_ stubs: [Stub]) {
        self.stubs = stubs
    }

    func append(_ more: [Stub]) { stubs.append(contentsOf: more) }

    func send(_ request: HTTPRequest) async throws -> HTTPResponse {
        requests.append(request)
        hasStarted = true
        startWaiters.forEach { $0.resume() }
        startWaiters.removeAll()
        guard !stubs.isEmpty else { return HTTPResponse(statusCode: 200, body: Data("[]".utf8)) }
        switch stubs.removeFirst() {
        case .duringRead(let read):
            return await read()
        case .response(let response):
            return response
        case .failure(let failure):
            throw failure
        case .suspend:
            try await Task.sleep(for: .seconds(60))
            throw HTTPTransportFailure.network
        }
    }

    func recordedRequests() -> [HTTPRequest] {
        requests
    }

    func waitUntilStarted() async {
        if hasStarted { return }
        await withCheckedContinuation { startWaiters.append($0) }
    }
}

/// Decides each status while its request is on the way, so a test can sign in again first.
private actor ScriptedTransport: HTTPTransport {
    private(set) var authorizations: [String] = []
    private let status: @Sendable (_ call: Int) async throws -> Int

    init(_ status: @escaping @Sendable (_ call: Int) async throws -> Int) { self.status = status }

    func send(_ request: HTTPRequest) async throws -> HTTPResponse {
        authorizations.append(request.headers["Authorization"] ?? "")
        let code = try await status(authorizations.count)
        return HTTPResponse(statusCode: code, body: Data((request.method == .delete ? #"{"revoked":1}"# : "[]").utf8))
    }
}

private actor LeavingCount {
    private(set) var count = 0
    func add() { count += 1 }
}

@MainActor private final class EventLog { var entries: [String] = [] }

private actor FakeTokenStore: TokenStore {
    private var token: String?
    private let failWrites: Bool
    private let failRemovals: Bool
    private var readsFail = false
    private var arriving: String?

    init(token: String? = nil, failWrites: Bool = false, failRemovals: Bool = false) {
        self.token = token
        self.failWrites = failWrites
        self.failRemovals = failRemovals
    }

    func failReads(_ fail: Bool) { readsFail = fail }

    /// A sign-in that completes just after the store is next consulted.
    func signInArrives(_ token: String) { arriving = token }

    private func landArrival() {
        if let arriving { token = arriving }
        arriving = nil
    }

    func read() async throws -> String? {
        if readsFail { throw FakeTokenStoreError.readFailed }
        defer { landArrival() }
        return token
    }

    func delete(matching refused: String) async throws -> Bool {
        if readsFail { throw FakeTokenStoreError.readFailed }
        defer { landArrival() }
        guard let stored = token else { return true }
        guard stored == refused else { return false }
        if failRemovals { throw TokenStoreRemovalError() }
        token = nil
        return true
    }

    func write(_ token: String) async throws {
        if failWrites { throw FakeTokenStoreError.writeFailed }
        self.token = token
    }

    func delete() async throws {
        token = nil
    }
}

private enum FakeTokenStoreError: Error {
    case writeFailed
    case readFailed
}

/// The other fixtures have one writer at a time, so reading and then removing is one step for them.
extension TokenStore {
    func delete(matching token: String) async throws -> Bool {
        guard let stored = try await read() else { return true }
        guard stored == token else { return false }
        try await delete()
        return true
    }
}

private actor FakeAccessTokenProvider: AccessTokenProvider {
    nonisolated let isInteractive: Bool
    private let token: String
    private let failure: JarvisClientError?
    private var signInsRequested = 0
    private(set) var tokensAsked = 0

    init(token: String, failure: JarvisClientError? = nil, isInteractive: Bool = false) {
        self.token = token
        self.failure = failure
        self.isInteractive = isInteractive
    }

    func currentToken(for request: HTTPRequest) async throws -> String {
        // Signing in is the one request an interactive provider may be asked for.
        if !isInteractive || request.url.lastPathComponent != "session" { tokensAsked += 1 }
        if let failure { throw failure }
        return token
    }

    func requestSignIn() async {
        signInsRequested += 1
    }

    func signInRequests() -> Int {
        signInsRequested
    }
}

private struct FixedWorkspaceClock: WorkspaceClock {
    let now: Date

    func now() async -> Date { now }

    func sleep(for duration: Duration) async throws {
        throw CancellationError()
    }
}

private actor GatedWorkspaceClock: WorkspaceClock {
    private let fixedNow: Date
    private var sleeping = false
    private var sleepWaiters: [CheckedContinuation<Void, Never>] = []

    init(now: Date) {
        self.fixedNow = now
    }

    func now() async -> Date { fixedNow }

    func sleep(for duration: Duration) async throws {
        sleeping = true
        sleepWaiters.forEach { $0.resume() }
        sleepWaiters.removeAll()
        try await Task.sleep(for: .seconds(60))
    }

    func waitUntilSleeping() async {
        if sleeping { return }
        await withCheckedContinuation { sleepWaiters.append($0) }
    }
}

private actor HTMLDeliveryStreamTransport: HTTPTransport {
    private let frames: [String]
    private var headers: [[String: String]] = []
    private var continuation: AsyncThrowingStream<Data, any Error>.Continuation?

    init(frames: [String]) { self.frames = frames }

    func send(_ request: HTTPRequest) async throws -> HTTPResponse {
        HTTPResponse(statusCode: 404, body: Data())
    }

    func stream(_ request: HTTPRequest) async throws -> HTTPStreamResponse {
        headers.append(request.headers)
        let (body, continuation) = AsyncThrowingStream.makeStream(of: Data.self, throwing: (any Error).self)
        frames.forEach { continuation.yield(Data($0.utf8)) }
        self.continuation = continuation
        return HTTPStreamResponse(statusCode: 200, headers: ["content-type": "text/event-stream"], body: body)
    }

    func requestHeaders() -> [[String: String]] { headers }
}
private actor WorkspaceReconnectTransport: HTTPTransport {
    private let streamSessions: [String]
    private let holdFirstAckFor409: Bool
    private var nextStreamIndex = 0
    private var continuations: [Int: AsyncThrowingStream<Data, any Error>.Continuation] = [:]
    private var ackSessionIDs: [String] = []
    private var registerSessionIDs: [String] = []
    private var didHoldFirstAck = false
    private var heldAckStarted = false
    private var heldAckStartWaiters: [CheckedContinuation<Void, Never>] = []
    private var heldAckReleaseContinuation: CheckedContinuation<HTTPResponse, Never>?

    init(streamSessions: [String], holdFirstAckFor409: Bool = false) {
        self.streamSessions = streamSessions
        self.holdFirstAckFor409 = holdFirstAckFor409
    }

    func send(_ request: HTTPRequest) async throws -> HTTPResponse {
        if request.method == .post && request.url.path == "/api/now/workspace/state" {
            if let body = request.body,
               let object = try? JSONSerialization.jsonObject(with: body) as? [String: Any],
               let sessionId = object["sessionId"] as? String {
                registerSessionIDs.append(sessionId)
            }
            return HTTPResponse(statusCode: 204, body: Data())
        }
        if request.method == .post &&
            request.url.path.hasPrefix("/api/now/workspace/commands/") &&
            request.url.path.hasSuffix("/ack") {
            if let body = request.body,
               let object = try? JSONSerialization.jsonObject(with: body) as? [String: Any],
               let sessionId = object["sessionId"] as? String {
                ackSessionIDs.append(sessionId)
            }
            if holdFirstAckFor409 && !didHoldFirstAck {
                didHoldFirstAck = true
                heldAckStarted = true
                heldAckStartWaiters.forEach { $0.resume() }
                heldAckStartWaiters.removeAll()
                return await withCheckedContinuation { continuation in
                    heldAckReleaseContinuation = continuation
                }
            }
            return HTTPResponse(statusCode: 204, body: Data())
        }
        return HTTPResponse(statusCode: 404, body: Data())
    }

    func stream(_ request: HTTPRequest) async throws -> HTTPStreamResponse {
        let index = nextStreamIndex
        nextStreamIndex += 1
        let sessionId = index < streamSessions.count ? streamSessions[index] : streamSessions[streamSessions.count - 1]
        let readyFrame = Data("event: workspace-ready\ndata: {\"sessionId\":\"\(sessionId)\"}\n\n".utf8)
        let commandFrame = Data(
            "event: workspace-command\ndata: {\"command\":{\"commandId\":\"cmd-\(index + 1)\",\"operation\":\"current-location\",\"target\":\"phone\"},\"expiresAt\":1060000}\n\n".utf8
        )
        let (body, continuation) = AsyncThrowingStream.makeStream(of: Data.self, throwing: (any Error).self)
        continuation.yield(readyFrame)
        continuation.yield(commandFrame)
        continuations[index] = continuation
        return HTTPStreamResponse(statusCode: 200, headers: ["content-type": "text/event-stream"], body: body)
    }

    func finishStream(index: Int) {
        continuations.removeValue(forKey: index)?.finish()
    }

    func failStream(index: Int, error: any Error) {
        continuations.removeValue(forKey: index)?.finish(throwing: error)
    }

    func openedStreamCount() -> Int {
        nextStreamIndex
    }

    func recordedAckSessionIDs() -> [String] {
        ackSessionIDs
    }

    func recordedRegisterSessionIDs() -> [String] {
        registerSessionIDs
    }

    func waitForHeldAck() async {
        if heldAckStarted { return }
        await withCheckedContinuation { heldAckStartWaiters.append($0) }
    }

    func releaseHeldAckWith409() {
        heldAckReleaseContinuation?.resume(returning: HTTPResponse(statusCode: 409, body: Data()))
        heldAckReleaseContinuation = nil
    }
}

import XCTest
@testable import JarvisCore

/// Synthetic answers in the shapes `mail-routes.ts` and `mail-sync-routes.ts` send. No Gmail, no network.
final class JarvisMailTests: XCTestCase {
    private static let account = String(repeating: "a", count: 64)
    private static let rev1 = String(repeating: "1", count: 64)
    private static let rev2 = String(repeating: "2", count: 64)
    private static let messageRev = String(repeating: "3", count: 64)

    // MARK: Reads

    func testStatusNeedsNoAccountAndListsCarryTheAccountSearchAndFreshness() async throws {
        let server = MailServer([
            .ok("""
            {"accountId":"\(Self.account)","state":"ready","capabilities":{"read":true,"modify":true,"labels":true,
             "drafts":true,"send":true,"attachments":true,"assist":false},"undoSeconds":10,"syncCursor":"abc"}
            """),
            .ok("""
            {"items":[\(Self.thread(snippet: "Don&#39;t &amp;amp; go", from: #"{"email":"","unknown":true,"name":"root"}"#))],
             "nextCursor":"next","syncCursor":"s1","stale":true,"fetchedAt":"2026-12-28T10:00:00.000Z",
             "source":"mirror","complete":false,"unsupported":["older_than:1y"]}
            """),
        ])
        let client = try jarvisClient(server)
        let status = try await JarvisMailClient.status(client: client)
        XCTAssertEqual(status.state, .ready)
        XCTAssertFalse(status.capabilities.assist)

        let mail = JarvisMailClient(client: client, accountId: try XCTUnwrap(status.accountId))
        let page = try await mail.mirror.threads(JarvisMailThreadsQuery(place: .label("Label_1"), search: "a+b older_than:1y"))
        XCTAssertEqual(page.items.first?.snippet, "Don't &amp; go")
        XCTAssertEqual(page.items.first?.from.isUnknown, true)
        XCTAssertNil(page.items.first?.from.address)
        XCTAssertNotNil(page.items.first?.date)
        XCTAssertTrue(page.stale)
        XCTAssertFalse(page.isExhaustive)
        XCTAssertTrue(page.isPartial)

        let requests = await server.requests
        XCTAssertNil(requests[0].headers["x-jarvis-mail-account"])
        XCTAssertEqual(requests[1].headers["x-jarvis-mail-account"], Self.account)
        XCTAssertEqual(requests[1].url.path, "/api/mail/sync/threads")
        let query = try XCTUnwrap(requests[1].url.query(percentEncoded: true))
        XCTAssertTrue(query.contains("folder=label&labelId=Label_1&q=a%2Bb%20older_than:1y&limit=30"), query)
    }

    func testNextPageAndAttachmentsUseTheirRoutes() async throws {
        let server = MailServer([
            .ok("""
            {"items":[],"nextCursor":null,"syncCursor":"s1","stale":false,"fetchedAt":"2026-12-28T10:00:00Z"}
            """),
            .ok(#"{"id":"0f8fad5b-d9cb-469f-a165-70867728950e","name":"a.txt","mimeType":"text/plain","size":2}"#),
            .ok("hi"),
            .ok("hi"),
        ])
        let mail = try mailClient(server)
        let page = try await mail.home(.unread, cursor: "next", limit: 30)
        XCTAssertFalse(page.isExhaustive)
        let uploaded = try await mail.upload(JarvisMailUpload(name: "a.txt", mimeType: "text/plain", data: Data("hi".utf8)),
                                             key: "0F8FAD5B-D9CB-469F-A165-70867728950E")
        XCTAssertEqual(uploaded.size, 2)
        let direct = try await mail.download(messageId: "m1", attachmentId: "att1")
        let saved = try await mail.mirror.download(messageId: "m1", attachmentId: "att1")
        XCTAssertEqual([direct, saved], [Data("hi".utf8), Data("hi".utf8)])

        let requests = await server.requests
        XCTAssertEqual(requests.map(\.url.path), [
            "/api/mail/home", "/api/mail/attachments", "/api/mail/messages/m1/attachments/att1",
            "/api/mail/sync/messages/m1/attachments/att1",
        ])
        XCTAssertEqual(requests[0].url.query(percentEncoded: true), "filter=unread&cursor=next&limit=30")
        XCTAssertEqual(try json(requests[1]), ["name": "a.txt", "mimeType": "text/plain", "base64": "aGk="] as NSDictionary)
        XCTAssertEqual(requests[2].headers["Accept"], "application/octet-stream")
    }

    func testOpeningIsReadOnlyAndTheFollowUpActionAndUndoUseTheNewRevision() async throws {
        let server = MailServer([
            .ok(Self.detail(revision: Self.rev1)),
            .ok(#"{"results":[{"threadId":"t1","status":"applied"}]}"#),
            // The read applied no new revision, so the next action reads it first.
            .ok(Self.detail(revision: Self.rev2)),
            .ok(#"{"results":[{"threadId":"t1","status":"applied"}]}"#),
            .ok(Self.detail(revision: Self.rev1)),
            .ok(#"{"results":[{"threadId":"t1","status":"conflict","error":"conflict"}]}"#),
        ])
        let mail = try mailClient(server)
        let opened = try await mail.detail(threadId: "t1")
        var requests = await server.requests
        XCTAssertEqual(requests.map(\.method), [.get])

        let read = try await mail.act(
            [JarvisMailActionItem(threadId: "t1", expectedRevision: opened.thread.revision)], .read)
        XCTAssertNil(read.first?.revision)

        let fresh = try await mail.currentRevision(threadId: "t1")
        let archived = try await mail.act([JarvisMailActionItem(threadId: "t1", expectedRevision: fresh)], .archive)
        let undo = try XCTUnwrap(JarvisMailUndo(after: .archive, results: archived))
        let undone = try await mail.undo(undo)
        XCTAssertEqual(undone.map(\.status), [.conflict])
        XCTAssertNil(JarvisMailUndo(after: .archive, results: undone))

        requests = await server.requests
        XCTAssertEqual(requests.map(\.method), [.get, .post, .get, .post, .get, .post])
        XCTAssertEqual(try json(requests[3]),
                       ["action": "archive", "items": [["threadId": "t1", "expectedRevision": Self.rev2]]] as NSDictionary)
        XCTAssertEqual(try json(requests[5]),
                       ["action": "inbox", "items": [["threadId": "t1", "expectedRevision": Self.rev1]]] as NSDictionary)
        let keys = [1, 3, 5].compactMap { requests[$0].headers["Idempotency-Key"] }
        XCTAssertEqual(Set(keys).count, 3)
        XCTAssertTrue(keys.allSatisfy { UUID(uuidString: $0) != nil })
    }

    func testBulkUndoReportsAThreadThatIsGoneAndRestoresTheRest() async throws {
        let server = MailServer([
            .ok(#"{"results":[{"threadId":"t1","status":"applied"},{"threadId":"gone","status":"applied"}]}"#),
        ], byPath: [
            "/api/mail/threads/t1": .ok(Self.detail(revision: Self.rev2)),
            "/api/mail/threads/gone": .status(404, #"{"error":"missing","message":"missing"}"#),
            "/api/mail/actions": .ok(#"{"results":[{"threadId":"t1","status":"applied"}]}"#),
        ])
        let mail = try mailClient(server)
        let trashed = try await mail.act([
            JarvisMailActionItem(threadId: "t1", expectedRevision: Self.rev1),
            JarvisMailActionItem(threadId: "gone", expectedRevision: Self.rev1),
        ], .trash)
        let undone = try await mail.undo(try XCTUnwrap(JarvisMailUndo(after: .trash, results: trashed)))
        XCTAssertEqual(undone.map(\.threadId), ["t1", "gone"])
        XCTAssertEqual(undone.map(\.status), [.applied, .failed])
        XCTAssertEqual(undone.last?.error, "missing")
        let last = await server.requests.last
        XCTAssertEqual(try json(try XCTUnwrap(last))["action"] as? String, "restore")
    }

    // MARK: Failures

    func testServiceFailuresStayTruthful() async throws {
        let server = MailServer([
            .status(403, #"{"error":"reconnect","message":"reconnect"}"#),
            .status(403, #"{"error":"permission","message":"permission"}"#),
            .status(403, #"{"error":"Forbidden"}"#),
            .status(409, #"{"error":"account_changed","message":"account changed"}"#),
            .status(429, #"{"error":"throttled","message":"throttled","retryAfterSeconds":30}"#),
            .status(422, #"{"error":"incomplete_content","message":"incomplete content","retryable":false}"#),
            .failure(.network),
            .status(502, "<html>gateway</html>"),
        ])
        let mail = try mailClient(server)
        func failure(_ work: () async throws -> Void) async -> any Error {
            do { try await work() } catch { return error }
            XCTFail("Expected a failure")
            return CancellationError()
        }
        let read: () async throws -> Void = { _ = try await mail.labels() }
        let archive: () async throws -> Void = {
            _ = try await mail.act([JarvisMailActionItem(threadId: "t1", expectedRevision: Self.rev1)], .archive)
        }
        let reconnect = await failure(read) as? JarvisMailError
        XCTAssertEqual(reconnect?.code, .reconnect)
        let permission = await failure(archive) as? JarvisMailError
        XCTAssertEqual(permission?.code, .permission)
        let owner = await failure(read) as? JarvisClientError
        XCTAssertEqual(owner, .notOwner)
        let changed = await failure(read) as? JarvisMailError
        XCTAssertEqual(changed?.code, .accountChanged)
        let throttled = await failure(read) as? JarvisMailError
        XCTAssertEqual(throttled?.retryAfter, .seconds(30))
        let damaged = await failure(read) as? JarvisMailError
        XCTAssertEqual(damaged?.code, .content)
        let lost = await failure(archive) as? JarvisMailError
        XCTAssertEqual(lost?.outcomeUnknown, true)
        let gateway = await failure(archive) as? JarvisMailError
        XCTAssertEqual(gateway?.code, .unavailable)
        XCTAssertEqual(gateway?.outcomeUnknown, true)
    }

    func testReplySuggestionSaysWhetherTheMessageOrTheRouteIsMissing() async throws {
        let server = MailServer([
            .status(404, #"{"message":"Route POST:/mail/reply-suggestion not found","error":"Not Found","statusCode":404}"#),
            .status(404, #"{"error":"missing","message":"missing"}"#),
            .ok(#"{"text":"Thanks, Tuesday works."}"#),
        ])
        let mail = try mailClient(server)
        var codes: [JarvisMailError.Code] = []
        for _ in 0..<2 {
            do {
                _ = try await mail.replySuggestion(threadId: "t1", messageId: "m1", revision: Self.messageRev,
                                                   key: JarvisMailKey.new())
            } catch let error as JarvisMailError { codes.append(error.code) }
        }
        XCTAssertEqual(codes, [.unavailable, .notFound])
        let text = try await mail.replySuggestion(threadId: "t1", messageId: "m1", revision: Self.messageRev,
                                                  key: JarvisMailKey.new())
        XCTAssertEqual(text, "Thanks, Tuesday works.")
        let last = await server.requests.last
        XCTAssertEqual(try json(try XCTUnwrap(last)),
                       ["threadId": "t1", "messageId": "m1", "expectedRevision": Self.messageRev] as NSDictionary)
    }

    func testMirrorRefusesAnotherAccountAndReportsADeferredReadAgain() async throws {
        let server = MailServer([
            .ok(Self.syncState(account: String(repeating: "b", count: 64))),
            .ok("""
            {"state":\(Self.syncState(account: Self.account)),
             "bodies":{"threadId":"t1","result":"deferred","retryAfterSeconds":20}}
            """),
        ])
        let mail = try mailClient(server)
        do {
            _ = try await mail.mirror.state()
            XCTFail("Expected an account change")
        } catch let error as JarvisMailError {
            XCTAssertEqual(error.code, .accountChanged)
        }
        let bodies = try await mail.mirror.refreshThread("t1")
        XCTAssertEqual(bodies.result, .deferred)
        XCTAssertEqual(bodies.retryAfterSeconds, 20)
        let last = await server.requests.last
        XCTAssertEqual(try json(try XCTUnwrap(last)), ["scope": "bodies", "threadId": "t1"] as NSDictionary)
    }

    // MARK: Drafts and sends

    func testReplyDraftIsPatchedAtItsRevisionAndHTMLCanBeCleared() async throws {
        let server = MailServer([
            .ok(Self.draft(revision: Self.rev1)),
            .ok(Self.draft(revision: Self.rev2)),
        ])
        let mail = try mailClient(server)
        let key = JarvisMailKey.new()
        let draft = try await mail.createDraft(
            JarvisMailDraftCreate(mode: .reply, threadId: "t1", messageId: "m1"), key: key)
        XCTAssertEqual(draft.mailSelection?.messageId, "d-message")
        _ = try await mail.patchDraft(draft.draftId, revision: draft.revision,
                                      JarvisMailDraftPatch(text: "Yes", html: .clear), key: JarvisMailKey.new())
        let requests = await server.requests
        XCTAssertEqual(requests[0].headers["Idempotency-Key"], key)
        XCTAssertEqual(try json(requests[0]), ["mode": "reply", "threadId": "t1", "messageId": "m1"] as NSDictionary)
        XCTAssertEqual(requests[1].method, .patch)
        XCTAssertEqual(requests[1].headers["If-Match"], "\"\(Self.rev1)\"")
        XCTAssertEqual(try json(requests[1]), ["text": "Yes", "html": NSNull()] as NSDictionary)
    }

    func testALostSendAnswerIsSettledByTheSameKeyWithoutASecondSend() async throws {
        let server = MailServer([.failure(.timedOut), .receipt("queued")])
        let store = MemorySends()
        let sends = JarvisMailSendCoordinator(mail: try mailClient(server), store: store)
        let outcome = try await sends.send(draftId: "d1", revision: Self.rev1)
        guard case .recorded(let receipt) = outcome else { return XCTFail("\(outcome)") }
        XCTAssertEqual(receipt.status, .queued)
        XCTAssertTrue(store.load().isEmpty)

        let requests = await server.requests
        XCTAssertEqual(requests.map(\.method), [.post, .get])
        XCTAssertEqual(requests[0].url.path, "/api/mail/drafts/d1/send")
        XCTAssertEqual(requests[0].headers["If-Match"], "\"\(Self.rev1)\"")
        let key = try XCTUnwrap(requests[0].headers["Idempotency-Key"])
        XCTAssertEqual(requests[1].url.path, "/api/mail/sends/by-key/\(key)")
    }

    func testARestartedPendingSendIsOnlyLookedUpUntilDanRetriesWithTheSameKey() async throws {
        let server = MailServer([
            .status(503, #"{"error":"uncertain","message":"Outcome unknown.","outcomeUnknown":true}"#),
            .failure(.network),
            .status(404, #"{"error":"missing","message":"missing"}"#),
            .status(404, #"{"error":"missing","message":"missing"}"#),
            .receipt("queued"),
        ])
        let store = MemorySends()
        let first = JarvisMailSendCoordinator(mail: try mailClient(server), store: store)
        let lost = try await first.send(draftId: "d1", revision: Self.rev1)
        guard case .unconfirmed(let pending) = lost else { return XCTFail("\(lost)") }

        let restarted = JarvisMailSendCoordinator(mail: try mailClient(server), store: store)
        let recovered = await restarted.recover()
        XCTAssertEqual(recovered, [.notRecorded(pending)])
        var requests = await server.requests
        XCTAssertEqual(requests.map(\.method), [.post, .get, .get])

        let retried = try await restarted.retry(key: pending.key)
        guard case .recorded = retried else { return XCTFail("\(retried)") }
        requests = await server.requests
        XCTAssertEqual(requests.map(\.method), [.post, .get, .get, .get, .post])
        XCTAssertEqual(requests.last?.headers["Idempotency-Key"], pending.key)
        XCTAssertTrue(store.load().isEmpty)
    }

    func testARefusedSendKeepsNothingPendingAndALostUndoReadsTheReceipt() async throws {
        let server = MailServer([
            .status(409, #"{"error":"recipient_review","message":"recipient review"}"#),
            .failure(.network),
            .receipt("sending"),
        ])
        let store = MemorySends()
        let sends = JarvisMailSendCoordinator(mail: try mailClient(server), store: store)
        do {
            _ = try await sends.send(draftId: "d1", revision: Self.rev1)
            XCTFail("Expected a refusal")
        } catch let error as JarvisMailError {
            XCTAssertEqual(error.reason, "recipient_review")
        }
        XCTAssertTrue(store.load().isEmpty)

        let sendId = "0f8fad5b-d9cb-469f-a165-70867728950e"
        let receipt = try await sends.cancel(sendId: sendId)
        XCTAssertEqual(receipt.status, .sending)
        let requests = await server.requests
        XCTAssertEqual(requests[1].url.path, "/api/mail/sends/\(sendId)/cancel")
        XCTAssertEqual(requests[2].method, .get)
        XCTAssertEqual(requests[2].url.path, "/api/mail/sends/\(sendId)")
    }

    // MARK: Fixtures

    private func jarvisClient(_ server: MailServer) throws -> JarvisClient {
        try JarvisClient(
            configuration: JarvisClientConfiguration(baseURL: URL(string: "https://jarvis.invalid/api")!,
                                                     retryPolicy: RetryPolicy(maximumRetries: 0)),
            transport: server, tokenStore: MailTokenStore(), accessTokenProvider: MailTokenProvider())
    }

    private func mailClient(_ server: MailServer) throws -> JarvisMailClient {
        JarvisMailClient(client: try jarvisClient(server), accountId: Self.account)
    }

    private func json(_ request: HTTPRequest) throws -> NSDictionary {
        try XCTUnwrap(JSONSerialization.jsonObject(with: try XCTUnwrap(request.body)) as? NSDictionary)
    }

    private static func thread(revision: String = rev1, snippet: String = "Hi",
                               from: String = #"{"email":"ann@example.com"}"#) -> String {
        """
        {"threadId":"t1","messageId":"m1","revision":"\(revision)","subject":"Lunch","from":\(from),
         "at":"2026-12-28T09:00:00.000Z","labelIds":["INBOX","UNREAD"],"unread":true,"starred":false,
         "important":false,"snippet":"\(snippet)","hasAttachments":false,"count":1}
        """
    }

    private static func detail(revision: String) -> String {
        """
        {"thread":\(thread(revision: revision)),"messages":[{"threadId":"t1","messageId":"m1",
         "revision":"\(messageRev)","subject":"Lunch","from":{"email":"ann@example.com"},
         "at":"2026-12-28T09:00:00.000Z","labelIds":["INBOX","UNREAD"],"to":[{"email":"dan@example.com"}],"cc":[],
         "replyTo":[],"text":"Lunch?","attachments":[]}]}
        """
    }

    private static func draft(revision: String) -> String {
        """
        {"mode":"reply","threadId":"t1","messageId":"m1","draftId":"d1","revision":"\(revision)",
         "to":[{"email":"ann@example.com"}],"cc":[],"bcc":[],"subject":"Re: Lunch","text":"","attachments":[],
         "mailSelection":{"accountId":"\(account)","threadId":"t1","messageId":"d-message","revision":"\(messageRev)"}}
        """
    }

    private static func syncState(account: String) -> String {
        """
        {"accountId":"\(account)","phase":"idle","recentReady":true,"historyComplete":true,
         "counts":{"threads":1,"messages":1,"bodiesPending":0,"bodiesUnavailable":0,"files":0},"syncCursor":"c1",
         "lastSyncedAt":"2026-12-28T09:00:00.000Z","nextAttemptAt":null,
         "notifications":{"state":"off","expiresAt":null},"error":null}
        """
    }
}

private enum MailReply: Sendable {
    case ok(String)
    case status(Int, String)
    case failure(HTTPTransportFailure)
    /// A receipt echoing the request's send key, from the `Idempotency-Key` header or the path.
    case receipt(String)
}

/// Answers in order; `byPath` answers requests whose order is not fixed.
private actor MailServer: HTTPTransport {
    private var replies: [MailReply]
    private let byPath: [String: MailReply]
    private(set) var requests: [HTTPRequest] = []

    init(_ replies: [MailReply], byPath: [String: MailReply] = [:]) {
        self.replies = replies
        self.byPath = byPath
    }

    func send(_ request: HTTPRequest) async throws -> HTTPResponse {
        requests.append(request)
        let reply: MailReply
        if !replies.isEmpty { reply = replies.removeFirst() }
        else if let fixed = byPath[request.url.path] { reply = fixed }
        else { XCTFail("Unexpected \(request.url.path)"); throw HTTPTransportFailure.network }
        switch reply {
        case .ok(let body): return HTTPResponse(statusCode: 200, body: Data(body.utf8))
        case .status(let status, let body): return HTTPResponse(statusCode: status, body: Data(body.utf8))
        case .failure(let failure): throw failure
        case .receipt(let status):
            let key = request.headers["Idempotency-Key"]
                ?? requests.compactMap { $0.headers["Idempotency-Key"] }.last { request.url.path.hasSuffix($0) }
            let sendId = request.url.path.contains("/sends/") && !request.url.path.contains("/by-key/")
                ? request.url.pathComponents[request.url.pathComponents.count - 1]
                : key ?? ""
            return HTTPResponse(statusCode: 200, body: Data("""
            {"sendId":"\(sendId)","status":"\(status)","cancelUntil":"2026-12-28T09:00:10.000Z"}
            """.utf8))
        }
    }
}

private final class MemorySends: JarvisMailPendingSendStore, @unchecked Sendable {
    private let lock = NSLock()
    private var sends: [JarvisMailPendingSend] = []

    func load() -> [JarvisMailPendingSend] { lock.withLock { sends } }
    func save(_ sends: [JarvisMailPendingSend]) { lock.withLock { self.sends = sends } }
}

private struct MailTokenStore: TokenStore {
    func read() async throws -> String? { "js.fixture" }
    func write(_ token: String) async throws {}
    func delete() async throws {}
}

private struct MailTokenProvider: AccessTokenProvider {
    func currentToken(for request: HTTPRequest) async throws -> String { "js.fixture" }
    func requestSignIn() async {}
}

import Foundation
import XCTest
@testable import JarvisCore

/// Fixtures follow the service's `recoverable-chat.ts` (#2913): a saved reply that does not fit the stream keeps its
/// id and words, carries `detailOmitted: true`, and History holds its blocks and native results.
@MainActor
final class ChatReplyDetailRecoveryTests: XCTestCase {
    private let turnCall = "POST /api/conversation/sessions/12/turns"
    private let eventsCall = "GET /api/conversation/sessions/12/turns/430/events"
    private let readCall = "GET /api/conversation/history before=432&limit=1&sessionId=12"

    func testAReplyWithoutDetailIsReadByItsIdWhenALaterStepFails() async throws {
        let server = DetailServer(turn: userFrame + frame("continued", omitted("431")) + failureFrame)
        let chat = try client(server)
        let recovery = ChatReplyDetailRecovery()

        await assertLaterStepFails(chat, recovery)
        var restored: [ChatHistoryMessage] = []
        await recovery.restore(read: { try await chat.storedMessage(id: $0, sessionId: $1) }) { restored.append($0) }

        XCTAssertEqual(restored.map(\.id), ["431"])
        XCTAssertEqual(restored.first?.blocks.count, 1)
        XCTAssertEqual(restored.first?.nativeResults.count, 1)
        let calls = await server.calls
        XCTAssertEqual(calls, [turnCall, readCall])
        XCTAssertFalse(recovery.isWaiting)
    }

    func testAReattachedTurnReadsTheReplyOnceAndNeverSendsAgain() async throws {
        let server = DetailServer(
            turn: userFrame + frame("continued", omitted("431")),
            replay: userFrame + frame("continued", omitted("431")) + failureFrame
        )
        let chat = try client(server)
        let recovery = ChatReplyDetailRecovery()

        await assertLaterStepFails(chat, recovery)
        await recovery.restore(read: { try await chat.storedMessage(id: $0, sessionId: $1) }) { _ in }
        await recovery.restore(read: { try await chat.storedMessage(id: $0, sessionId: $1) }) { _ in }

        let calls = await server.calls
        XCTAssertEqual(calls, [turnCall, eventsCall, readCall])
    }

    func testAHistoryPageThatShowsTheReplyLeavesNothingToRead() async throws {
        let server = DetailServer(turn: userFrame + frame("done", omitted("431")))
        let chat = try client(server)
        let recovery = ChatReplyDetailRecovery()
        for try await event in try await chat.sendTurn(sessionId: "12", text: "Hi") {
            if case .done(let reply) = event { XCTAssertTrue(recovery.admits(reply, isShown: false)) }
        }
        XCTAssertTrue(recovery.isWaiting)

        for row in try await chat.history().messages {
            recovery.showed(sessionID: row.sessionId, messageID: row.id)
        }
        await recovery.restore(read: { _, _ in XCTFail("Already shown"); return nil }) { _ in XCTFail("Already shown") }

        XCTAssertFalse(recovery.isWaiting)
    }

    func testAReattachedReplayNeverReplacesTheRowHistoryLoaded() async throws {
        let server = DetailServer(turn: "", replay: userFrame + frame("continued", omitted("431")) + failureFrame)
        let chat = try client(server)
        let recovery = ChatReplyDetailRecovery()
        recovery.showed(sessionID: "12", messageID: "431")

        do {
            for try await event in try await chat.reattachTurn(sessionId: "12", messageId: "430") {
                if case .continued(let reply) = event { XCTAssertFalse(recovery.admits(reply, isShown: true)) }
            }
            XCTFail("Expected the later step to fail")
        } catch {}
        await recovery.restore(read: { _, _ in XCTFail("Already complete"); return nil }) { _ in XCTFail("Kept") }

        let calls = await server.calls
        XCTAssertEqual(calls, [eventsCall])
    }

    func testOnlyACopyForARowWithoutItsDetailIsAdmitted() throws {
        let recovery = ChatReplyDetailRecovery()

        XCTAssertTrue(recovery.admits(try message(stored: false), isShown: false))
        XCTAssertTrue(recovery.admits(try message(stored: false), isShown: true))
        XCTAssertTrue(recovery.admits(try message(stored: true), isShown: true))
        XCTAssertFalse(recovery.isWaiting)
        XCTAssertFalse(recovery.admits(try message(stored: false), isShown: true))
        XCTAssertFalse(recovery.admits(try message(stored: true), isShown: true))
        XCTAssertFalse(recovery.isWaiting)

        // The same id in another conversation is another reply, and a row the transcript dropped is read again.
        recovery.showed(sessionID: "13", messageID: "900")
        XCTAssertTrue(recovery.admits(try message(id: "900", stored: false), isShown: true))
        XCTAssertTrue(recovery.admits(try message(stored: false), isShown: false))
        XCTAssertTrue(recovery.isWaiting)
    }

    func testShortHistoryPagesAreFollowedByTheirCursor() async throws {
        let row = try storedReply()
        var cursors: [String?] = []

        let outcome = try await ChatHistoryPagingState.loadReplyTarget(
            targetMessageID: "431", existingServerIDs: [], initialPaging: ChatHistoryPagingState(),
            fetchPage: { _, before in
                cursors.append(before)
                switch before {
                case nil: return ChatHistoryPage(messages: [], nextCursor: "433")
                case "433": return ChatHistoryPage(messages: [], nextCursor: "432")
                default: return ChatHistoryPage(messages: [row], nextCursor: nil)
                }
            },
            applyPage: { _, _, _, _ in true }
        )

        XCTAssertEqual(outcome, .found)
        XCTAssertEqual(cursors, [nil, "433", "432"])
    }

    func testAFailedReadWaitsForTheNextTurnAndAMissingReplyIsLetGo() async throws {
        let server = DetailServer(turn: "")
        let chat = try client(server)
        let recovery = ChatReplyDetailRecovery()
        _ = recovery.admits(try message(stored: false), isShown: false)
        var restored: [String] = []

        await server.setOffline(true)
        await recovery.restore(read: { try await chat.storedMessage(id: $0, sessionId: $1) }) { restored.append($0.id) }
        XCTAssertEqual(restored, [])
        XCTAssertTrue(recovery.isWaiting)
        await server.setOffline(false)
        await recovery.restore(read: { try await chat.storedMessage(id: $0, sessionId: $1) }) { restored.append($0.id) }
        XCTAssertEqual(restored, ["431"])
        XCTAssertFalse(recovery.admits(try message(stored: false), isShown: true))

        _ = recovery.admits(try message(id: "900", stored: false), isShown: false)
        await recovery.restore(read: { try await chat.storedMessage(id: $0, sessionId: $1) }) { restored.append($0.id) }
        XCTAssertEqual(restored, ["431"])
        XCTAssertFalse(recovery.isWaiting)
    }

    func testAReplyBeingReadIsNotReadAgain() async throws {
        let recovery = ChatReplyDetailRecovery()
        _ = recovery.admits(try message(stored: false), isShown: false)
        let (gate, open) = AsyncStream<Void>.makeStream()
        var reads = 0
        let first = Task {
            await recovery.restore(read: { _, _ in
                reads += 1
                for await _ in gate { break }
                return nil
            }) { _ in }
        }
        while reads == 0 { await Task.yield() }

        await recovery.restore(read: { _, _ in reads += 1; return nil }) { _ in }
        open.yield()
        await first.value

        XCTAssertEqual(reads, 1)
    }

    func testNothingReadForAnAccountThatLeftIsShown() async throws {
        let recovery = ChatReplyDetailRecovery()
        _ = recovery.admits(try message(stored: false), isShown: false)
        let stored = try storedReply()

        await recovery.restore(read: { _, _ in
            recovery.reset()
            return stored
        }) { _ in XCTFail("The account left") }

        XCTAssertFalse(recovery.isWaiting)
    }

    func testAnOldLoginsFailedReadNeverTakesTheNextLoginsReply() async throws {
        let recovery = ChatReplyDetailRecovery()
        let second = try message(id: "432", stored: false)
        let stored = try storedReply(id: "432")
        _ = recovery.admits(try message(stored: false), isShown: false)
        _ = recovery.admits(second, isShown: false)
        var oldReads: [String] = []

        await recovery.restore(read: { messageID, _ in
            oldReads.append(messageID)
            guard messageID == "431" else { return stored }
            recovery.reset()
            _ = recovery.admits(second, isShown: false)
            throw HTTPTransportFailure.network
        }) { _ in XCTFail("The account left") }
        var restored: [String] = []
        await recovery.restore(read: { _, _ in stored }) { restored.append($0.id) }

        XCTAssertEqual(oldReads, ["431"])
        XCTAssertEqual(restored, ["432"])
        XCTAssertFalse(recovery.isWaiting)
    }

    private func assertLaterStepFails(_ chat: JarvisChatClient, _ recovery: ChatReplyDetailRecovery) async {
        var replies = 0
        do {
            for try await event in try await chat.sendTurn(sessionId: "12", text: "Hi") {
                if case .continued(let reply) = event {
                    XCTAssertTrue(reply.detailOmitted)
                    XCTAssertEqual(reply.text, "Here is the week.")
                    _ = recovery.admits(reply, isShown: false)
                    replies += 1
                }
            }
            XCTFail("Expected the later step to fail")
        } catch {
            XCTAssertEqual(
                error as? JarvisChatClientError, .serverEvent(code: nil, message: "The next step failed.")
            )
        }
        XCTAssertEqual(replies, 1)
    }

    private func client(_ server: DetailServer) throws -> JarvisChatClient {
        try JarvisChatClient(client: JarvisClient(
            configuration: JarvisClientConfiguration(baseURL: URL(string: "https://api.example.invalid/api")!),
            transport: server,
            tokenStore: DetailTokenStore(),
            accessTokenProvider: DetailTokenProvider()
        ), clock: DetailClock())
    }

    private var userFrame: String {
        frame("user", #"{"id":"430","sessionId":"12","role":"dan","text":"Hi","model":null,"at":"2026-12-28T10:00:00Z"}"#)
    }

    private var failureFrame: String { frame("error", #"{"error":"The next step failed."}"#) }

    private func frame(_ name: String, _ data: String) -> String {
        "event: \(name)\ndata: \(data)\n\n"
    }

    private func omitted(_ id: String) -> String {
        #"{"id":"\#(id)","sessionId":"12","role":"jarvis","text":"Here is the week.","model":null,"at":"2026-12-28T10:00:01Z","detailOmitted":true}"#
    }

    private func message(id: String = "431", stored: Bool) throws -> ChatMessage {
        let json = stored ? DetailServer.storedRow : omitted(id)
        return try JSONDecoder().decode(ChatMessage.self, from: Data(json.utf8))
    }

    private func storedReply(id: String = "431") throws -> ChatHistoryMessage {
        let row = DetailServer.storedRow.replacingOccurrences(of: #""id":"431""#, with: #""id":"\#(id)""#)
        return try JSONDecoder().decode(ChatHistoryMessage.self, from: Data(row.utf8))
    }
}

/// Streams `turn` for the `POST` (ending it unfinished when there is a `replay` to reattach to) and serves History.
private actor DetailServer: HTTPTransport {
    static let storedRow = """
    {"id":"431","sessionId":"12","channel":"chat","language":"en","role":"jarvis","text":"Here is the week.",\
    "model":null,"interrupted":false,"voiceMinutes":null,"at":"2026-12-28T10:00:01Z","toolCalls":[],"attachments":[],\
    "blocks":[{"version":1,"id":"00000000-0000-4000-8000-000000000001","type":"view","title":"Week","summary":"Week",\
    "source":{"label":"Jarvis","issuedAt":"2026-12-28T10:00:00Z"},"data":{"view":{"version":1,"renderer":"table",\
    "title":"Week","source":{"id":"now","status":"complete"},"data":{"columns":["Day"],"rows":[["Monday"]]}}}}],\
    "nativeResults":[{"version":1,"blockId":"00000000-0000-4000-8000-000000000001","kind":"calendar",\
    "events":[{"eventId":"run","calendarId":"primary","readOnly":true}]}]}
    """

    private let turn: String
    private let replay: String?
    private var isOffline = false
    private(set) var calls: [String] = []

    init(turn: String, replay: String? = nil) {
        self.turn = turn
        self.replay = replay
    }

    func setOffline(_ offline: Bool) { isOffline = offline }

    func send(_ request: HTTPRequest) async throws -> HTTPResponse {
        let items = URLComponents(url: request.url, resolvingAgainstBaseURL: false)?.queryItems ?? []
        let query = items.sorted { $0.name < $1.name }.map { "\($0.name)=\($0.value ?? "")" }.joined(separator: "&")
        calls.append("\(request.method.rawValue) \(request.url.path) \(query)")
        if isOffline { throw HTTPTransportFailure.network }
        // History returns the newest rows below `before`; the reply is the only Jarvis row here.
        let before = items.first { $0.name == "before" }?.value.flatMap(Int.init) ?? .max
        let rows = before > 431 ? Self.storedRow : ""
        return HTTPResponse(statusCode: 200, body: Data(#"{"messages":[\#(rows)],"nextCursor":null}"#.utf8))
    }

    func stream(_ request: HTTPRequest) async throws -> HTTPStreamResponse {
        calls.append("\(request.method.rawValue) \(request.url.path)")
        let text = request.method == .post ? turn : replay ?? ""
        let body = AsyncThrowingStream<Data, any Error> { continuation in
            continuation.yield(Data(text.utf8))
            continuation.finish()
        }
        return HTTPStreamResponse(statusCode: 200, headers: ["content-type": "text/event-stream"], body: body)
    }
}

private actor DetailClock: ChatClock {
    private var elapsed: Duration = .zero

    func now() -> Duration { elapsed }
    func sleep(for duration: Duration) throws { elapsed += duration }
}

private struct DetailTokenStore: TokenStore {
    func read() async throws -> String? { "session.fixture.token" }
    func write(_ token: String) async throws {}
    func delete() async throws {}
}

private struct DetailTokenProvider: AccessTokenProvider {
    func currentToken(for request: HTTPRequest) async throws -> String { "entra.fixture.token" }
    func requestSignIn() async {}
}

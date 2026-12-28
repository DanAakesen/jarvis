import Foundation
import XCTest
@testable import JarvisCore

final class ChatStreamLimitTests: XCTestCase {
    func testASavedReplyIsNotFailedBecauseItsDoneFrameTakesTheStreamPastOneMebibyte() async throws {
        // The server stops progress frames at 1 MiB but always sends `done`, so this is a stream it accepted and saved.
        let text = String(repeating: "a", count: 600_000)
        let body = frame("user", message(id: "430", role: "dan", text: "Hi"))
            + frame("delta", #"{"text":"\#(text)"}"#)
            + frame("done", message(id: "431", role: "jarvis", text: text))

        let events = try await receive(Data(body.utf8))

        let saved = events.compactMap { event -> ChatMessage? in
            if case .done(let message) = event { return message }
            return nil
        }
        XCTAssertEqual(saved.first?.text.count, text.count)
    }

    func testAStreamFarPastWhatTheServerEverSendsIsStillRefused() async throws {
        let delta = frame("delta", #"{"text":"\#(String(repeating: "a", count: 900_000))"}"#)
        let body = frame("user", message(id: "430", role: "dan", text: "Hi")) + String(repeating: delta, count: 19)
        let transport = DroppedStreamTransport(posted: transportChunks(Data(body.utf8)))

        do {
            _ = try await collect(transport)
            XCTFail("Expected the stream to be refused")
        } catch {
            XCTAssertEqual(error as? JarvisChatClientError, .responseTooLarge)
        }
        let calls = await transport.calls
        XCTAssertEqual(calls, ["POST /api/conversation/sessions/12/turns"])
    }

    func testTheLargestStructuredReplyArrivesWholeLive() async throws {
        let reply = try structuredReply()
        XCTAssertGreaterThan(reply.stream.count, 4 * 1024 * 1024)
        let transport = DroppedStreamTransport(posted: transportChunks(reply.stream))

        let events = try await collect(transport)

        try assertWholeReply(events, matches: reply)
        let calls = await transport.calls
        XCTAssertEqual(calls, ["POST /api/conversation/sessions/12/turns"])
    }

    func testAReplyCutInsideACharacterIsReattachedWholeWithoutResending() async throws {
        let reply = try structuredReply()
        var cut = reply.stream.count - reply.done.count / 2
        while reply.stream[cut] & 0xC0 != 0x80 { cut += 1 }
        for failure in [HTTPTransportFailure.network, nil] {
            let transport = DroppedStreamTransport(
                posted: transportChunks(Data(reply.stream.prefix(cut))), failure: failure,
                replayed: transportChunks(reply.stream)
            )

            let events = try await collect(transport)

            XCTAssertEqual(events.filter { $0 == .connectionState(.reconnecting) }.count, 1)
            try assertWholeReply(events.filter {
                if case .connectionState = $0 { return false }
                return true
            }, matches: reply)
            let calls = await transport.calls
            XCTAssertEqual(calls, [
                "POST /api/conversation/sessions/12/turns", "GET /api/conversation/sessions/12/turns/430/events",
            ])
        }
    }

    /// Three-byte characters make a reply far larger in UTF-8 than in the UTF-16 units SQL counts.
    func testAReplyAsLargeAsStorageHoldsIsReadThoughItsViewsExceedTheViewLimit() async throws {
        let reply = try structuredReply(cell: String(repeating: "€", count: 1_990))
        XCTAssertGreaterThan(reply.done.count, 7_000_000)
        XCTAssertLessThan(String(decoding: reply.done, as: UTF8.self).utf16.count, 4 * 1024 * 1024)

        let events = try await collect(DroppedStreamTransport(posted: transportChunks(reply.stream)))

        guard case .done(let saved) = events.last else { return XCTFail("Expected the saved reply") }
        XCTAssertEqual(saved.blocks.count, 8)
        // Over the 256 KiB view limit, so each block shows its text alternative.
        XCTAssertTrue(saved.blocks.allSatisfy { if case .unsupported = $0.content { true } else { false } })
    }

    func testAReplyThatNeverFinishesFailsAfterReattachingWithoutResending() async throws {
        let unfinished = transportChunks(Data((frame("user", message(id: "430", role: "dan", text: "Hi"))
            + "event: done\ndata: {\"id\":\"431\",\"text\":\"half").utf8))
        let transport = DroppedStreamTransport(posted: unfinished, replayed: unfinished)

        do {
            _ = try await collect(transport, maximumReattach: .seconds(6))
            XCTFail("Expected the unfinished reply to fail")
        } catch {
            XCTAssertEqual(error as? JarvisChatClientError, .reattachTimedOut)
        }
        let calls = await transport.calls
        XCTAssertEqual(calls.filter { $0.hasPrefix("POST") }.count, 1)
        XCTAssertGreaterThan(calls.count, 1)
    }

    func testSteeringKeepsTheCompletedReplyAndContinuesStreaming() async throws {
        let body = frame("user", message(id: "430", role: "dan", text: "Check Maps"))
            + frame("continued", message(id: "432", role: "jarvis", text: "First result"))
            + frame("done", message(id: "433", role: "jarvis", text: "Follow-up result"))
        let events = try await receive(Data(body.utf8))
        guard events.count == 3, case .continued(let first) = events[1], case .done(let last) = events[2]
        else { return XCTFail("Expected both replies") }
        XCTAssertEqual(first.text, "First result")
        XCTAssertEqual(last.text, "Follow-up result")
    }

    func testAReplacedAttemptCanStillDeliverTheFollowUpReply() async throws {
        let body = frame("user", message(id: "430", role: "dan", text: "Hi"))
            + frame("superseded", #"{"messageId":"430"}"#)
            + frame("done", message(id: "432", role: "jarvis", text: "Follow-up answer"))
            + frame("error", #"{"error":"A late error is not the reply's outcome."}"#)

        let events = try await receive(Data(body.utf8))

        XCTAssertEqual(events.count, 3)
        XCTAssertTrue(events.contains(.superseded(messageID: "430")))
        guard case .done(let reply) = events.last else { return XCTFail("Expected a saved reply") }
        XCTAssertEqual(reply.text, "Follow-up answer")
    }

    func testReturningToChatDiscoversAndReplaysTheAcceptedReplyWithoutResubmitting() async throws {
        let request = frame("user", message(id: "430", role: "dan", text: "Hi"))
        let reply = frame("done", message(id: "431", role: "jarvis", text: "Hello"))
        let transport = ResumeTransport(replay: Data((request + reply).utf8))
        let client = try JarvisChatClient(client: JarvisClient(
            configuration: JarvisClientConfiguration(baseURL: URL(string: "https://api.example.invalid/api")!),
            transport: transport,
            tokenStore: FixtureTokenStore(),
            accessTokenProvider: FixtureTokenProvider()
        ))
        let active = try await client.listActiveTurns()
        let turn = try XCTUnwrap(ActiveChatTurnSelection.select(turns: active, forSessionID: "12"))
        var replyIDs: [String] = []
        for try await event in try await client.reattachTurn(sessionId: turn.sessionId, messageId: turn.messageId) {
            if case .done(let saved) = event { replyIDs.append(saved.id) }
        }
        XCTAssertEqual(replyIDs, ["431"])
        let calls = await transport.calls
        XCTAssertEqual(calls, ["GET /api/conversation/turns/active", "GET /api/conversation/sessions/12/turns/430/events"])
    }

    func testReattachReplaysOffscreenToolProgressAndFinalReplyAfterDisconnectWithoutResending() async throws {
        let userFrame = frame("user", message(id: "430", role: "dan", text: "Check status"))
        let toolStartFrame = frame(
            "tool_activity",
            #"{"type":"tool-call-started","source":"chat","activityId":"00000000-0000-4000-8000-000000000001","messageId":"430","toolName":"synthetic_check"}"#
        )
        let toolDoneFrame = frame(
            "tool_activity",
            #"{"type":"tool-call-finished","source":"chat","activityId":"00000000-0000-4000-8000-000000000001","messageId":"430","toolName":"synthetic_check","outcome":"ok"}"#
        )
        let doneFrame = frame("done", message(id: "431", role: "jarvis", text: "Finished offscreen"))
        let transport = OffscreenToolTransport(
            initialFrames: [Data(userFrame.utf8), Data(toolStartFrame.utf8)],
            offscreenFrames: [Data(toolDoneFrame.utf8), Data(doneFrame.utf8)]
        )
        let client = try JarvisChatClient(client: JarvisClient(
            configuration: JarvisClientConfiguration(baseURL: URL(string: "https://api.example.invalid/api")!),
            transport: transport,
            tokenStore: FixtureTokenStore(),
            accessTokenProvider: FixtureTokenProvider()
        ))

        // First observation disconnects right after user acknowledgement and tool start (simulating background).
        let stream = try await client.sendTurn(sessionId: "12", text: "Check status")
        var observedInitial: [ChatEvent] = []
        for try await event in stream {
            observedInitial.append(event)
            if case .toolActivity = event { break }
        }
        XCTAssertEqual(observedInitial.count, 2)

        // Server progresses offscreen while no client stream is connected.
        await transport.completeOffscreen()

        // Client returns and reattaches by turn ID; POST /turns is never retried.
        var replayedTools: [ChatToolActivity] = []
        var finalReply: ChatMessage?
        for try await event in try await client.reattachTurn(sessionId: "12", messageId: "430") {
            switch event {
            case .toolActivity(let tool): replayedTools.append(tool)
            case .done(let reply): finalReply = reply
            default: break
            }
        }
        XCTAssertEqual(replayedTools.last?.outcome, .ok)
        XCTAssertEqual(finalReply?.text, "Finished offscreen")
        let calls = await transport.calls
        XCTAssertEqual(calls.filter { $0 == "POST /api/conversation/sessions/12/turns" }.count, 1)
        XCTAssertTrue(calls.contains("GET /api/conversation/sessions/12/turns/430/events"))
    }

    func testReattachTurn404WithServerErrorBodyMapsToTurnNotFound() async throws {
        let transport = EvictedTurnTransport()
        let client = try JarvisChatClient(client: JarvisClient(
            configuration: JarvisClientConfiguration(baseURL: URL(string: "https://api.example.invalid/api")!),
            transport: transport,
            tokenStore: FixtureTokenStore(),
            accessTokenProvider: FixtureTokenProvider()
        ))

        do {
            _ = try await client.reattachTurn(sessionId: "12", messageId: "430")
            XCTFail("Expected GET /events 404 reattach error to throw JarvisChatClientError.turnNotFound")
        } catch let error as JarvisChatClientError {
            XCTAssertEqual(error, .turnNotFound)
        }
        let calls = await transport.calls
        XCTAssertEqual(calls, ["GET /api/conversation/sessions/12/turns/430/events"])
    }

    private func receive(_ body: Data) async throws -> [ChatEvent] {
        let client = try JarvisClient(
            configuration: JarvisClientConfiguration(baseURL: URL(string: "https://api.example.invalid/api")!),
            transport: OneResponseTransport(body),
            tokenStore: FixtureTokenStore(),
            accessTokenProvider: FixtureTokenProvider()
        )
        var events: [ChatEvent] = []
        for try await event in try await JarvisChatClient(client: client).sendTurn(sessionId: "12", text: "Hi") {
            events.append(event)
        }
        return events
    }

    private func collect(
        _ transport: DroppedStreamTransport, maximumReattach: Duration = .seconds(60)
    ) async throws -> [ChatEvent] {
        let client = try JarvisChatClient(
            client: JarvisClient(
                configuration: JarvisClientConfiguration(baseURL: URL(string: "https://api.example.invalid/api")!),
                transport: transport,
                tokenStore: FixtureTokenStore(),
                accessTokenProvider: FixtureTokenProvider()
            ),
            reattachPolicy: ReattachPolicy(maximumDuration: maximumReattach),
            clock: SteppingClock()
        )
        var events: [ChatEvent] = []
        for try await event in try await client.sendTurn(sessionId: "12", text: "Show everything") {
            events.append(event)
        }
        return events
    }

    /// A saved reply at the contract's limits: eight table windows of 128 rows and eight calendar results of 50 events.
    private func structuredReply(cell: String = "æøå 🌱 \"\\ " + String(repeating: "€", count: 640)) throws -> StructuredReply {
        let at = "2026-12-28T10:00:00.000Z"
        let ids = (1...8).map { "00000000-0000-4000-8000-00000000000\($0)" }
        let rows = (0..<128).map { ["\($0) \(cell)"] }
        let blocks = ids.map { id -> [String: Any] in
            ["version": 1, "id": id, "type": "view", "windowId": "large", "title": "Large", "summary": "Large",
             "source": ["label": "Jarvis", "issuedAt": at],
             "data": ["view": ["version": 1, "renderer": "table", "title": "Large",
                               "source": ["id": "now", "status": "complete"],
                               "data": ["columns": ["Value"], "rows": rows]]]]
        }
        let events = (0..<50).map { index -> [String: Any] in
            let eventId = String(index) + String(repeating: "e", count: 1_024 - String(index).count)
            return ["eventId": eventId, "calendarId": String(repeating: "c", count: 512), "readOnly": true,
                    "title": String(repeating: "€", count: 200), "location": String(repeating: "ø", count: 200),
                    "allDay": false, "start": at, "end": at]
        }
        let results = ids.map { id -> [String: Any] in
            ["version": 1, "blockId": id, "kind": "calendar-schedule", "timeZone": "Europe/Copenhagen", "complete": true,
             "range": ["start": at, "end": "2026-12-29T10:00:00.000Z"], "events": events]
        }
        let words = String(repeating: "ø", count: 10_000)
        let text = String(repeating: words, count: 45)
        let saved: [String: Any] = [
            "id": "431", "sessionId": "12", "role": "jarvis", "text": text, "model": NSNull(), "at": at,
            "replyToTurnId": "430", "blocks": blocks, "nativeResults": results,
        ]
        let done = Data(frame("done", String(decoding: try JSONSerialization.data(withJSONObject: saved), as: UTF8.self)).utf8)
        let progress = frame("user", message(id: "430", role: "dan", text: "Show everything"))
            + String(repeating: frame("delta", #"{"text":"\#(words)"}"#), count: 45)
        return StructuredReply(stream: Data(progress.utf8) + done, done: done, text: text, blockIds: ids, rows: rows)
    }

    private func assertWholeReply(_ events: [ChatEvent], matches reply: StructuredReply) throws {
        XCTAssertEqual(events.count, 47)
        guard case .user = events.first, case .done(let saved) = events.last else {
            return XCTFail("Expected one request and one saved reply")
        }
        XCTAssertEqual(saved.text, reply.text)
        XCTAssertEqual(saved.blocks.map(\.id), reply.blockIds)
        for block in saved.blocks {
            guard case .view(.table(let table)) = block.content else { return XCTFail("Expected a whole table") }
            XCTAssertEqual(table.data.rows, reply.rows.map { $0.map(JSONValue.string) })
        }
        XCTAssertEqual(saved.nativeResults.map(\.blockId), reply.blockIds)
        for result in saved.nativeResults {
            guard case .calendarSchedule(let schedule) = result.payload else { return XCTFail("Expected a schedule") }
            XCTAssertEqual(schedule.events.count, 50)
        }
    }

    /// Chunks a stream as `URLSessionTransport` does, at each line end or 16 KiB, which splits characters.
    private func transportChunks(_ stream: Data) -> [Data] {
        var chunks: [Data] = []
        var chunk: [UInt8] = []
        for byte in stream {
            chunk.append(byte)
            if byte == 0x0A || chunk.count == 16_384 {
                chunks.append(Data(chunk))
                chunk.removeAll(keepingCapacity: true)
            }
        }
        if !chunk.isEmpty { chunks.append(Data(chunk)) }
        return chunks
    }

    private func frame(_ name: String, _ data: String) -> String {
        "event: \(name)\ndata: \(data)\n\n"
    }

    private func message(id: String, role: String, text: String) -> String {
        #"{"id":"\#(id)","sessionId":"12","role":"\#(role)","text":"\#(text)","model":null,"at":"2026-11-22T09:00:00Z"}"#
    }
}

private struct StructuredReply {
    let stream: Data
    let done: Data
    let text: String
    let blockIds: [String]
    let rows: [[String]]
}

/// The `POST` delivers `posted` and then ends, cleanly or with `failure`; reattaching delivers `replayed`.
private actor DroppedStreamTransport: HTTPTransport {
    private let posted: [Data]
    private let failure: HTTPTransportFailure?
    private let replayed: [Data]
    private(set) var calls: [String] = []

    init(posted: [Data], failure: HTTPTransportFailure? = nil, replayed: [Data] = []) {
        self.posted = posted
        self.failure = failure
        self.replayed = replayed
    }

    func send(_ request: HTTPRequest) async throws -> HTTPResponse {
        throw HTTPTransportFailure.network
    }

    func stream(_ request: HTTPRequest) async throws -> HTTPStreamResponse {
        calls.append("\(request.method.rawValue) \(request.url.path)")
        let initial = request.method == .post
        let chunks = initial ? posted : replayed
        let end = initial ? failure : nil
        let body = AsyncThrowingStream<Data, any Error> { continuation in
            for chunk in chunks { continuation.yield(chunk) }
            continuation.finish(throwing: end)
        }
        return HTTPStreamResponse(statusCode: 200, headers: ["content-type": "text/event-stream"], body: body)
    }
}

private actor SteppingClock: ChatClock {
    private var elapsed: Duration = .zero

    func now() -> Duration { elapsed }
    func sleep(for duration: Duration) throws { elapsed += duration }
}

/// Answers every request with the same stream body, delivered as one chunk by the default `stream` implementation.
private actor OneResponseTransport: HTTPTransport {
    private let body: Data

    init(_ body: Data) {
        self.body = body
    }

    func send(_ request: HTTPRequest) async throws -> HTTPResponse {
        HTTPResponse(statusCode: 200, body: body)
    }
}

private actor ResumeTransport: HTTPTransport {
    let replay: Data
    private(set) var calls: [String] = []

    init(replay: Data) { self.replay = replay }

    func send(_ request: HTTPRequest) async throws -> HTTPResponse {
        calls.append("\(request.method.rawValue) \(request.url.path)")
        if request.url.path.hasSuffix("/active") {
            // Existing backends send just the two identifiers.
            return HTTPResponse(statusCode: 200, body: Data(#"{"turns":[{"sessionId":"12","messageId":"430"}]}"#.utf8))
        }
        return HTTPResponse(statusCode: 200, body: replay)
    }
}

private actor OffscreenToolTransport: HTTPTransport {
    private let initialFrames: [Data]
    private let offscreenFrames: [Data]
    private var bufferedFrames: [Data] = []
    private(set) var calls: [String] = []

    init(initialFrames: [Data], offscreenFrames: [Data]) {
        self.initialFrames = initialFrames
        self.offscreenFrames = offscreenFrames
    }

    func completeOffscreen() {
        bufferedFrames.append(contentsOf: offscreenFrames)
    }

    func send(_ request: HTTPRequest) async throws -> HTTPResponse {
        calls.append("\(request.method.rawValue) \(request.url.path)")
        return HTTPResponse(statusCode: 200, body: Data(#"{"turns":[]}"#.utf8))
    }

    func stream(_ request: HTTPRequest) async throws -> HTTPStreamResponse {
        calls.append("\(request.method.rawValue) \(request.url.path)")
        if request.url.path.hasSuffix("/turns") {
            bufferedFrames = initialFrames
            let frames = initialFrames
            let body = AsyncThrowingStream<Data, any Error> { continuation in
                for chunk in frames { continuation.yield(chunk) }
                // Keep stream open until the client detaches mid-tool.
            }
            return HTTPStreamResponse(statusCode: 200, headers: ["content-type": "text/event-stream"], body: body)
        }
        let replay = bufferedFrames
        let body = AsyncThrowingStream<Data, any Error> { continuation in
            for chunk in replay { continuation.yield(chunk) }
            continuation.finish()
        }
        return HTTPStreamResponse(statusCode: 200, headers: ["content-type": "text/event-stream"], body: body)
    }
}

private actor EvictedTurnTransport: HTTPTransport {
    private(set) var calls: [String] = []

    func send(_ request: HTTPRequest) async throws -> HTTPResponse {
        calls.append("\(request.method.rawValue) \(request.url.path)")
        return HTTPResponse(statusCode: 200, body: Data(#"{"messages":[]}"#.utf8))
    }

    func stream(_ request: HTTPRequest) async throws -> HTTPStreamResponse {
        calls.append("\(request.method.rawValue) \(request.url.path)")
        let body = AsyncThrowingStream<Data, any Error> { continuation in
            continuation.yield(Data(#"{"error":"This reply cannot be reattached. Check saved conversation and action status before trying again."}"#.utf8))
            continuation.finish()
        }
        return HTTPStreamResponse(statusCode: 404, headers: ["content-type": "application/json"], body: body)
    }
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

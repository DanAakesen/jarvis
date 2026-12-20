import Foundation
import XCTest
@testable import JarvisCore

@MainActor
final class JarvisHomeBriefingStoreTests: XCTestCase {
    private let start = Date(timeIntervalSince1970: 1_800_000_000)
    private let clock = TestClock(Date(timeIntervalSince1970: 1_800_000_000))

    private func item(
        _ id: String, revision: String = "r1", expires: TimeInterval = 600, feedback: JarvisHomeBriefingItem.Feedback? = nil
    ) -> JarvisHomeBriefingItem {
        JarvisHomeBriefingItem(
            id: id, revision: revision, headline: "Leave at 14:10 for \(id)", body: "Traffic is heavy, so leave at 14:10 to arrive.",
            highlights: ["14:10"], expiresAt: start.addingTimeInterval(expires), feedback: feedback
        )
    }

    private func briefing(
        _ items: [JarvisHomeBriefingItem], state: JarvisHomeBriefing.State = .ready, generated: TimeInterval = -60
    ) -> JarvisHomeBriefing {
        JarvisHomeBriefing(state: state, generatedAt: start.addingTimeInterval(generated), items: items)
    }

    private func makeStore(_ reader: FakeBriefingReader) -> JarvisHomeBriefingStore {
        let clock = clock
        let store = JarvisHomeBriefingStore(now: { clock.value })
        store.connect(reader)
        return store
    }

    // MARK: Reading

    func testReadKeepsServerOrderAndDropsExpiredMessages() async {
        let reader = FakeBriefingReader(reads: [.success(.briefing(briefing([item("b"), item("gone", expires: -5), item("a")])))])
        let store = makeStore(reader)
        await store.reload()
        XCTAssertEqual(store.items.map(\.id), ["b", "a"])
        XCTAssertEqual(store.phase, .ready)
        XCTAssertEqual(store.selected?.id, "b")
    }

    func testAnOlderAnswerNeverReplacesANewerOne() async {
        let reader = FakeBriefingReader(reads: [
            .success(.briefing(briefing([item("new")], generated: -60))),
            .success(.briefing(briefing([item("old")], generated: -3_600))),
        ])
        let store = makeStore(reader)
        await store.reload()
        await store.reload()
        XCTAssertEqual(store.items.map(\.id), ["new"])
    }

    func testEnsureReadsOnlyWhenTheCopyIsOld() async {
        let reader = FakeBriefingReader(reads: Array(repeating: .success(.briefing(briefing([item("a", expires: 7_200)]))), count: 3))
        let store = makeStore(reader)
        await store.ensure()
        await store.ensure()
        clock.advance(JarvisHomeBriefingStore.freshWithItems - 1)
        await store.ensure()
        let fresh = await reader.readCount
        XCTAssertEqual(fresh, 1)
        clock.advance(2)
        await store.ensure()
        let old = await reader.readCount
        XCTAssertEqual(old, 2)
    }

    func testUnavailableKeepsWhatIsStillTrueAndSaysSo() async {
        let reader = FakeBriefingReader(reads: [
            .success(.briefing(briefing([item("a", expires: 3_000)]))),
            .success(.briefing(briefing([], state: .unavailable, generated: 0))),
        ])
        let store = makeStore(reader)
        await store.reload()
        await store.reload()
        XCTAssertEqual(store.items.map(\.id), ["a"])
        XCTAssertEqual(store.failure, .error)
        XCTAssertTrue(store.isShowingOldItems)
    }

    func testEmptyUnavailableAndOlderServerStayDistinct() async {
        let empty = makeStore(FakeBriefingReader(reads: [.success(.briefing(briefing([], state: .empty)))]))
        await empty.reload()
        XCTAssertEqual(empty.phase, .empty)
        let unavailable = makeStore(FakeBriefingReader(reads: [.success(.briefing(briefing([], state: .unavailable)))]))
        await unavailable.reload()
        XCTAssertEqual(unavailable.phase, .unavailable)
        let older = makeStore(FakeBriefingReader(reads: [.success(.olderServer)]))
        await older.reload()
        XCTAssertEqual(older.phase, .failed(.olderServer))
        XCTAssertEqual(older.widgetSection().value?.state, .olderServer)
        XCTAssertEqual(makeStore(FakeBriefingReader()).phase, .loading)
    }

    func testAFailedReadKeepsOldMessagesAndNeverFakesAnEmptyBriefing() async {
        let reader = FakeBriefingReader(reads: [
            .success(.briefing(briefing([item("a", expires: 3_000)]))),
            .failure(JarvisClientError.networkFailure),
        ])
        let store = makeStore(reader)
        await store.reload()
        await store.reload()
        XCTAssertEqual(store.items.map(\.id), ["a"])
        XCTAssertEqual(store.failure, .offline)

        let cold = makeStore(FakeBriefingReader(reads: [.failure(JarvisClientError.responseDecodingFailure)]))
        await cold.reload()
        XCTAssertEqual(cold.phase, .failed(.error))
        XCTAssertEqual(cold.widgetSection().status, .error)
        XCTAssertNil(cold.widgetSection().value)
    }

    // MARK: Expiry and selection

    func testExpiryDropsMessagesInOrderAndPublishes() async {
        let reader = FakeBriefingReader(reads: [.success(.briefing(briefing([item("a", expires: 300), item("b", expires: 900)])))])
        let store = makeStore(reader)
        var publishes = 0
        store.onChange = { publishes += 1 }
        await store.reload()
        let afterRead = publishes
        clock.advance(301)
        store.expire()
        XCTAssertEqual(store.items.map(\.id), ["b"])
        XCTAssertEqual(store.selected?.id, "b")
        XCTAssertGreaterThan(publishes, afterRead)
        clock.advance(700)
        store.expire()
        XCTAssertEqual(store.items, [])
        XCTAssertEqual(store.widgetSection().value?.state, .empty)
    }

    func testStepWrapsAndSelectionSurvivesAReplacement() async {
        let reader = FakeBriefingReader(reads: [
            .success(.briefing(briefing([item("a"), item("b"), item("c")], generated: -60))),
            .success(.briefing(briefing([item("x"), item("c"), item("b")], generated: -30))),
        ])
        let store = makeStore(reader)
        await store.reload()
        store.step(-1)
        XCTAssertEqual(store.selected?.id, "c")
        store.step(1)
        XCTAssertEqual(store.selected?.id, "a")
        store.select(id: "b")
        await store.reload()
        XCTAssertEqual(store.selected?.id, "b")
        XCTAssertEqual(JarvisHomeBriefingSelection.step(from: 0, by: -1, count: 3), 2)
        XCTAssertEqual(JarvisHomeBriefingSelection.reselect([item("a")], id: "zzz", index: 5), "a")
        XCTAssertNil(JarvisHomeBriefingSelection.reselect([], id: nil, index: 0))
    }

    func testAccentsAreTwoAtMostHeadlineFirst() {
        let value = JarvisHomeBriefingItem(
            id: "a", revision: "r", headline: "Leave at 14:10", body: "Then 15:00 and 16:00 follow, 14:10 again.",
            highlights: ["14:10", "15:00", "16:00"], expiresAt: start
        )
        let runs = JarvisHomeBriefingSelection.accents(for: value)
        XCTAssertEqual(runs.headline.filter(\.isAccent).map(\.text), ["14:10"])
        XCTAssertEqual(runs.body.filter(\.isAccent).map(\.text), ["15:00"])
        XCTAssertEqual((runs.headline + runs.body).map(\.text).joined(), value.headline + value.body)
    }

    // MARK: Feedback

    func testAVoteSendsTheRevisionAndAdoptsTheServersAnswer() async {
        let reader = FakeBriefingReader(
            reads: [.success(.briefing(briefing([item("a"), item("b")])))],
            writes: [.success(.briefing(briefing([item("a", revision: "r2", feedback: .up), item("b")], generated: -30)))]
        )
        let store = makeStore(reader)
        await store.reload()
        await store.act(.up, on: "a")
        let sent = await reader.sent
        XCTAssertEqual(sent, [.init(action: .up, id: "a", revision: "r1")])
        XCTAssertEqual(store.items[0].revision, "r2")
        XCTAssertEqual(store.items[0].feedback, .up)
        XCTAssertTrue(store.pending.isEmpty)
        await store.act(.up, on: "a")
        let again = await reader.sent.count
        XCTAssertEqual(again, 1, "repeating the same vote sends nothing")
    }

    func testADismissedMessageStaysGoneEvenIfALaterReadStillHasIt() async {
        let reader = FakeBriefingReader(
            reads: [
                .success(.briefing(briefing([item("a"), item("b")]))),
                .success(.briefing(briefing([item("a"), item("b")], generated: -10))),
            ],
            writes: [.success(.briefing(briefing([item("b")], generated: -30)))]
        )
        let store = makeStore(reader)
        await store.reload()
        await store.act(.dismiss, on: "a")
        XCTAssertEqual(store.items.map(\.id), ["b"])
        await store.reload()
        XCTAssertEqual(store.items.map(\.id), ["b"])
    }

    func testAStaleRefusalShowsTheLatestAndSaysSo() async {
        let reader = FakeBriefingReader(
            reads: [.success(.briefing(briefing([item("a")])))],
            writes: [.success(.stale(current: briefing([item("a", revision: "r9")], generated: -20)))]
        )
        let store = makeStore(reader)
        await store.reload()
        await store.act(.down, on: "a")
        XCTAssertEqual(store.notice, .changed)
        XCTAssertEqual(store.items[0].revision, "r9")

        let bare = FakeBriefingReader(
            reads: [.success(.briefing(briefing([item("a")]))), .success(.briefing(briefing([item("a", revision: "r3")], generated: -5)))],
            writes: [.success(.stale(current: nil))]
        )
        let other = makeStore(bare)
        await other.reload()
        await other.act(.dismiss, on: "a")
        XCTAssertEqual(other.notice, .changed)
        XCTAssertEqual(other.items[0].revision, "r3", "without a usable answer the briefing is read again")
    }

    func testFailedWritesSayWhyAndChangeNothing() async {
        let reader = FakeBriefingReader(
            reads: [.success(.briefing(briefing([item("a")])))],
            writes: [.failure(JarvisClientError.rateLimited(retryAfter: nil)), .failure(JarvisClientError.networkFailure)]
        )
        let store = makeStore(reader)
        await store.reload()
        await store.act(.up, on: "a")
        XCTAssertEqual(store.notice, .busy)
        await store.act(.up, on: "a")
        XCTAssertEqual(store.notice, .saveFailed)
        XCTAssertEqual(store.items.map(\.revision), ["r1"])
        XCTAssertNil(store.items[0].feedback)
    }

    // MARK: Lock Screen tap

    func testFocusSelectsExactlyTheMessageTheWidgetDrew() async {
        let reader = FakeBriefingReader(reads: Array(repeating: .success(.briefing(briefing([item("a"), item("b", revision: "r2")]))), count: 4))
        let store = makeStore(reader)
        await store.focus(.init(id: "b", revision: "r2"))
        XCTAssertEqual(store.selected?.id, "b")
        XCTAssertNil(store.notice)
        await store.focus(.init(id: "b", revision: "r1"))
        XCTAssertEqual(store.selected?.id, "b")
        XCTAssertEqual(store.notice, .updated)
        store.clearNotice()
        await store.focus(.init(id: "dismissed", revision: "r1"))
        XCTAssertEqual(store.selected?.id, "a")
        XCTAssertEqual(store.notice, .gone)
    }

    func testFocusAfterAFailedReadClaimsNothingIsNew() async {
        let reader = FakeBriefingReader(reads: [
            .success(.briefing(briefing([item("a"), item("b")]))), .failure(JarvisClientError.networkFailure),
        ])
        let store = makeStore(reader)
        await store.reload()
        await store.focus(.init(id: "b", revision: "r1"))
        XCTAssertEqual(store.selected?.id, "b")
        XCTAssertNil(store.notice)
        XCTAssertTrue(store.isShowingOldItems)
        XCTAssertFalse(store.isCurrent(store.items[1]))
    }

    // MARK: Widget copy, account and logout

    func testTheWidgetCopyFollowsTheStoreAndIsClearedOnDisconnect() async {
        let reader = FakeBriefingReader(reads: [.success(.briefing(briefing([item("a")])))])
        let store = makeStore(reader)
        XCTAssertNil(store.widgetSection().value, "nothing is published before the first read")
        await store.reload()
        let section = store.widgetSection()
        XCTAssertEqual(section.status, .ok)
        XCTAssertEqual(section.value?.entries.map(\.id), ["a"])
        XCTAssertEqual(section.value?.generatedAt, start)

        var publishes = 0
        store.onChange = { publishes += 1 }
        store.disconnect()
        XCTAssertEqual(publishes, 1)
        XCTAssertTrue(store.items.isEmpty)
        XCTAssertFalse(store.isConnected)
        XCTAssertNil(store.widgetSection().value)
        XCTAssertEqual(store.widgetSection().status, .loading)
    }

    func testAReadThatFinishesAfterDisconnectIsDropped() async {
        let reader = FakeBriefingReader(reads: [.success(.briefing(briefing([item("a")])))], delay: .milliseconds(80))
        let store = makeStore(reader)
        let pending = Task { await store.reload() }
        try? await Task.sleep(for: .milliseconds(20))
        store.disconnect()
        await pending.value
        XCTAssertTrue(store.items.isEmpty)
        XCTAssertNil(store.widgetSection().value)
    }

    func testOnlyTheReadAndTheFeedbackPathsAreEverRequested() async throws {
        let transport = RecordingTransport()
        let client = JarvisHomeBriefingClient(client: try JarvisClient(
            configuration: JarvisClientConfiguration(baseURL: URL(string: "https://api.example.invalid/api")!),
            transport: transport, tokenStore: StoreTokenStore(), accessTokenProvider: StoreTokenProvider()
        ))
        _ = try await client.read()
        _ = try await client.send(.down, id: "a.b_c~1-2", expectedRevision: "r1")
        _ = try await client.send(.dismiss, id: "a", expectedRevision: "r1")
        for bad in ["", "../x", "a/b", "a?b", "a b", "é", String(repeating: "x", count: 129)] {
            do {
                _ = try await client.send(.up, id: bad, expectedRevision: "r1")
                XCTFail("\(bad) must not become a path")
            } catch {
                XCTAssertEqual(error as? JarvisClientError, .invalidRequest)
            }
        }
        let sent = await transport.sent
        XCTAssertEqual(sent.map(\.url.path), ["/api/home/briefing", "/api/home/briefing/a.b_c~1-2/feedback", "/api/home/briefing/a/feedback"])
        XCTAssertEqual(sent.map(\.method), [.get, .post, .post])
        XCTAssertFalse(sent.contains { $0.url.path.contains("refresh") })
        let body = try XCTUnwrap(sent[1].body)
        XCTAssertEqual(try JSONSerialization.jsonObject(with: body) as? [String: String], ["expectedRevision": "r1", "action": "down"])
    }

    func testAFeedbackConflictCarriesTheServersCurrentBriefing() async throws {
        let current = #"{"state":"ready","generatedAt":"2026-05-01T10:00:00Z","items":[{"id":"a","revision":"r2","headline":"Leave at 14:10","body":"Leave at 14:10 now.","highlights":["14:10"],"expiresAt":"2026-05-01T12:00:00Z","feedback":null}]}"#
        let transport = RecordingTransport(status: 409, body: #"{"error":"stale_briefing","current":\#(current)}"#)
        let client = JarvisHomeBriefingClient(client: try JarvisClient(
            configuration: JarvisClientConfiguration(baseURL: URL(string: "https://api.example.invalid/api")!),
            transport: transport, tokenStore: StoreTokenStore(), accessTokenProvider: StoreTokenProvider()
        ))
        guard case .stale(let latest) = try await client.send(.up, id: "a", expectedRevision: "r1") else { return XCTFail("Expected a conflict") }
        XCTAssertEqual(latest?.items.first?.revision, "r2")
    }

    // MARK: Fixtures

    func testTheFixtureReaderAnswersLikeTheBackend() async throws {
        let reader = JarvisHomeBriefingFixtureReader(now: start)
        guard case .briefing(let first) = try await reader.read() else { return XCTFail("Expected a briefing") }
        XCTAssertEqual(first.items.count, 3)
        guard case .briefing(let voted) = try await reader.send(.up, id: "fixture-leave", expectedRevision: first.items[0].revision) else {
            return XCTFail("Expected a briefing")
        }
        XCTAssertEqual(voted.items[0].feedback, .up)
        XCTAssertNotEqual(voted.items[0].revision, first.items[0].revision)
        guard case .stale = try await reader.send(.up, id: "fixture-leave", expectedRevision: first.items[0].revision) else {
            return XCTFail("Expected a conflict for the old revision")
        }
        guard case .briefing(let rest) = try await reader.send(.dismiss, id: "fixture-leave", expectedRevision: voted.items[0].revision) else {
            return XCTFail("Expected a briefing")
        }
        XCTAssertEqual(rest.items.map(\.id), ["fixture-invoice", "fixture-sleep"])
    }
}

private final class TestClock: @unchecked Sendable {
    private let lock = NSLock()
    private var current: Date

    init(_ date: Date) { current = date }

    var value: Date { lock.withLock { current } }

    func advance(_ seconds: TimeInterval) { lock.withLock { current = current.addingTimeInterval(seconds) } }
}

private actor FakeBriefingReader: JarvisHomeBriefingReading {
    struct Sent: Equatable, Sendable {
        let action: JarvisHomeBriefingAction
        let id: String
        let revision: String
    }

    private var reads: [Result<JarvisHomeBriefingClient.Reading, Error>]
    private var writes: [Result<JarvisHomeBriefingClient.Writing, Error>]
    private let delay: Duration?
    private(set) var readCount = 0
    private(set) var sent: [Sent] = []

    init(
        reads: [Result<JarvisHomeBriefingClient.Reading, Error>] = [],
        writes: [Result<JarvisHomeBriefingClient.Writing, Error>] = [],
        delay: Duration? = nil
    ) {
        self.reads = reads
        self.writes = writes
        self.delay = delay
    }

    func read() async throws -> JarvisHomeBriefingClient.Reading {
        readCount += 1
        if let delay { try? await Task.sleep(for: delay) }
        guard !reads.isEmpty else { throw JarvisClientError.networkFailure }
        return try reads.removeFirst().get()
    }

    func send(
        _ action: JarvisHomeBriefingAction, id: String, expectedRevision: String
    ) async throws -> JarvisHomeBriefingClient.Writing {
        sent.append(Sent(action: action, id: id, revision: expectedRevision))
        guard !writes.isEmpty else { throw JarvisClientError.networkFailure }
        return try writes.removeFirst().get()
    }
}

private actor RecordingTransport: HTTPTransport {
    private let status: Int
    private let body: String
    private(set) var sent: [HTTPRequest] = []

    init(status: Int = 200, body: String? = nil) {
        self.status = status
        self.body = body ?? #"{"state":"empty","generatedAt":null,"items":[]}"#
    }

    func send(_ request: HTTPRequest) async throws -> HTTPResponse {
        sent.append(request)
        return HTTPResponse(statusCode: status, body: Data(body.utf8))
    }
}

private struct StoreTokenStore: TokenStore {
    func read() async throws -> String? { "session.fixture.token" }
    func write(_ token: String) async throws {}
    func delete() async throws {}
}

private struct StoreTokenProvider: AccessTokenProvider {
    func currentToken(for request: HTTPRequest) async throws -> String { "entra.fixture.token" }
    func requestSignIn() async {}
}

import XCTest
@testable import JarvisCore

final class FactoryReleaseFeedTests: XCTestCase {
    private func view(
        _ sha: String, graph: String? = nil, pending: Bool = false, branch: String = "main"
    ) throws -> FactoryReleaseView {
        let graphJSON = graph.map {
            #"{"fetchedAt":"2026-03-10T12:00:00Z","truncated":false,"commits":[{"sha":"\#($0)","message":"m","author":"a","committedAt":"2026-03-10T11:00:00Z","parents":[]}]}"#
        } ?? "null"
        return try JSONDecoder().decode(FactoryReleaseView.self, from: Data(#"""
        {"project":{"id":"1","name":"Example","repo":"example/example","defaultBranch":"\#(branch)"},
        "releases":[{"id":"31","version":"v1","sha":"\#(sha)","createdAt":"2026-03-10T10:00:00Z"}],
        "pullRequests":[],"workflowRuns":[],"deployments":[],"graph":\#(graphJSON)\#(pending ? #","historyPending":true"# : "")}
        """#.utf8))
    }

    private let start = Date(timeIntervalSince1970: 1_800_000_000)

    func testReturningToReleasesKeepsTheRowsOfflineButNeverBorrowsAnotherBranchOrRevokedData() throws {
        var feed = FactoryReleaseFeed()
        feed.accept(try view("a", graph: "a"), askedAt: start)
        let minute = start.addingTimeInterval(61)
        feed.fail(asked: minute, error: JarvisClientError.networkFailure)
        XCTAssertEqual(feed.view?.releases.first?.sha, "a")
        feed.accept(try view("b", pending: true, branch: "next"), askedAt: minute)
        XCTAssertNil(feed.view?.graph)
        XCTAssertEqual(feed.view?.releases.first?.sha, "b")
        feed.fail(asked: minute, error: JarvisClientError.notOwner)
        XCTAssertNil(feed.view)
        XCTAssertTrue(feed.failed)
    }

    func testAnOlderAnswerNeverReplacesAndAPendingHistoryKeepsTheShownOne() throws {
        var feed = FactoryReleaseFeed()
        feed.accept(try view("aaa", graph: "aaa"), askedAt: start)
        feed.accept(try view("old", graph: "old"), askedAt: start.addingTimeInterval(-1))
        XCTAssertEqual(feed.view?.releases.first?.sha, "aaa")
        // Rows answered without history keep the history already read.
        feed.accept(try view("bbb", pending: true), askedAt: start.addingTimeInterval(10))
        XCTAssertEqual(feed.view?.releases.first?.sha, "bbb")
        XCTAssertEqual(feed.view?.graph?.commits.first?.sha, "aaa")
        XCTAssertEqual(feed.view?.historyPending, true)
        feed.failHistory()
        XCTAssertTrue(feed.historyFailed)
        XCTAssertFalse(feed.failed, "The rows are current; only their history failed")
        feed.retryHistory()
        // The answer to the request for everything ends the wait, whatever it says.
        feed.accept(try view("bbb", pending: true), askedAt: start.addingTimeInterval(11), complete: true)
        XCTAssertNil(feed.view?.historyPending)
        XCTAssertEqual(feed.askedAt, start.addingTimeInterval(11))
    }

    func testAChangeAsksAgainAndAFailureStaysUntilANewerAnswer() throws {
        var feed = FactoryReleaseFeed()
        XCTAssertEqual(feed.required(now: start), FactoryReadPolicy.visitSince(start))
        feed.changed(at: start.addingTimeInterval(-5))
        XCTAssertEqual(feed.required(now: start), start.addingTimeInterval(-5))
        feed.accept(try view("aaa"), askedAt: start)
        feed.fail(asked: start.addingTimeInterval(20))
        feed.accept(try view("aaa"), askedAt: start.addingTimeInterval(10))
        XCTAssertTrue(feed.failed, "A copy from before the failed pull does not undo it")
        feed.accept(try view("aaa"), askedAt: start.addingTimeInterval(21))
        XCTAssertFalse(feed.failed)
    }

    /// A finished answer without history means it could not be read; an empty one was read.
    func testHistoryIsListedLoadingOrUnavailableNeverGuessedEmpty() throws {
        var feed = FactoryReleaseFeed()
        XCTAssertEqual(feed.history(isReading: false), .unavailable)
        feed.accept(try view("aaa", pending: true), askedAt: start)
        XCTAssertEqual(feed.history(isReading: false), .loading)
        feed.accept(try view("aaa"), askedAt: start.addingTimeInterval(1), complete: true)
        XCTAssertEqual(feed.history(isReading: false), .unavailable)
        XCTAssertEqual(feed.history(isReading: true), .loading)
        XCTAssertEqual(feed.view?.releases.count, 1)

        var empty = try view("aaa", graph: "aaa")
        empty.graph = try JSONDecoder().decode(FactoryCommitList.self, from: Data(
            #"{"fetchedAt":"2026-03-10T12:00:00Z","truncated":false,"commits":[]}"#.utf8))
        feed.accept(empty, askedAt: start.addingTimeInterval(2))
        XCTAssertEqual(feed.history(isReading: false), .listed(behind: false))

        // Kept commits stay while newer ones are pending, say when those failed and go when the answer has none.
        feed.accept(try view("aaa", graph: "aaa"), askedAt: start.addingTimeInterval(3))
        feed.accept(try view("bbb", pending: true), askedAt: start.addingTimeInterval(4))
        feed.failHistory()
        XCTAssertEqual(feed.history(isReading: false), .listed(behind: true))
        feed.accept(try view("bbb"), askedAt: start.addingTimeInterval(5))
        XCTAssertEqual(feed.history(isReading: false), .unavailable)
        XCTAssertNil(feed.view?.graph)
    }

    func testTheDeferredRequestIsOnlySentWhenAskedFor() async throws {
        let body = String(decoding: try JSONEncoder().encode(try view("aaa")), as: UTF8.self)
        for (deferred, query) in [(true, #"{"history":"defer"}"#), (false, "{}")] {
            let scenario = Data(#"""
            {"version":1,"interactions":[{"method":"GET","path":"/api/factory/projects/1/releases","query":\#(query),
            "response":{"statusCode":200,"body":\#(body)}}]}
            """#.utf8)
            let client = JarvisFactoryClient(client: try JarvisClient(
                configuration: JarvisClientConfiguration(
                    baseURL: URL(string: "https://fixture.invalid/api")!, retryPolicy: RetryPolicy(maximumRetries: 0)),
                transport: try FixtureTransport(scenario: scenario), tokenStore: NoTokens(),
                accessTokenProvider: FixtureToken()))
            let answer = try await client.releases(projectId: "1", deferringHistory: deferred)
            XCTAssertEqual(answer.releases.first?.sha, "aaa")
        }
    }
}

private actor NoTokens: TokenStore {
    func read() -> String? { nil }
    func write(_ token: String) {}
    func delete() {}
}

private struct FixtureToken: AccessTokenProvider {
    func currentToken(for request: HTTPRequest) async throws -> String { "fixture" }
    func requestSignIn() async {}
}

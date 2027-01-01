import XCTest
@testable import JarvisCore

final class FactoryFloorTests: XCTestCase {
    private func card(
        _ number: Int, task: String? = nil, state: String = "Running", agent: String = "codex",
        activity: String? = nil, ended: String? = nil, pr: String? = nil, closedAt: String? = nil,
        labels: [String] = []
    ) -> String {
        let activityJSON = activity.map { "\"\($0)\"" } ?? "null"
        let endedJSON = ended.map { "\"\($0)\"" } ?? "null"
        let taskJSON = task.map {
            """
            {"id":"\($0)","state":"\(state)","agent":"\(agent)","activity":\(activityJSON),"attemptCount":1,\
            "branch":null,"startedAt":null,"latestSessionEndReason":\(endedJSON)}
            """
        } ?? "null"
        let prJSON = pr.map { "{\"number\":\(number + 100),\"url\":\"https://github.com/example/example/pull/1\",\"draft\":false,\"checks\":\"\($0)\"}" } ?? "null"
        let closedJSON = closedAt.map { "\"\($0)\"" } ?? "null"
        return """
        {"issue":{"number":\(number),"url":"https://github.com/example/example/issues/\(number)","title":"Issue \(number)",\
        "taskCode":null,"labels":[\(labels.map { "\"\($0)\"" }.joined(separator: ","))],"worker":null,"state":"open","updatedAt":"2026-01-01T00:00:00Z",\
        "closedAt":\(closedJSON),"blockedBy":[]},"pr":\(prJSON),"task":\(taskJSON)}
        """
    }

    private func board(needs: [String] = [], progress: [String] = [], review: [String] = [], done: [String] = []) throws -> FactoryBoard {
        let json = """
        {"project":{"id":"1","repo":"example/example"},"fetchedAt":"2026-01-01T00:00:00Z","stale":false,"columns":[\
        {"id":"needs_dan","cards":[\(needs.joined(separator: ","))]},\
        {"id":"in_progress","cards":[\(progress.joined(separator: ","))]},\
        {"id":"in_review","cards":[\(review.joined(separator: ","))]},\
        {"id":"done","cards":[\(done.joined(separator: ","))]}]}
        """
        return try JSONDecoder().decode(FactoryBoard.self, from: Data(json.utf8))
    }

    func testFloorSortsRunningFurthestAlongAndKeepsNeedsYouFirst() throws {
        let boardWithPR = try board(
            needs: [card(5, task: "50", state: "NeedsAttention", ended: "crashed")],
            progress: [card(1, task: "10"), card(2, task: "20", pr: "pending")],
            review: [card(3, task: "30", pr: "success")]
        )
        let rows = FactoryFloor.floorRows(from: boardWithPR)
        XCTAssertEqual(rows.needsYou.map(\.id), [5])
        XCTAssertEqual(rows.running.map(\.id), [3, 2, 1])
        XCTAssertEqual(rows.needsYou[0].note, .sessionCrashed)
        XCTAssertEqual(rows.running[0].note, .checksPassed)
        XCTAssertEqual(rows.running[2].note, .noPullRequest)
        let quiet = try board(review: [card(4, task: "40", pr: "none")])
        XCTAssertEqual(FactoryFloor.floorRows(from: quiet).running[0].note, .pullRequestOpen)
    }

    func testSummaryCountsOnlyWhatTheBoardCanSay() throws {
        let now = ISO8601DateFormatter().date(from: "2026-03-10T12:00:00Z")!
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "UTC")!
        let floorBoard = try board(
            needs: [card(5, task: "50", state: "NeedsAttention", pr: "failure"), card(6, task: "60", state: "NeedsAttention")],
            progress: [card(1, task: "10"), card(2, task: "20", pr: "pending")],
            review: [card(3, task: "30", state: "Paused", pr: "success")],
            done: [
                card(7, pr: "success", closedAt: "2026-03-10T08:00:00Z"),
                card(8, pr: "success", closedAt: "2026-03-09T08:00:00Z"),
                card(9, closedAt: "2026-03-10T09:00:00Z"),
            ]
        )
        let summary = FactoryFloor.summary(from: floorBoard, now: now, calendar: calendar)
        XCTAssertEqual(summary, FactoryFloorSummary(running: 3, coding: 1, needsYou: 2, failing: 1, mergedToday: 1))
        XCTAssertEqual(summary.running, FactoryFloor.floorRows(from: floorBoard).running.count)

        // A technical failure outside "Needs you" still counts as failing; a restarted task does not.
        let mixed = try board(
            needs: [card(11, task: "110", state: "NeedsAttention")],
            progress: [
                card(12, task: "120", state: "NeedsAttention", ended: "crashed"),
                card(13, task: "130", ended: "crashed"),
            ]
        )
        let figures = FactoryFloor.summary(from: mixed, now: now, calendar: calendar)
        XCTAssertEqual([figures.needsYou, figures.failing], [1, 1])
    }

    func testACardWaitingForATestNeedsYouAfterDecisionsAndIsNeitherOnTheLineNorFailing() throws {
        let value = try board(
            needs: [card(5, task: "50", state: "NeedsAttention", labels: ["needs-decision"])],
            progress: [
                card(1, task: "10", ended: "crashed", pr: "failure", labels: ["needs-decision", "awaiting-test"]),
                card(2, task: "20", state: "NeedsAttention", ended: "crashed", labels: ["awaiting-test"]),
            ]
        )
        let rows = FactoryFloor.floorRows(from: value)
        XCTAssertEqual(rows.needsYou.map(\.id), [5, 1, 2])
        XCTAssertEqual(rows.needsYou.map(\.needsDecision), [true, false, false])
        // Failed checks stay visible on a test; an earlier crash is history.
        XCTAssertEqual(rows.needsYou.map(\.note).suffix(2), [.checksFailed, .awaitingTest])
        XCTAssertTrue(rows.running.isEmpty)
        XCTAssertTrue(FactoryFloor.taskRows(from: value, state: .running).isEmpty, "A stale claim is not running")
        let summary = FactoryFloor.summary(from: value, now: Date(), calendar: Calendar(identifier: .gregorian))
        XCTAssertEqual(
            [summary.needsYou, summary.decisions, summary.tests, summary.running, summary.failing], [3, 1, 2, 0, 1]
        )
        let counts = FactoryFloor.columnCounts(value)
        XCTAssertEqual(counts.first { $0.column == .needsDan }?.count, 3)
        XCTAssertEqual(counts.first { $0.column == .inProgress }?.count, 0)
    }

    func testAHeldTestLabelAddsNothingToNeedsYou() throws {
        let value = try board(needs: [card(1, labels: ["awaiting-test"]), card(2, labels: ["awaiting-test"])])
        let summary = FactoryFloor.summary(from: value, heldTests: [2])
        XCTAssertEqual([summary.needsYou, summary.tests, summary.decisions], [1, 1, 0])
        XCTAssertEqual(FactoryFloor.floorRows(from: value, heldTests: [2]).needsYou.map(\.id), [1])
    }

    func testKeptDraftMovesToTheSelectedProjectAndSaysSoOnlyWhenItHadWords() {
        let ids = ["a", "b"]
        let moved = FactoryDraftProject.resolve(
            draftProjectID: "a", selectedProjectID: "b", availableIDs: ids, hasWords: true)
        XCTAssertEqual(moved.projectID, "b")
        XCTAssertTrue(moved.wasReset)
        let empty = FactoryDraftProject.resolve(
            draftProjectID: "a", selectedProjectID: "b", availableIDs: ids, hasWords: false)
        XCTAssertEqual(empty.projectID, "b")
        XCTAssertFalse(empty.wasReset)
        let same = FactoryDraftProject.resolve(
            draftProjectID: "b", selectedProjectID: "b", availableIDs: ids, hasWords: true)
        XCTAssertEqual(same.projectID, "b")
        XCTAssertFalse(same.wasReset)
        let gone = FactoryDraftProject.resolve(
            draftProjectID: "x", selectedProjectID: "b", availableIDs: ids, hasWords: true)
        XCTAssertEqual(gone.projectID, "b")
        XCTAssertFalse(gone.wasReset)
    }

    func testReleaseListOpensForOldNewAndUnfamiliarServiceAnswers() throws {
        func sha(_ letter: String) -> String { String(repeating: letter, count: 40) }
        // What the service sent before the evidence fields: the version is the commit and most stay "building".
        func old(_ id: String, _ letter: String, _ status: String) -> String {
            #"{"id":"\#(id)","version":"\#(sha(letter))","sha":"\#(sha(letter))","status":"\#(status)","createdAt":"2026-12-27T00:29:00Z","releasedAt":null}"#
        }
        func fresh(_ id: String, _ letter: String, _ evidence: String) -> String {
            old(id, letter, "building").dropLast() + "," + evidence + "}"
        }
        let releases = [
            old("1", "a", "building"), old("2", "b", "building"), old("3", "c", "released"),
            old("4", "d", "failed"), old("5", "e", "deploying"),
            fresh("6", "f", #""title":"Keep the composer visible","state":"current","detail":"Deploy succeeded","deliveredAt":"2026-12-27T01:00:00Z""#),
            fresh("7", "1", #""title":null,"state":"rolled_back","detail":"Rolled back","deliveredAt":null"#),
        ]
        func run(_ release: String, _ workflow: String) -> String {
            #"{"id":"9\#(release)","workflow":"\#(workflow)","trigger":"push","headSha":"x","status":"completed","conclusion":"success","completedAt":"2026-12-27T00:40:00Z","releaseId":"\#(release)"}"#
        }
        let json = #"""
        {"project":{"id":"1","name":"Example","repo":"example/example","defaultBranch":"main"},
        "releases":[\#(releases.joined(separator: ","))],"pullRequests":[],
        "workflowRuns":[\#(run("1", "CI")),\#(run("2", "Deploy"))],
        "deployments":[{"id":"61","releaseId":"3","environment":"ios-testflight","status":"success","at":"2026-12-27T00:40:00Z"}],
        "graph":{"fetchedAt":"2026-12-27T02:00:00Z","truncated":false,"commits":[{"sha":"\#(sha("a"))",
        "message":"Return to Chat after editing (#2864)\n\nBody","author":"a","committedAt":"2026-12-27T00:29:00Z","parents":[]}]}}
        """#
        let view = try JSONDecoder().decode(FactoryReleaseView.self, from: Data(json.utf8))
        let states = view.releases.map { JarvisFactoryPresentation.releaseState($0, in: view) }
        let names = view.releases.map { JarvisFactoryPresentation.releaseName($0, in: view, language: .en) }

        XCTAssertEqual(states, [.unconfirmed, .released, .unconfirmed, .failed, .unconfirmed, .current, .unconfirmed])
        XCTAssertEqual(names[0], "Return to Chat after editing (#2864)")
        XCTAssertTrue(names[1].hasPrefix("Change from "), names[1])
        XCTAssertEqual(names[5], "Keep the composer visible")
        for (release, name) in zip(view.releases, names) { XCTAssertFalse(name.contains(release.sha.prefix(7)), name) }
        XCTAssertTrue(JarvisFactoryPresentation.releaseMatches(view.releases[0], in: view, query: "editing"))
        XCTAssertTrue(JarvisFactoryPresentation.releaseMatches(view.releases[1], in: view, query: "bbbbbbb"))
        let cached = try JSONDecoder().decode(FactoryReleaseView.self, from: JSONEncoder().encode(view))
        XCTAssertEqual(cached, view)
    }

    func testNavigationTargetKeepsOldLinksAndAddsTheNewTabs() {
        XCTAssertEqual(FactoryNavigationTarget(legacySegment: "releases").segment, .releases)
        XCTAssertEqual(FactoryNavigationTarget(legacySegment: "tasks").segment, .tasks)
        XCTAssertEqual(FactoryNavigationTarget(legacySegment: "detail").segment, .floor)
        let needs = FactoryNavigationTarget(legacySegment: "needs_dan")
        XCTAssertEqual(needs.segment, .board)
        XCTAssertEqual(needs.column, .needsDan)
    }
}

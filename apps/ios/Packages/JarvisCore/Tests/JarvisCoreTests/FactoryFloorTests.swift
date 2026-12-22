import XCTest
@testable import JarvisCore

final class FactoryFloorTests: XCTestCase {
    private func card(
        _ number: Int, task: String? = nil, state: String = "Running", agent: String = "codex",
        activity: String? = nil, ended: String? = nil, pr: String? = nil, closedAt: String? = nil,
        labels: [String] = []
    ) -> String {
        let labelsJSON = labels.map { "\"\($0)\"" }.joined(separator: ",")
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
        "taskCode":null,"labels":[\(labelsJSON)],"worker":null,"state":"open","updatedAt":"2026-01-01T00:00:00Z",\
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
        XCTAssertEqual(summary, FactoryFloorSummary(running: 3, coding: 1, needsYou: 2, tests: 0, failing: 1, mergedToday: 1))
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

    /// Only the label inside Needs Dan makes a test, whether or not the old red label is still on the issue.
    func testSummarySplitsTestsFromDecisions() throws {
        let mixed = try board(
            needs: [
                card(1, labels: ["awaiting-test"]),
                card(2, labels: ["needs-decision", "Awaiting-Test"]),
                card(3, labels: ["needs-decision"]),
            ],
            progress: [card(4, task: "40", labels: ["awaiting-test"])]
        )
        let summary = FactoryFloor.summary(from: mixed)
        XCTAssertEqual([summary.needsYou, summary.tests, summary.decisions], [3, 2, 1])
        XCTAssertEqual(FactoryFloor.floorRows(from: mixed).needsYou.map(\.awaitsTest), [true, true, false])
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

    func testNavigationTargetKeepsOldLinksAndAddsTheNewTabs() {
        XCTAssertEqual(FactoryNavigationTarget(legacySegment: "releases").segment, .releases)
        XCTAssertEqual(FactoryNavigationTarget(legacySegment: "tasks").segment, .tasks)
        XCTAssertEqual(FactoryNavigationTarget(legacySegment: "detail").segment, .floor)
        let needs = FactoryNavigationTarget(legacySegment: "needs_dan")
        XCTAssertEqual(needs.segment, .board)
        XCTAssertEqual(needs.column, .needsDan)
    }
}

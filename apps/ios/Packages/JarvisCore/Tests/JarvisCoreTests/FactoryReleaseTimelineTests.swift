import XCTest
@testable import JarvisCore

final class FactoryReleaseTimelineTests: XCTestCase {
    // MARK: - Payloads in the server's shape

    private func group(_ before: Int, _ after: Int, added: [Int] = [], removed: [Int] = []) -> String {
        """
        {"before":\(before),"after":\(after),"addedCount":\(added.count),"removedCount":\(removed.count),\
        "added":\(added),"removed":\(removed),"truncated":false}
        """
    }

    private func change(
        at: String, point: String?, skipped: Int = 0, queued: String? = nil, working: String? = nil,
        toTest: String? = nil, done: String? = nil
    ) -> String {
        """
        {"since":{"at":"\(at)","pointId":\(point.map { "\"\($0)\"" } ?? "null"),"skippedPoints":\(skipped)},\
        "incomplete":false,"groups":{"queued":\(queued ?? group(70, 70)),"working":\(working ?? group(17, 17)),\
        "toTest":\(toTest ?? group(22, 22)),"done":\(done ?? group(7, 7))}}
        """
    }

    private func counts(_ queued: Int, _ working: Int, _ toTest: Int, _ done: Int) -> String {
        #"{"queued":\#(queued),"working":\#(working),"toTest":\#(toTest),"done":\#(done)}"#
    }

    private func point(
        _ id: String, at: String, kind: String = "testflight", outcome: String = "success",
        delivery: String = "uploaded", build: Int? = nil, issues: Int? = nil, observation: String = "observed",
        observedAt: String? = nil, figures: String? = nil, changes: String? = nil
    ) -> String {
        let observed = observation == "observed"
        return """
        {"id":"\(id)","kind":"\(kind)","target":"\(kind == "server" ? "Deploy" : "TestFlight")","at":"\(at)",\
        "outcome":"\(outcome)","delivery":"\(delivery)","deliveryDetail":"","build":\(build.map(String.init) ?? "null"),\
        "attempt":1,"sha":"abc","url":"https://github.com/example/example/actions/runs/1",\
        "issueCount":\(issues.map(String.init) ?? "null"),"observation":"\(observation)",\
        "observedAt":\(observed ? "\"\(observedAt ?? at)\"" : "null"),\
        "counts":\(observed ? figures ?? counts(70, 17, 22, 7) : "null"),"incomplete":false,\
        "changes":\(observed ? changes ?? "null" : "null"),"sincePreviousMs":null}
        """
    }

    private func page(
        points: [String], date: String = "2026-03-10", nowCounts: String? = nil, nowChanges: String? = nil,
        todayChanges: String? = nil, gaps: String = "[]", nextBefore: String? = nil
    ) -> String {
        let now = nowCounts ?? counts(70, 17, 22, 7)
        return """
        {"project":{"id":"1","repo":"example/example"},"generatedAt":"2026-03-10T21:00:00.000Z",\
        "timeZone":"Europe/Copenhagen","doneWindowHours":48,"historySince":"2026-03-08T09:00:00.000Z",\
        "now":{"id":"now-1","status":"ready","observedAt":"2026-03-10T20:59:00.000Z","stale":false,\
        "incomplete":false,"counts":\(now),"changes":\(nowChanges ?? "null")},\
        "today":{"date":"2026-03-10","counts":\(now),"incomplete":false,"changes":\(todayChanges ?? "null")},\
        "days":[{"date":"\(date)","counts":\(now),"incomplete":false,"changes":\(todayChanges ?? "null"),\
        "points":[\(points.joined(separator: ","))]}],"gaps":\(gaps),\
        "nextBefore":\(nextBefore.map { "\"\($0)\"" } ?? "null")}
        """
    }

    private func decode(_ json: String) throws -> FactoryReleaseTimeline {
        try JSONDecoder().decode(FactoryReleaseTimeline.self, from: Data(json.utf8))
    }

    private let now = FactoryOverviewTime.date("2026-03-10T21:00:00.000Z")!
    private let locale = Locale(identifier: "en_GB")

    private func ledger(_ timeline: FactoryReleaseTimeline) -> FactoryTimelineLedger {
        FactoryTimelineLedger(timeline: timeline, now: now, locale: locale)
    }

    private func rows(_ ledger: FactoryTimelineLedger) -> [FactoryTimelineRow] {
        ledger.days.flatMap(\.entries).compactMap { if case .row(let row) = $0 { row } else { nil } }
    }

    private func gaps(_ ledger: FactoryTimelineLedger) -> [String] {
        ledger.days.flatMap(\.entries).compactMap { if case .gap(_, let text) = $0 { text } else { nil } }
    }

    // MARK: - Figures

    func testRowsShowTheServersFiguresAndAMoveInAndOutIsNotUnchanged() throws {
        let first = point(
            "1", at: "2026-03-10T16:00:00.000Z", build: 438, issues: 2, figures: counts(70, 17, 22, 7),
            changes: change(at: "2026-03-10T15:00:00.000Z", point: "0", working: group(15, 17, added: [1, 2])))
        let second = point(
            "2", at: "2026-03-10T17:00:00.000Z", build: 439, issues: 1, figures: counts(70, 16, 22, 7),
            changes: change(
                at: "2026-03-10T16:00:00.000Z", point: "1", working: group(17, 16, removed: [1]),
                toTest: group(22, 22, added: [1], removed: [9])))
        let built = ledger(try decode(page(points: [second, first], nowCounts: counts(70, 16, 22, 7))))
        let all = rows(built)
        XCTAssertEqual(all.map(\.title), ["Now", "Build 439", "Build 438"])
        XCTAssertEqual(all[2].cells[1].total, 17)
        XCTAssertEqual(all[2].cells[1].added, 2)
        XCTAssertEqual(all[1].cells[1].total, 16)
        XCTAssertEqual(all[1].cells[1].removed, 1)
        XCTAssertEqual(all[1].cells[2].total, 22)
        XCTAssertFalse(all[1].cells[2].isUnchanged, "One in and one out")
        XCTAssertEqual([all[1].cells[2].added, all[1].cells[2].removed], [1, 1])
        XCTAssertTrue(all[1].cells[0].isUnchanged)
        XCTAssertEqual(all[2].note, "2 changes")
        XCTAssertNil(all[1].remark, "Counted from the row below")
        XCTAssertTrue(all[1].spoken(doneHours: 48).contains("To test 22, 1 added, 1 removed"))
    }

    func testAnUnrecordedReleaseShowsNothingAndTheNextSaysWhereItCountsFrom() throws {
        let observed = point(
            "3", at: "2026-03-10T18:00:00.000Z", build: 441,
            changes: change(at: "2026-03-10T16:00:00.000Z", point: "1", skipped: 1))
        let missed = point("2", at: "2026-03-10T17:00:00.000Z", outcome: "failure", delivery: "none", build: 440,
                           observation: "missed")
        let older = point("1", at: "2026-03-10T16:00:00.000Z", build: 439)
        let all = rows(ledger(try decode(page(points: [observed, missed, older]))))
        XCTAssertEqual(all[2].mark, .failed)
        XCTAssertEqual(all[2].note, "failed")
        XCTAssertEqual(all[2].remark, "Not recorded")
        XCTAssertEqual(all[2].cells.map(\.total), [nil, nil, nil, nil])
        XCTAssertEqual(all[2].cells.map(\.added), [nil, nil, nil, nil])
        XCTAssertEqual(all[1].remark, "since Build 439, 1 not recorded")
        // Day one has figures but nothing to count from: no movements, not zero ones.
        XCTAssertEqual(all[3].cells[0].total, 70)
        XCTAssertNil(all[3].cells[0].added)
        XCTAssertFalse(all[3].cells[0].isUnchanged)
    }

    func testDeliveryIsSaidAsProvenOnly() throws {
        let points = [
            point("4", at: "2026-03-10T18:00:00.000Z", kind: "server", delivery: "unconfirmed", issues: 1),
            point("3", at: "2026-03-10T17:00:00.000Z", kind: "server", delivery: "none"),
            point("2", at: "2026-03-10T16:00:00.000Z", kind: "server", delivery: "live"),
            point("1", at: "2026-03-10T15:00:00.000Z", build: 451),
        ]
        let built = ledger(try decode(page(points: points)))
        let all = rows(built)
        XCTAssertEqual(all.map(\.mark), [.now, .unconfirmed, .unconfirmed, .server, .testflight])
        XCTAssertEqual(all[1].note, "unconfirmed · 1 change")
        XCTAssertEqual(all[2].note, "nothing deployed")
        XCTAssertEqual(built.days[0].facts, "1 build · 1 server · 1 unconfirmed")
        let timeline = try decode(page(points: points))
        XCTAssertEqual(timeline.days[0].points[3].stateWords, "Uploaded to TestFlight")
    }

    func testAQuietStretchAndAMissingRecordAreToldApart() throws {
        let points = [
            point("3", at: "2026-03-10T20:00:00.000Z", build: 3),
            point("2", at: "2026-03-10T14:00:00.000Z", build: 2),
            point("1", at: "2026-03-10T06:00:00.000Z", build: 1),
        ]
        let gap = #"[{"from":"2026-03-10T08:00:00.000Z","to":"2026-03-10T11:00:00.000Z"}]"#
        XCTAssertEqual(
            gaps(ledger(try decode(page(points: points, gaps: gap)))),
            ["6h without a release", "Not recorded Today 09:00\u{2013}12:00"])
    }

    func testTodayNamesItsStartWhenItIsOnlyNearMidnight() throws {
        let midnight = change(at: "2026-03-09T23:00:00.000Z", point: nil)
        let atMidnight = ledger(try decode(page(points: [], todayChanges: midnight)))
        XCTAssertNil(atMidnight.todayFrom)
        XCTAssertEqual(atMidnight.days[0].facts, "no release")
        let early = change(at: "2026-03-09T22:48:00.000Z", point: nil)
        let near = ledger(try decode(page(points: [], todayChanges: early)))
        XCTAssertEqual(near.todayFrom, "Mon 9 Mar 23:48")
        XCTAssertEqual(near.days[0].facts, "no release · from Mon 9 Mar 23:48")
        XCTAssertEqual(near.footnote, "Recorded since Sun 8 Mar 10:00.")
    }

    func testTheOverviewStandsInUntilTheTimelineAnswersAndItsMovesStayBesideTheirTotals() throws {
        let overview = try JSONDecoder().decode(FactoryOverview.self, from: Data("""
        {"project":{"id":"1","repo":"example/example"},"generatedAt":"2026-03-10T21:00:00Z","reconciledAt":null,\
        "reason":"request","stale":false,"doneWindowHours":48,"counts":{"needsDan":23,"working":38,"queued":70,\
        "done":7,"total":138,"awaitingTest":22},"items":[],"truncated":true,"drift":[]}
        """.utf8)).separatingTests()
        let before = FactoryTimelineCell.header(timeline: nil, overview: overview)
        XCTAssertEqual(before.map(\.total), [70, 38, 22, 7])
        XCTAssertEqual(before.map(\.added), [nil, nil, nil, nil])
        let today = change(
            at: "2026-03-09T23:00:00.000Z", point: nil, queued: group(62, 70, added: Array(1...8)),
            working: group(22, 30, added: Array(20...27)))
        let timeline = try decode(page(points: [], nowCounts: counts(70, 38, 22, 7), todayChanges: today))
        let header = FactoryTimelineCell.header(timeline: timeline, overview: overview)
        XCTAssertEqual(header.map(\.total), [70, 38, 22, 7])
        XCTAssertEqual(header[0].added, 8)
        XCTAssertNil(header[1].added, "Movements to another total are not shown beside this one")
        XCTAssertEqual(header[2].added, 0)
    }

    // MARK: - Loaded pages

    func testOlderPagesStayOnlyWhileTheyConnectToTheNewest() throws {
        let newest = try decode(page(
            points: [point("3", at: "2026-03-10T18:00:00.000Z"), point("2", at: "2026-03-10T17:00:00.000Z")],
            nextBefore: "2"))
        let older = try decode(page(points: [point("1", at: "2026-03-09T17:00:00.000Z")], date: "2026-03-09"))
        var feed = FactoryTimelineFeed()
        XCTAssertEqual(feed.display, .loading)
        feed.accept(newest, askedAt: now)
        feed.append(older, before: "9")
        XCTAssertEqual(feed.timeline?.pointIDs, ["3", "2"], "A page for another cursor is ignored")
        feed.append(older, before: "2")
        XCTAssertEqual(feed.timeline?.days.map(\.date), ["2026-03-10", "2026-03-09"])
        XCTAssertNil(feed.timeline?.nextBefore)
        // A newer first page that shares a release keeps the older days.
        let next = try decode(page(
            points: [point("4", at: "2026-03-10T19:00:00.000Z"), point("3", at: "2026-03-10T18:00:00.000Z")],
            nextBefore: "3"))
        feed.accept(next, askedAt: now.addingTimeInterval(60))
        XCTAssertEqual(feed.timeline?.days.flatMap { $0.points.map(\.id) }, ["4", "3", "2", "1"])
        XCTAssertNil(feed.timeline?.nextBefore)
        // One that shares none would leave a hole, so it stands alone.
        let far = try decode(page(points: [point("9", at: "2026-03-10T20:00:00.000Z")], nextBefore: "9"))
        feed.accept(far, askedAt: now.addingTimeInterval(120))
        XCTAssertEqual(feed.timeline?.pointIDs, ["9"])
        feed.accept(newest, askedAt: now)
        XCTAssertEqual(feed.timeline?.pointIDs, ["9"], "An older request never replaces a newer one")
    }

    func testAServerWithoutTheTimelineKeepsTheReleasesList() throws {
        var feed = FactoryTimelineFeed()
        feed.fail(asked: now)
        XCTAssertEqual(feed.display, .legacy)
        XCTAssertTrue(feed.failed)
        feed.accept(try decode(page(points: [])), askedAt: now.addingTimeInterval(1))
        XCTAssertEqual(feed.display, .timeline)
        feed.fail(asked: now.addingTimeInterval(2))
        XCTAssertEqual(feed.display, .timeline, "What was read stays")
        feed.markUnsupported()
        XCTAssertEqual(feed.display, .legacy)
        XCTAssertNil(feed.timeline)
        XCTAssertFalse(feed.failed)
    }

    // MARK: - Detail and the handoff to Overview

    private func detail(point: String = "null", now: String = "null", current: String = "ready",
                        next: Int? = nil, numbers: [Int] = [1]) throws -> FactoryTimelineDetail {
        let items = numbers.map { number in
            """
            {"number":\(number),"title":\(number == 3 ? "null" : "\"Factory Releases \u{2014} show item \(number)\""),\
            "url":"https://github.com/example/example/issues/\(number)",\
            "current":\(number == 1 ? #"{"group":"working","headline":"Working on it","stale":false}"# : "null"),\
            "devices":["iphone","backend"],"openedAt":"2026-03-09T08:00:00.000Z",\
            "builds":[{"pointId":"1","build":448,"at":"2026-03-10T10:00:00.000Z","outcome":"success",\
            "delivery":"uploaded"}],"servers":[{"pointId":"2","target":"Deploy","at":"2026-03-10T11:00:00.000Z",\
            "outcome":"success","delivery":"live"},{"pointId":"3","target":"Deploy","at":"2026-03-10T12:00:00.000Z",\
            "outcome":"failure","delivery":"none"}]}
            """
        }.joined(separator: ",")
        return try JSONDecoder().decode(FactoryTimelineDetail.self, from: Data("""
        {"project":{"id":"1","repo":"example/example"},"generatedAt":"2026-03-10T21:00:00.000Z",\
        "point":\(point),"now":\(now),"changes":\(change(
            at: "2026-03-10T16:00:00.000Z", point: "0", working: group(1, 1, added: [1], removed: [2]),
            done: group(1, 0, removed: [3]))),\
        "movements":[{"from":"queued","to":"working","count":1,"issues":[1]},\
        {"from":"working","to":"toTest","count":1,"issues":[2]},{"from":"done","to":"expired","count":1,"issues":[3]}],\
        "contents":{"status":"partial","reason":"Older commits are not read.","base":null,"head":"abc",\
        "commits":[{"sha":"a","title":"One","url":"https://github.com/example/example/commit/a","pr":1,"issues":[1]},\
        {"sha":"b","title":"Tidy","url":"https://github.com/example/example/commit/b","pr":null,"issues":null}]},\
        "itemsCurrent":"\(current)","items":[\(items)],\
        "itemsPage":{"offset":0,"limit":100,"total":3,"nextOffset":\(next.map(String.init) ?? "null")}}
        """.utf8))
    }

    private var nowJSON: String {
        #"{"id":"now-1","status":"ready","observedAt":null,"stale":false,"incomplete":false,"counts":null,"changes":null}"#
    }

    func testADetailNamesMovesContentsAndEachItemsDelivery() throws {
        let read = try detail(point: point("2", at: "2026-03-10T17:00:00.000Z", kind: "server", delivery: "live"),
                              numbers: [1, 2, 3])
        XCTAssertEqual(read.moveSections.map(\.id), ["queued-working", "working-toTest", "done-expired"])
        XCTAssertEqual(read.moveSections[2].to.title, "Older than 48 h")
        XCTAssertFalse(read.hasUnlistedMoves)
        XCTAssertEqual(read.releasedIssues, [1])
        XCTAssertEqual(read.unlinkedCommits.map(\.sha), ["b"])
        let facts = read.facts(for: read.items[0], now: now, timeZone: "Europe/Copenhagen", locale: locale)
        XCTAssertEqual(facts.title, "Show item 1")
        XCTAssertEqual(facts.devices, "iPhone + Backend")
        XCTAssertEqual(facts.now, "Working")
        XCTAssertEqual(facts.reported, "Mon 9 Mar")
        XCTAssertEqual(facts.builds, "448")
        XCTAssertEqual(facts.server, "live Today 12:00", "A later failed run takes nothing off the server")
        XCTAssertEqual(facts.url?.absoluteString, "https://github.com/example/example/issues/1")
        XCTAssertEqual(read.title(of: 3), "Issue #3")
        XCTAssertEqual(read.title(of: 99), "Issue #99")
        let unread = try detail(now: nowJSON, current: "unavailable", numbers: [2])
        XCTAssertEqual(
            unread.facts(for: unread.items[0], now: now, timeZone: nil, locale: locale).now, "Not known")
    }

    func testNowIsNeverMixedWithAnotherObservationAndLaterItemsJoinTheSameDetail() throws {
        var feed = FactoryTimelineDetailFeed()
        feed.accept(try detail(now: nowJSON), pointID: "now-2", askedAt: now)
        XCTAssertNil(feed.detail)
        XCTAssertEqual(feed.failure, .expired)
        feed.accept(try detail(now: nowJSON, next: 100), pointID: "now-1", askedAt: now)
        XCTAssertNil(feed.failure)
        feed.appendItems(try detail(point: point("5", at: "2026-03-10T17:00:00.000Z"), numbers: [9]))
        XCTAssertEqual(feed.detail?.items.map(\.number), [1])
        feed.appendItems(try detail(now: nowJSON, numbers: [1, 2]))
        XCTAssertEqual(feed.detail?.items.map(\.number), [1, 2])
        XCTAssertNil(feed.detail?.itemsPage?.nextOffset)
    }

    func testAReleasesItemOpensOnOverviewInTheGroupThatListsIt() throws {
        let overview = try JSONDecoder().decode(FactoryOverview.self, from: Data("""
        {"project":{"id":"1","repo":"example/example"},"generatedAt":"2026-03-10T21:00:00Z","reconciledAt":null,\
        "reason":"request","stale":false,"doneWindowHours":48,"counts":{"needsDan":0,"working":1,"queued":0,\
        "done":0,"total":1,"awaitingTest":0},"items":[{"issue":{"number":1,\
        "url":"https://github.com/example/example/issues/1","title":"One"},"taskId":null,"worker":null,\
        "priority":null,"area":null,"milestone":null,"phase":null,"tone":"working","headline":"Working on it",\
        "action":null,"steps":[],"pr":null,"rollout":null,"updatedAt":"2026-03-10T20:00:00Z",\
        "evidenceAt":"2026-03-10T20:00:00Z","stale":false}],"truncated":false,"drift":[]}
        """.utf8))
        var context = FactoryViewContext()
        context.open("1")
        // Overview's current group wins over where the release's observation had it.
        let listed = context.showInOverview(1, place: .toTest, report: overview, projectID: "1")
        XCTAssertEqual(listed, FactoryWorkFocus(projectID: "1", tone: .working, issue: 1))
        XCTAssertEqual(context.segment, .floor)
        XCTAssertEqual(context.expandedGroups, [.working])
        XCTAssertEqual(context.expandedIssue, 1)
        XCTAssertFalse(context.showsEarlier)
        let gone = context.showInOverview(3, place: nil, report: overview, projectID: "1")
        XCTAssertEqual(gone.tone, .done)
        XCTAssertTrue(context.showsEarlier, "Older closed work is listed under Done")
    }

    func testTitlesAndLinksAreCleanedAndKeptToTheRepository() {
        XCTAssertEqual(FactoryTimelineLedger.title("iPhone Mail: show drafts (#12)"), "Show drafts")
        XCTAssertEqual(FactoryTimelineLedger.title("#12 iPhone camera zoom"), "iPhone camera zoom")
        XCTAssertNotNil(FactoryTimelineLedger.githubURL("https://github.com/a/b/issues/1", repo: "a/b"))
        for bad in ["http://github.com/a/b/issues/1", "https://example.com/a/b/", "https://github.com/a/c/issues/1",
                    "https://github.com/a/b/../c"] {
            XCTAssertNil(FactoryTimelineLedger.githubURL(bad, repo: "a/b"), bad)
        }
    }

    func testAnUploadIsNamedOnlyFromACopyJustRead() throws {
        let releases = try JSONDecoder().decode(FactoryReleaseView.self, from: Data("""
        {"project":{"id":"1","name":"Example","repo":"example/example","defaultBranch":"main"},"releases":[],\
        "pullRequests":[],"workflowRuns":[{"id":"1","workflow":"Upload TestFlight build 452","trigger":"push",\
        "headSha":"abc","status":"in_progress","conclusion":null,"startedAt":"2026-03-10T20:50:00Z",\
        "completedAt":null,"releaseId":null,"pullRequestNumber":null,"taskId":null}],"deployments":[],"graph":null}
        """.utf8))
        XCTAssertEqual(FactoryTimelineLedger.uploadingBuilds(releases, askedAt: now, now: now), [452])
        XCTAssertEqual(
            FactoryTimelineLedger.uploadingBuilds(releases, askedAt: now.addingTimeInterval(-600), now: now), [])
    }

    // MARK: - Requests

    func testTheReadsAskForThePageOrDetailAndAServerWithoutThemSays404() async throws {
        let list = page(points: [])
        let scenario = Data("""
        {"version":1,"interactions":[
        {"method":"GET","path":"/api/factory/projects/1/release-timeline","query":{},\
        "response":{"statusCode":200,"body":\(list)}},
        {"method":"GET","path":"/api/factory/projects/1/release-timeline","query":{"before":"12"},\
        "response":{"statusCode":200,"body":\(list)}},
        {"method":"GET","path":"/api/factory/projects/1/release-timeline/now-1","query":{"offset":"100"},\
        "response":{"statusCode":410,"body":{"error":"Snapshot expired"}}},
        {"method":"GET","path":"/api/factory/projects/2/release-timeline","query":{},\
        "response":{"statusCode":404,"body":{"error":"Not found"}}}]}
        """.utf8)
        let client = JarvisFactoryClient(client: try JarvisClient(
            configuration: JarvisClientConfiguration(
                baseURL: URL(string: "https://fixture.invalid/api")!, retryPolicy: RetryPolicy(maximumRetries: 0)),
            transport: try FixtureTransport(scenario: scenario), tokenStore: NoTokens(),
            accessTokenProvider: FixtureToken()))
        let first = try await client.releaseTimeline(projectId: "1")
        XCTAssertEqual(first.now.id, "now-1")
        _ = try await client.releaseTimeline(projectId: "1", before: "12")
        do {
            _ = try await client.releaseTimelineDetail(projectId: "1", pointId: "now-1", offset: 100)
            XCTFail("410 is an error")
        } catch {
            XCTAssertEqual(error as? JarvisClientError, .httpStatus(410))
        }
        do {
            _ = try await client.releaseTimeline(projectId: "2")
            XCTFail("404 is an error")
        } catch {
            XCTAssertEqual(error as? JarvisClientError, .httpStatus(404))
        }
        do {
            _ = try await client.releaseTimelineDetail(projectId: "1", pointId: "a/b")
            XCTFail("An id may not reshape the path")
        } catch {
            XCTAssertEqual(error as? JarvisFactoryClientError, .invalidRequest)
        }
    }

    // MARK: - The backend's own fixture

    /// The server builder's fixture, read from the repository once the backend's side is in it.
    func testTheBackendsContractFixtureDecodes() throws {
        var root = URL(fileURLWithPath: #filePath)
        for _ in 0..<7 { root.deleteLastPathComponent() }
        let url = root.appendingPathComponent("packages/contracts/src/factory-release-timeline.fixtures.json")
        guard let data = try? Data(contentsOf: url) else {
            throw XCTSkip("The backend's fixture is not in this checkout yet")
        }
        struct Fixture: Decodable {
            let list: FactoryReleaseTimeline
            let point: FactoryTimelineDetail
            let now: FactoryTimelineDetail
        }
        let fixture = try JSONDecoder().decode(Fixture.self, from: data)
        let built = FactoryTimelineLedger(
            timeline: fixture.list, now: FactoryOverviewTime.date(fixture.list.generatedAt) ?? Date(), locale: locale)
        XCTAssertEqual(rows(built).count, fixture.list.days.reduce(1) { $0 + $1.points.count })
        XCTAssertEqual(rows(built).first?.detailID, fixture.list.now.id)
        var feed = FactoryTimelineDetailFeed()
        feed.accept(fixture.now, pointID: fixture.list.now.id ?? "", askedAt: Date())
        XCTAssertNotNil(feed.detail)
        for section in fixture.point.moveSections {
            for number in section.numbers { XCTAssertNotNil(fixture.point.item(number), "#\(number)") }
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

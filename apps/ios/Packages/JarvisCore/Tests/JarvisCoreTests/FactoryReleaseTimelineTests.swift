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
        let before = FactoryTimelineCell.header(timeline: nil, overview: overview, now: now)
        XCTAssertEqual(before.map(\.total), [70, 38, 22, 7])
        XCTAssertEqual(before.map(\.added), [nil, nil, nil, nil])
        let today = change(
            at: "2026-03-09T23:00:00.000Z", point: nil, queued: group(62, 70, added: Array(1...8)),
            working: group(22, 30, added: Array(20...27)))
        let timeline = try decode(page(points: [], nowCounts: counts(70, 38, 22, 7), todayChanges: today))
        let header = FactoryTimelineCell.header(timeline: timeline, overview: overview, now: now)
        XCTAssertEqual(header.map(\.total), [70, 38, 22, 7])
        XCTAssertEqual(header[0].added, 8)
        XCTAssertNil(header[1].added, "Movements to another total are not shown beside this one")
        XCTAssertEqual(header[2].added, 0)
    }

    func testFiguresFromEarlierAreNeverShownAsCurrent() throws {
        let today = change(at: "2026-03-09T23:00:00.000Z", point: nil, queued: group(14, 16, added: [1, 2]))
        let pending = try decode(page(points: [], nowCounts: "null", todayChanges: today))
        let header = FactoryTimelineCell.header(timeline: pending, overview: nil, now: now)
        XCTAssertEqual(header.map(\.total), [nil, nil, nil, nil], "A day's figures never stand in for Now")
        XCTAssertEqual(header.map(\.added), [nil, nil, nil, nil])
        XCTAssertEqual(ledger(pending).days[0].cells.map(\.total), [nil, nil, nil, nil])
        XCTAssertEqual(rows(ledger(pending))[0].cells.map(\.total), [nil, nil, nil, nil])
        // A copy kept from yesterday keeps its totals but not its day's movements.
        let kept = try decode(page(points: [], nowCounts: counts(16, 2, 2, 2), todayChanges: today))
        let next = now.addingTimeInterval(86_400)
        XCTAssertEqual(FactoryTimelineCell.header(timeline: kept, overview: nil, now: now)[0].added, 2)
        XCTAssertEqual(
            FactoryTimelineCell.header(timeline: kept, overview: nil, now: next).map(\.total), [16, 2, 2, 2])
        XCTAssertNil(FactoryTimelineCell.header(timeline: kept, overview: nil, now: next)[0].added)
        XCTAssertNil(FactoryTimelineLedger(timeline: kept, now: next, locale: locale).todayFrom)
        // An Overview stands in only before the timeline answers, and only while it is just made.
        let overview = try JSONDecoder().decode(FactoryOverview.self, from: Data("""
        {"project":{"id":"1","repo":"example/example"},"generatedAt":"2026-03-10T20:55:00Z","reconciledAt":null,\
        "reason":"request","stale":false,"doneWindowHours":48,"counts":{"needsDan":0,"working":38,"queued":70,\
        "done":7,"total":137,"awaitingTest":22},"items":[],"truncated":true,"drift":[]}
        """.utf8)).separatingTests()
        func totals(_ timeline: FactoryReleaseTimeline?, _ report: FactoryOverview?, at: Date) -> [Int?] {
            FactoryTimelineCell.header(timeline: timeline, overview: report, now: at).map(\.total)
        }
        XCTAssertEqual(totals(nil, overview, at: now), [70, 38, 22, 7])
        XCTAssertEqual(totals(pending, overview, at: now), [nil, nil, nil, nil])
        XCTAssertEqual(totals(nil, overview, at: next), [nil, nil, nil, nil])
        var unchecked = overview
        unchecked.stale = true
        XCTAssertEqual(totals(nil, unchecked, at: now), [nil, nil, nil, nil])
    }

    func testTheLedgerIsLaidOutOnceUntilSomethingItShowsChanges() throws {
        let timeline = try decode(page(points: [point("1", at: "2026-03-10T16:00:00.000Z", build: 1)]))
        var memo = FactoryTimelineLedgerMemo()
        let first = memo.ledger(for: timeline, uploading: [], now: now, locale: locale)
        XCTAssertEqual(memo.ledger(for: timeline, uploading: [], now: now.addingTimeInterval(60), locale: locale), first)
        XCTAssertEqual(memo.builds, 1)
        _ = memo.ledger(for: timeline, uploading: [2], now: now, locale: locale)
        _ = memo.ledger(for: timeline, uploading: [2], now: now.addingTimeInterval(86_400), locale: locale)
        XCTAssertEqual(memo.builds, 3, "An upload and a new day change what is written")
    }

    // MARK: - An item on its way from a release to Overview

    private func report(
        _ items: [(number: Int, tone: String)], truncated: Bool = false, repo: String = "example/example",
        section: String? = nil
    ) throws -> FactoryOverview {
        let listed = items.map { item in
            """
            {"issue":{"number":\(item.number),"url":"https://github.com/example/example/issues/\(item.number)",\
            "title":"Item"},"taskId":null,"worker":null,"priority":null,"area":null,"milestone":null,"phase":null,\
            "tone":"\(item.tone)","headline":"Item","action":null,"steps":[],"pr":null,"rollout":null,\
            "queueSection":\(section.map { "\"\($0)\"" } ?? "null"),\
            "updatedAt":"2026-03-10T20:00:00Z","evidenceAt":"2026-03-10T20:00:00Z","stale":false}
            """
        }.joined(separator: ",")
        return try JSONDecoder().decode(FactoryOverview.self, from: Data("""
        {"project":{"id":"1","repo":"\(repo)"},"generatedAt":"2026-03-10T21:00:00Z","reconciledAt":null,\
        "reason":"request","stale":false,"doneWindowHours":48,"counts":{"needsDan":0,"working":0,"queued":0,\
        "done":0,"total":0,"awaitingTest":0},"items":[\(listed)],"truncated":\(truncated),"drift":[]}
        """.utf8))
    }

    private func board(
        _ column: String, issue: Int, task: String? = nil, repo: String = "example/example"
    ) throws -> FactoryBoard {
        let linked = task.map { id in
            #"{"id":"\#(id)","state":"Done","agent":"copilot","activity":null,"attemptCount":1,"branch":null,"# +
                #""startedAt":null,"latestSessionEndReason":null}"#
        } ?? "null"
        return try JSONDecoder().decode(FactoryBoard.self, from: Data("""
        {"project":{"id":"1","repo":"\(repo)"},"fetchedAt":"2026-03-10T21:00:00Z","stale":false,\
        "columns":[{"id":"\(column)","cards":[{"issue":{"number":\(issue),\
        "url":"https://github.com/example/example/issues/\(issue)","title":"Old","taskCode":null,"labels":[],\
        "worker":null,"state":"closed","updatedAt":"2026-03-01T00:00:00Z","closedAt":"2026-03-01T00:00:00Z",\
        "blockedBy":[]},"pr":null,"task":\(linked)}]}]}
        """.utf8))
    }

    func testAnItemOlderThanTheReportIsOpenedFromTheBoardOnceItIsRead() throws {
        var reveal = FactoryIssueReveal(projectID: "1", repo: "example/example", issue: 402, since: now)
        let listed = try report([(1, "working")])
        func status(_ board: FactoryBoard?, confirmed: Bool = true) -> FactoryIssueReveal.Status {
            reveal.status(report: listed, board: board, answered: true, confirmed: confirmed)
        }
        // Nothing is decided from the kept copy alone, and the Board is read only once the report read ended.
        XCTAssertEqual(
            reveal.status(report: listed, board: nil, answered: false, confirmed: false),
            .init(row: nil, isConfirmed: false, needsBoard: false, isSettled: false))
        XCTAssertEqual(status(nil), .init(row: nil, isConfirmed: false, needsBoard: true, isSettled: false))
        let done = try board("done", issue: 402, task: "77")
        reveal.boardRead = true
        let found = status(done)
        XCTAssertTrue(found.isSettled && found.isConfirmed)
        guard case .beyond(let row) = found.row else { return XCTFail("Not found on the Board") }
        var context = FactoryViewContext()
        context.open("1")
        context.showInOverview(402, place: .expired, report: listed, projectID: "1")
        XCTAssertNil(context.focus, "No group says it has nothing while the item is elsewhere")
        context.show(.beyond(row), issue: 402, report: listed, projectID: "1")
        XCTAssertTrue(context.expandedGroups.contains(.done))
        XCTAssertTrue(context.showsEarlier)
        XCTAssertEqual(context.expandedTaskID, "77")
        XCTAssertEqual(context.revealedIssue, 402)
        // A long list leaves an open one out.
        context.show(
            .beyond(try XCTUnwrap(try board("in_progress", issue: 402).beyond(listed).open.first)), issue: 402,
            report: try report([], truncated: true), projectID: "1")
        XCTAssertTrue(context.showsUnlisted)
        XCTAssertEqual(status(try board("done", issue: 9)).row, .outside)
        XCTAssertEqual(status(try board("done", issue: 9), confirmed: false).row, .unread, "Not said to be gone")
        // A failed Board read confirms nothing, so a kept card is only where it was.
        reveal.boardRead = false
        XCTAssertFalse(status(done).isConfirmed)
        XCTAssertEqual(status(nil).row, .unread)
    }

    func testAMovedRepositoryNeverOpensTheOldRepositorysIssue() throws {
        var reveal = FactoryIssueReveal(projectID: "1", repo: "example/moved", issue: 402, since: now)
        reveal.boardRead = false
        let old = try report([(402, "working")])
        let status = reveal.status(
            report: old, board: try board("done", issue: 402, task: "77"), answered: true, confirmed: false)
        XCTAssertEqual(status, .init(row: .unread, isConfirmed: false, needsBoard: false, isSettled: true))
        reveal.boardRead = true
        let moved = try report([], repo: "example/moved")
        XCTAssertEqual(
            reveal.status(
                report: moved, board: try board("done", issue: 9, repo: "example/moved"), answered: true,
                confirmed: true).row,
            .outside)
    }

    func testAMoveWithinQueuedIsANewPlace() throws {
        let reveal = FactoryIssueReveal(projectID: "1", repo: "example/example", issue: 1, since: now)
        func row(_ section: String) throws -> FactoryIssueReveal.Row? {
            reveal.status(
                report: try report([(1, "queued")], section: section), board: nil, answered: true, confirmed: true).row
        }
        XCTAssertEqual(try row("ready"), .listed(.queued, queue: .ready))
        XCTAssertEqual(try row("backlog"), .listed(.queued, queue: .backlog))
        var context = FactoryViewContext()
        context.show(try XCTUnwrap(row("backlog")), issue: 1, report: nil, projectID: "1")
        XCTAssertTrue(context.expandedQueue.contains(.backlog))
        XCTAssertEqual(context.expandedIssue, 1)
    }

    func testAnotherRepositorysRowWithTheSameNumberIsNotOpenedWhileWaiting() throws {
        var context = FactoryViewContext()
        context.open("1")
        context.expandedIssue = 402
        // Only a report of another repository is on screen, which the store passes on as none.
        context.showInOverview(402, place: .working, report: nil, projectID: "1")
        XCTAssertNil(context.expandedIssue)
        XCTAssertNil(context.revealedIssue)
        XCTAssertTrue(context.expandedGroups.contains(.working))
        context.show(.listed(.working), issue: 402, report: try report([(402, "working")]), projectID: "1")
        XCTAssertEqual(context.expandedIssue, 402)
    }

    func testADelayedReportMovesTheItemToTheGroupThatListsItNow() throws {
        let reveal = FactoryIssueReveal(projectID: "1", repo: "example/example", issue: 1, since: now)
        func status(_ tone: String, answered: Bool, confirmed: Bool) throws -> FactoryIssueReveal.Status {
            reveal.status(report: try report([(1, tone)]), board: nil, answered: answered, confirmed: confirmed)
        }
        XCTAssertEqual(
            try status("working", answered: false, confirmed: false),
            .init(row: .listed(.working), isConfirmed: false, needsBoard: false, isSettled: false))
        XCTAssertEqual(
            try status("test", answered: true, confirmed: true),
            .init(row: .listed(.test), isConfirmed: true, needsBoard: false, isSettled: true))
        XCTAssertFalse(
            try status("working", answered: true, confirmed: false).isConfirmed, "A failed read is not current")
        var context = FactoryViewContext()
        context.showInOverview(1, place: .working, report: try report([(1, "working")]), projectID: "1")
        context.show(.listed(.test), issue: 1, report: try report([(1, "test")]), projectID: "1")
        XCTAssertEqual(context.expandedGroups, [.test])
        XCTAssertEqual(context.expandedIssue, 1)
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
        XCTAssertEqual(feed.display, .failed, "Only a server without the timeline gets the releases list")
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

    func testChangedIdsReplaceTheLoadedPagesWithoutBlankingThem() throws {
        let loaded = try decode(page(points: [point("2", at: "2026-03-10T17:00:00.000Z")], nextBefore: "2"))
        let renumbered = try decode(page(points: [point("7", at: "2026-03-10T17:00:00.000Z")]))
        var feed = FactoryTimelineFeed()
        feed.accept(loaded, askedAt: now)
        feed.dropPages(at: now.addingTimeInterval(10))
        XCTAssertEqual(feed.timeline?.pointIDs, ["2"])
        XCTAssertGreaterThanOrEqual(feed.required(now: now), now.addingTimeInterval(10))
        feed.accept(renumbered, askedAt: now.addingTimeInterval(11))
        XCTAssertEqual(feed.timeline?.pointIDs, ["7"])
        XCTAssertNil(feed.timeline?.nextBefore)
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

    func testAnOlderReadNeverReplacesANewerOneAndMovedItemsAreSaidToBeOld() throws {
        var feed = FactoryTimelineDetailFeed()
        feed.accept(try detail(now: nowJSON, numbers: [1]), pointID: "now-1", askedAt: now)
        XCTAssertFalse(feed.isOutdated(changedAt: nil))
        XCTAssertFalse(feed.isOutdated(changedAt: now.addingTimeInterval(-1)))
        XCTAssertTrue(feed.isOutdated(changedAt: now.addingTimeInterval(1)))
        feed.accept(try detail(now: nowJSON, numbers: [2]), pointID: "now-1", askedAt: now.addingTimeInterval(-5))
        feed.fail(.failed, askedAt: now.addingTimeInterval(-5))
        feed.appendItems(try detail(now: nowJSON, numbers: [3]), askedAt: now.addingTimeInterval(-5))
        XCTAssertEqual(feed.detail?.items.map(\.number), [1])
        XCTAssertNil(feed.failure)
        // A newer read that fails leaves the pinned observation on screen.
        feed.fail(.expired, askedAt: now.addingTimeInterval(5))
        XCTAssertEqual(feed.detail?.now?.id, "now-1")
        XCTAssertEqual(feed.failure, .expired)
    }

    func testPendingPartialAndUnconfirmedContentsAreSaidWithTheServersReason() throws {
        func carried(_ status: String, reason: String, delivery: String = "live") throws -> FactoryTimelineDetail {
            try JSONDecoder().decode(FactoryTimelineDetail.self, from: Data("""
            {"project":{"id":"1","repo":"example/example"},"generatedAt":"2026-03-10T21:00:00.000Z",\
            "point":\(point("2", at: "2026-03-10T17:00:00.000Z", kind: "server", delivery: delivery)),"now":null,\
            "changes":null,"movements":[],"contents":{"status":"\(status)","reason":"\(reason)","base":null,\
            "head":null,"commits":[]},"itemsCurrent":"ready","items":[],"itemsPage":null}
            """.utf8))
        }
        let waiting = try carried("pending", reason: "Waiting on an earlier delivery.")
        XCTAssertEqual(waiting.carriedNote, "Still reading what it carried. Waiting on an earlier delivery.")
        XCTAssertNil(waiting.carriedCount, "Not read is not none")
        let partial = try carried("partial", reason: "Some commits could not be read.")
        XCTAssertEqual(partial.carriedNote, "May be incomplete. Some commits could not be read.")
        XCTAssertNil(partial.carriedCount)
        XCTAssertNil(partial.point?.issueCount)
        XCTAssertEqual(try carried("complete", reason: "").carriedCount, 0)
        let unfamiliar = point("3", at: "2026-03-10T17:00:00.000Z", kind: "server", delivery: "unconfirmed")
            .replacingOccurrences(of: "\"deliveryDetail\":\"\"", with: "\"deliveryDetail\":\"Job not recognised\"")
        let read = try JSONDecoder().decode(FactoryTimelinePoint.self, from: Data(unfamiliar.utf8))
        XCTAssertEqual(read.stateWords, "Job not recognised")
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
        context.showInOverview(1, place: .toTest, report: overview, projectID: "1")
        XCTAssertEqual(context.focus, FactoryWorkFocus(projectID: "1", tone: .working, issue: 1))
        XCTAssertEqual(context.segment, .floor)
        XCTAssertEqual(context.expandedGroups, [.working])
        XCTAssertEqual(context.expandedIssue, 1)
        // Until the Board is read, an unlisted item opens where the release had it.
        context.showInOverview(3, place: nil, report: overview, projectID: "1")
        XCTAssertNil(context.focus)
        XCTAssertEqual(context.expandedGroups, [.working, .done])
        XCTAssertEqual(context.revealedIssue, 3)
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

    // MARK: - The release widgets

    private var widgetTimeline: FactoryReleaseTimeline {
        get throws {
            let today = change(at: "2026-03-09T23:00:00.000Z", point: nil, working: group(15, 17, added: [1, 2]))
            let points = (1...12).reversed().map { number in
                point(
                    String(number), at: String(format: "2026-03-10T%02d:00:00.000Z", number + 5), build: 400 + number,
                    changes: number == 12
                        ? change(at: "2026-03-10T16:00:00.000Z", point: "11", working: group(18, 17, removed: [3]))
                        : nil)
            }
            return try decode(page(points: points, todayChanges: today))
        }
    }

    func testTheWidgetsShowThePagesOwnRows() throws {
        let timeline = try widgetTimeline
        let data = JarvisReleaseWidgetData(timeline: timeline)
        let page = rows(ledger(timeline))
        XCTAssertEqual(data.releases.count, JarvisReleaseWidgetData.releaseLimit)
        XCTAssertEqual(data.releases.map(\.name), page.dropFirst().prefix(10).map(\.title))
        XCTAssertEqual(data.releases[0].figures.map(\.total), page[1].cells.map(\.total))
        XCTAssertEqual(data.releases[0].figures[1].removed, 1)
        XCTAssertEqual(data.now.map(\.total), [70, 17, 22, 7])
        XCTAssertEqual(data.today[1], .init(total: 17, added: 2, removed: 0))
        XCTAssertEqual(data.observedAt, FactoryOverviewTime.date("2026-03-10T20:59:00.000Z"))
        XCTAssertNil(data.todayFrom)
        // The next day keeps the totals, names weekdays and drops the day's movements.
        let next = now.addingTimeInterval(86_400)
        XCTAssertEqual(data.asOf(at: now, locale: locale), "21:59")
        XCTAssertEqual(data.asOf(at: next, locale: locale), "Tue 21:59")
        XCTAssertEqual(data.when(data.releases[0], at: next, locale: locale), "Tue")
        XCTAssertEqual(data.today(at: next)[1], .init(total: 17))
        XCTAssertEqual(data.todayTitle(at: next), "Today")
    }

    func testAnOlderOrFailedReadNeverReplacesTheWidgetsFigures() throws {
        let data = JarvisReleaseWidgetData(timeline: try widgetTimeline, askedAt: now)
        func reading(repo: String, observed: TimeInterval = 0, asked: TimeInterval) -> JarvisReleaseWidgetData {
            JarvisReleaseWidgetData(
                projectID: data.projectID, doneHours: 48, timeZone: data.timeZone,
                observedAt: data.observedAt.addingTimeInterval(observed), isServerStale: false, now: [], today: [],
                day: data.day, todayFrom: nil, releases: [], repo: repo, askedAt: now.addingTimeInterval(asked))
        }
        func section(
            _ read: JarvisReleaseWidgetData.Read,
            over stored: JarvisWidgetSnapshot.Section<JarvisReleaseWidgetData>
        ) -> JarvisWidgetSnapshot.Section<JarvisReleaseWidgetData> {
            JarvisReleaseWidgetData.section(after: read, over: stored)
        }
        let shown = section(.reading(data), over: .init())
        // The later request wins, as on the Releases page, and an earlier one changes nothing.
        let later = reading(repo: "example/example", observed: -60, asked: 5)
        XCTAssertEqual(section(.reading(later), over: shown).value, later)
        XCTAssertEqual(section(.reading(reading(repo: "example/example", observed: 60, asked: -5)), over: shown), shown)
        // The project moved: a later read wins although it observed earlier, and a late old one changes nothing.
        let moved = reading(repo: "example/moved", observed: -3_600, asked: 10)
        let after = section(.reading(moved), over: shown)
        XCTAssertEqual(after.value, moved)
        XCTAssertEqual(section(.reading(reading(repo: "example/example", observed: 60, asked: 5)), over: after), after)
        // A temporary failure keeps this repository's figures, never another's, and an earlier one says nothing.
        let failed = section(
            .failed(projectID: "1", repo: nil, isOffline: true, askedAt: now.addingTimeInterval(20)), over: after)
        XCTAssertEqual(failed, .init(status: .offline, value: moved))
        let other = section(
            .failed(projectID: "1", repo: "example/other", isOffline: false, askedAt: now.addingTimeInterval(20)),
            over: after)
        XCTAssertNil(other.value)
        XCTAssertEqual(section(.reading(moved), over: other), other, "Nor does an earlier read bring them back")
        XCTAssertEqual(section(.unavailable(askedAt: now.addingTimeInterval(5)), over: after), after)
        let removed = section(.unavailable(askedAt: now.addingTimeInterval(20)), over: after)
        XCTAssertNil(removed.value)
        XCTAssertEqual(section(.reading(moved), over: removed), removed, "An earlier read does not undo a removal")
        let back = reading(repo: "example/moved", asked: 30)
        XCTAssertEqual(section(.reading(back), over: removed), .init(status: .ok, value: back))
    }

    func testAnUnknownNowIsReplacedByTheNextAnswerAlthoughItsObservationIsEarlier() throws {
        let json = page(points: [])
        let unknown = page(points: [], nowCounts: "null").replacingOccurrences(
            of: #""status":"ready","observedAt":"2026-03-10T20:59:00.000Z""#,
            with: #""status":"unavailable","observedAt":null"#)
        let next = json
            .replacingOccurrences(of: #""generatedAt":"2026-03-10T21:00"#, with: #""generatedAt":"2026-03-10T21:01"#)
            .replacingOccurrences(of: "2026-03-10T20:59", with: "2026-03-10T20:55")
        let first = JarvisReleaseWidgetData(timeline: try decode(unknown))
        let second = JarvisReleaseWidgetData(timeline: try decode(next))
        XCTAssertGreaterThan(first.observedAt, second.observedAt)
        let shown = JarvisReleaseWidgetData.section(after: .reading(first), over: .init())
        XCTAssertTrue(try XCTUnwrap(shown.value).now.allSatisfy { $0.total == nil })
        let recovered = JarvisReleaseWidgetData.section(after: .reading(second), over: shown)
        XCTAssertEqual(recovered.value?.now.map(\.total), [70, 17, 22, 7])
        XCTAssertEqual(
            JarvisReleaseWidgetData.section(after: .reading(first), over: recovered), recovered,
            "The earlier answer does not undo it")
    }

    func testTheWidgetsTurnTheDayAtTheProjectsMidnightWhateverZoneThePhoneIsIn() throws {
        let data = JarvisReleaseWidgetData(timeline: try widgetTimeline, askedAt: now)
        var phone = Calendar(identifier: .gregorian)
        phone.timeZone = try XCTUnwrap(TimeZone(identifier: "America/New_York"))
        let midnight = try XCTUnwrap(FactoryOverviewTime.date("2026-03-10T23:00:00.000Z"))
        let plan = JarvisWidgetTimeline.plan(
            for: .snapshot(JarvisWidgetSnapshot(releases: .init(status: .ok, value: data))), topic: .releases,
            now: midnight.addingTimeInterval(-300), calendar: phone)
        let turned = try XCTUnwrap(plan.entries.first { $0.date == midnight })
        guard case .content(let shown, _) = turned.releases else { return XCTFail("No figures") }
        XCTAssertNil(shown.today(at: turned.date)[1].added)
        XCTAssertEqual(shown.today(at: midnight.addingTimeInterval(-1))[1].added, 2)
    }

    func testWithdrawnAccessRemovesWidgetFiguresAndOnlyWithdrawnAccess() {
        func read(_ error: any Error, revoked: Bool = false) -> JarvisReleaseWidgetData.Read? {
            .failure(error, projectID: "1", repo: nil, askedAt: now, isOffline: false, isRevoked: revoked)
        }
        for error in [JarvisClientError.notOwner, .httpStatus(403), .httpStatus(404), .httpStatus(410)] {
            XCTAssertEqual(read(error), .unavailable(askedAt: now), "\(error)")
        }
        for error in [JarvisClientError.networkFailure, .serviceUnavailable, .timedOut, .httpStatus(502)] {
            XCTAssertEqual(read(error), .failed(projectID: "1", repo: nil, isOffline: false, askedAt: now), "\(error)")
        }
        XCTAssertNil(read(JarvisClientError.tokenStoreFailure), "Locked, so nothing is known")
        XCTAssertNil(read(JarvisClientError.signInRequired))
        XCTAssertEqual(read(JarvisClientError.signInRequired, revoked: true), .unavailable(askedAt: now))
    }

    func testARefusedProjectListTakesEveryFactoryFigureAndNoReadAskedBeforeItBringsThemBack() throws {
        func releases(asked: TimeInterval) throws -> JarvisReleaseWidgetData.Read {
            .reading(JarvisReleaseWidgetData(timeline: try widgetTimeline, askedAt: now.addingTimeInterval(asked)))
        }
        // The widgets read at `now`; the page, showing an older list, is refused 30 seconds later.
        var snapshot = JarvisWidgetSnapshot(
            factory: .init(status: .ok, value: JarvisFactoryWidgetData(
                generatedAt: now, lastDay: now, running: 1, awaiting: 2, review: 0, failed: 0, doneLast7Days: [],
                tasks: [])),
            home: .init(status: .ok, value: JarvisHomeWidgetData(generatedAt: now, approvals: 2, running: 1, tests: 3)),
            delivery: .init(status: .ok, value: JarvisDeliveryWidgetData(
                generatedAt: now, needsDan: 2, working: 0, queued: 0, done: 0, items: [])),
            releases: JarvisReleaseWidgetData.section(after: try releases(asked: 0), over: .init()))
        snapshot.withdrawFactory(refusedAt: now.addingTimeInterval(30))
        XCTAssertNil(snapshot.releases.value)
        XCTAssertEqual(snapshot.factory, .init(status: .error))
        XCTAssertEqual(snapshot.home, .init(status: .error))
        XCTAssertEqual(snapshot.delivery, .init(status: .error))
        snapshot.releases = JarvisReleaseWidgetData.section(after: try releases(asked: 29), over: snapshot.releases)
        XCTAssertNil(snapshot.releases.value, "A response still on its way at the refusal")
        snapshot.releases = JarvisReleaseWidgetData.section(after: try releases(asked: 31), over: snapshot.releases)
        XCTAssertNotNil(snapshot.releases.value, "A new authorized read")

        for error in [JarvisClientError.notOwner, .httpStatus(403), .httpStatus(404), .httpStatus(410)] {
            XCTAssertTrue(JarvisReadFailure.confirmsLoss(error), "\(error)")
        }
        for error in [JarvisClientError.networkFailure, .timedOut, .tokenStoreFailure, .signInRequired] {
            XCTAssertFalse(JarvisReadFailure.confirmsLoss(error), "\(error)")
        }
    }

    func testADelayedReadCannotBringBackRemovedFiguresAfterTheSnapshotIsReloaded() throws {
        let shown = JarvisReleaseWidgetData(timeline: try widgetTimeline, askedAt: now)
        func answer(asked: TimeInterval, observed: TimeInterval = 0, total: Int) -> JarvisReleaseWidgetData {
            JarvisReleaseWidgetData(
                projectID: shown.projectID, doneHours: 48, timeZone: shown.timeZone,
                observedAt: shown.observedAt.addingTimeInterval(observed), isServerStale: false,
                now: [.init(total: total)], today: [], day: shown.day, todayFrom: nil, releases: [],
                repo: shown.repo, askedAt: now.addingTimeInterval(asked))
        }
        // Every publication starts from the copy saved on the phone.
        func publish(
            _ read: JarvisReleaseWidgetData.Read,
            over stored: JarvisWidgetSnapshot.Section<JarvisReleaseWidgetData>
        ) throws -> JarvisWidgetSnapshot.Section<JarvisReleaseWidgetData> {
            let snapshot = JarvisWidgetSnapshot(releases: JarvisReleaseWidgetData.section(after: read, over: stored))
            return try JSONDecoder().decode(JarvisWidgetSnapshot.self, from: JSONEncoder().encode(snapshot)).releases
        }
        var section = try publish(.reading(shown), over: .init())
        section = try publish(.unavailable(askedAt: now.addingTimeInterval(30)), over: section)
        section = try publish(.reading(answer(asked: 20, total: 7)), over: section)
        XCTAssertNil(section.value)
        section = try publish(.reading(answer(asked: 40, observed: -3_600, total: 9)), over: section)
        XCTAssertEqual(section.value?.now.first?.total, 9, "A later check is taken, however old its observation")
    }

    func testReleaseWidgetsOpenReleasesAndOlderSnapshotsStillRead() throws {
        let url = JarvisWidgetLink.url(forReleases: "7")
        XCTAssertEqual(JarvisWidgetLink.releasesProject(for: url), "7")
        XCTAssertEqual(JarvisWidgetLink.destination(for: url), .softwareFactory)
        XCTAssertTrue(JarvisWidgetLink.opensReleases(JarvisWidgetLink.url(for: .releases)))
        XCTAssertNil(JarvisWidgetLink.factoryFocus(for: url))
        // A widget already on the Home Screen keeps its kind, so it turns into the new one.
        XCTAssertEqual(JarvisWidgetKind.releasesSmall.rawValue, "jarvis.widget.delivery.small")
        var snapshot = try XCTUnwrap(JSONSerialization.jsonObject(
            with: try JSONEncoder().encode(JarvisWidgetSnapshot())) as? [String: Any])
        snapshot.removeValue(forKey: "releases")
        let read = try JSONDecoder().decode(
            JarvisWidgetSnapshot.self, from: try JSONSerialization.data(withJSONObject: snapshot))
        XCTAssertNil(read.releases.value)
        // A copy saved before the request and removal times were kept still reads.
        let older = JarvisWidgetSnapshot(releases: .init(
            status: .ok, value: JarvisReleaseWidgetData(timeline: try widgetTimeline, askedAt: now)))
        var saved = try XCTUnwrap(
            JSONSerialization.jsonObject(with: try JSONEncoder().encode(older)) as? [String: Any])
        var section = try XCTUnwrap(saved["releases"] as? [String: Any])
        var value = try XCTUnwrap(section["value"] as? [String: Any])
        for key in ["repo", "askedAt", "generatedAt"] { value.removeValue(forKey: key) }
        section["value"] = value
        section.removeValue(forKey: "removedAt")
        saved["releases"] = section
        let kept = try JSONDecoder().decode(
            JarvisWidgetSnapshot.self, from: try JSONSerialization.data(withJSONObject: saved))
        XCTAssertEqual(kept.releases.value?.observedAt, older.releases.value?.observedAt)
        XCTAssertNil(kept.releases.value?.askedAt)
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
        // An item that reached users both ways names its build and its server release.
        let both = try XCTUnwrap(fixture.point.item(202))
        let facts = fixture.point.facts(
            for: both, now: FactoryOverviewTime.date(fixture.point.generatedAt) ?? Date(), timeZone: nil,
            locale: locale)
        XCTAssertEqual(facts.builds, "412")
        XCTAssertTrue(facts.server.hasPrefix("live "), facts.server)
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

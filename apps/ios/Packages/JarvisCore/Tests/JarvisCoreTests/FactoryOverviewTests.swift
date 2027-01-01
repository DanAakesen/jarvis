import XCTest
@testable import JarvisCore

final class FactoryOverviewTests: XCTestCase {
    private func steps(_ states: [String]) -> String {
        let ids = ["queued", "coding", "pull_request", "checks", "review", "merged", "released"]
        return "[" + zip(ids, states).map { "{\"id\":\"\($0)\",\"state\":\"\($1)\",\"detail\":null}" }.joined(separator: ",") + "]"
    }

    private func item(
        _ number: Int, tone: String, action: String? = nil, priority: String = "null", steps stepList: String? = nil,
        rollout: String = "null", area: String = "null", pr: String = "null", awaitingTest: Bool = false,
        section: String? = nil
    ) -> String {
        let actionJSON = action.map { "\"\($0)\"" } ?? "null"
        let stepJSON = stepList ?? steps(Array(repeating: "pending", count: 7))
        let flag = (awaitingTest ? ",\"awaitingTest\":true" : "")
            + (section.map { ",\"queueSection\":\"\($0)\"" } ?? "")
        return """
        {"issue":{"number":\(number),"url":"https://github.com/example/example/issues/\(number)","title":"Issue \(number)"},\
        "taskId":null,"worker":"CopilotLocal","priority":\(priority),"area":\(area),"milestone":null,"phase":null,\
        "tone":"\(tone)","headline":"Headline \(number)","action":\(actionJSON),"steps":\(stepJSON),"pr":\(pr),\
        "rollout":\(rollout),"updatedAt":"2026-03-10T12:00:00Z","evidenceAt":"2026-03-10T12:00:00Z","stale":false\(flag)}
        """
    }

    private func overview(
        items: [String], counts: (Int, Int, Int, Int), total declaredTotal: Int? = nil, awaitingTest: Int? = nil,
        truncated: Bool = false, project: String = "1"
    ) -> Data {
        let total = declaredTotal ?? counts.0 + counts.1 + counts.2 + counts.3
        let tests = awaitingTest.map { ",\"awaitingTest\":\($0)" } ?? ""
        return Data("""
        {"project":{"id":"\(project)","repo":"example/example"},"generatedAt":"2026-03-10T12:00:00Z","reconciledAt":null,\
        "reason":"request","stale":false,"doneWindowHours":72,\
        "counts":{"needsDan":\(counts.0),"working":\(counts.1),"queued":\(counts.2),"done":\(counts.3),\
        "total":\(total)\(tests)},"items":[\(items.joined(separator: ","))],"truncated":\(truncated),"drift":[]}
        """.utf8)
    }

    private func parse(_ body: Data, status: Int = 200, project: String = "1") throws -> FactoryOverview {
        try JarvisFactoryClient.parseOverview(HTTPResponse(statusCode: status, body: body), projectId: project)
    }

    func testPendingDeploymentAfterTheWorkerExitedIsStillWorkingAndNamesTheStep() throws {
        let pendingRollout = """
        {"status":"pending","basis":"exact","sha":null,"detail":"Deploy is running"}
        """
        let working = item(
            7, tone: "working",
            steps: steps(["complete", "complete", "complete", "complete", "complete", "complete", "current"]),
            rollout: pendingRollout
        )
        let value = try parse(overview(items: [working], counts: (0, 1, 0, 0)))
        let row = try XCTUnwrap(value.items.first)
        XCTAssertEqual(row.tone, .working)
        XCTAssertEqual(row.rollout?.status, .pending)
        XCTAssertEqual(row.activeStep?.id, .released)
        XCTAssertEqual(row.completedSteps, 6)
        XCTAssertEqual(FactoryOverviewCopy.progress(row), "Step 7 of 7: Released")
        XCTAssertEqual(FactoryOverviewCopy.rollout(.pending), "Deploying")
    }

    func testNeedsDanCarriesTheActionAndIsTheOnlyRedState() throws {
        let blocked = item(
            3, tone: "needs_dan", action: "Decide", priority: "\"high\"",
            steps: steps(["complete", "complete", "needs_dan", "pending", "pending", "pending", "pending"]),
            area: "{\"name\":\"daily\",\"source\":\"label\"}"
        )
        let value = try parse(overview(items: [blocked, item(4, tone: "queued")], counts: (1, 0, 1, 0)))
        XCTAssertEqual(value.attention?.issue.number, 3)
        XCTAssertEqual(value.items(in: .needsDan).first?.activeStep?.state, .needsDan)
        XCTAssertEqual(value.items.first?.priority, .high)
        XCTAssertEqual(value.items.first?.area?.name, "daily")
        XCTAssertTrue(FactoryOverviewPriority.high < .low)
    }

    func testAttentionFallsBackToWorkingThenNothing() throws {
        let value = try parse(overview(items: [item(1, tone: "working"), item(2, tone: "queued")], counts: (0, 1, 1, 0)))
        XCTAssertEqual(value.attention?.issue.number, 1)
        let quiet = try parse(overview(items: [item(2, tone: "queued")], counts: (0, 0, 1, 0)))
        XCTAssertNil(quiet.attention)
    }

    func testPayloadsThatContradictThemselvesAreRejected() {
        // Counts that do not add up, an action on a non-red row and a red row without one.
        XCTAssertThrowsError(try parse(overview(items: [item(1, tone: "queued")], counts: (0, 0, 1, 0), total: 2)))
        XCTAssertThrowsError(try parse(overview(items: [item(1, tone: "queued", action: "Decide")], counts: (0, 0, 1, 0))))
        XCTAssertThrowsError(try parse(overview(items: [item(1, tone: "needs_dan")], counts: (1, 0, 0, 0))))
        // Steps must be empty or the full seven in order.
        let short = "[{\"id\":\"queued\",\"state\":\"complete\",\"detail\":null}]"
        XCTAssertThrowsError(try parse(overview(items: [item(1, tone: "queued", steps: short)], counts: (0, 0, 1, 0))))
        XCTAssertNoThrow(try parse(overview(items: [item(1, tone: "queued", steps: "[]")], counts: (0, 0, 1, 0))))
        // Figures that cannot be true: a negative count, a repeated issue, rows above or below an untruncated total
        // and a done window outside the contract.
        XCTAssertThrowsError(try parse(overview(items: [item(1, tone: "queued")], counts: (-1, 1, 1, 0))))
        XCTAssertThrowsError(try parse(overview(items: [item(1, tone: "queued"), item(1, tone: "queued")], counts: (0, 0, 2, 0))))
        XCTAssertThrowsError(try parse(overview(items: [item(1, tone: "queued"), item(2, tone: "queued")], counts: (0, 0, 1, 0))))
        XCTAssertThrowsError(try parse(overview(items: [item(1, tone: "queued")], counts: (0, 0, 2, 0))))
        // More tests than Needs Dan, a flag on work that does not need Dan and flags that do not match the figure.
        let test = item(1, tone: "needs_dan", action: "Try it", awaitingTest: true)
        XCTAssertThrowsError(try parse(overview(items: [test], counts: (1, 0, 0, 0), awaitingTest: 2)))
        XCTAssertThrowsError(try parse(overview(
            items: [item(1, tone: "queued", awaitingTest: true)], counts: (0, 0, 1, 0), awaitingTest: 1
        )))
        XCTAssertThrowsError(try parse(overview(items: [test], counts: (1, 0, 0, 0), awaitingTest: 0)))
        let body = String(decoding: overview(items: [], counts: (0, 0, 0, 0)), as: UTF8.self)
        XCTAssertThrowsError(try parse(Data(body.replacingOccurrences(of: ":72,", with: ":400,").utf8)))
    }

    // MARK: Ready and Backlog (#2761)

    func testQueuedSplitsByTheServersSectionOrStaysOneGroup() throws {
        let queued = [
            item(1, tone: "queued", section: "ready"), item(2, tone: "queued", section: "backlog"),
            item(3, tone: "queued", section: "ready"),
        ]
        // Approved work waits in Ready on the Board but counts as working here, so it is in neither queued group.
        let approved = item(4, tone: "working")
        let value = try parse(overview(items: queued + [approved], counts: (0, 1, 3, 0), awaitingTest: 0))
        let split = try XCTUnwrap(value.queueSplit)
        XCTAssertEqual(split.map(\.id), [.ready, .backlog])
        XCTAssertEqual(split.map { $0.items.map(\.id) }, [[1, 3], [2]])
        XCTAssertEqual(split.map(\.count), [2, 1])
        // The kept copy keeps them.
        let kept = try JSONDecoder().decode(FactoryOverview.self, from: JSONEncoder().encode(value))
        XCTAssertEqual(kept.queueSplit?.map(\.count), [2, 1])
        // Without the server's counts, a queued issue without a section or left out keeps the single group.
        for unplaced in [item(5, tone: "queued"), item(5, tone: "queued", section: "later")] {
            let partial = try parse(overview(items: queued + [unplaced], counts: (0, 0, 4, 0), awaitingTest: 0))
            XCTAssertNil(partial.queueSplit)
        }
        let cut = try parse(overview(items: queued, counts: (0, 0, 70, 0), awaitingTest: 0, truncated: true))
        XCTAssertNil(cut.queueSplit)

        // With them, totals cover what a cut list leaves out, and the rest (a failed test) is its own part.
        func counted(_ items: [String], queued: Int, ready: Int, backlog: Int) throws -> FactoryOverview {
            let body = String(
                decoding: overview(items: items, counts: (0, 0, queued, 0), awaitingTest: 0, truncated: true),
                as: UTF8.self)
            return try parse(Data(body.replacingOccurrences(
                of: "\"items\":", with: "\"queueCounts\":{\"ready\":\(ready),\"backlog\":\(backlog)},\"items\":").utf8))
        }
        let all = try counted(queued + [item(5, tone: "queued")], queued: 70, ready: 43, backlog: 26)
        let groups = try XCTUnwrap(all.queueSplit)
        XCTAssertEqual(groups.map(\.id), [.ready, .backlog, .other])
        XCTAssertEqual(groups.map(\.count), [43, 26, 1])
        XCTAssertEqual(groups.map { $0.items.map(\.id) }, [[1, 3], [2], [5]])
        XCTAssertEqual(
            try JSONDecoder().decode(FactoryOverview.self, from: JSONEncoder().encode(all)).queueSplit, groups)
        // Figures that contradict the list are not shown as totals.
        XCTAssertNil(try counted(queued, queued: 70, ready: 1, backlog: 26).queueSplit)
        XCTAssertNil(try counted(queued, queued: 60, ready: 43, backlog: 26).queueSplit)

        var context = FactoryViewContext()
        context.apply(FactoryWorkFocus(projectID: "1", tone: .queued), listed: ["1"])
        XCTAssertEqual(context.expandedQueue, [.ready, .backlog, .other])
        context.toggleQueue(.ready)
        XCTAssertEqual(context.expandedQueue, [.backlog, .other])
        context.toggleQueue(nil)
        XCTAssertEqual(context.expandedQueue, [])
        context.toggleQueue(nil)
        XCTAssertEqual(context.expandedQueue, [.ready, .backlog, .other])
        context.apply(FactoryWorkFocus(projectID: "1", tone: .test), listed: ["1"])
        XCTAssertEqual(context.expandedQueue, [])
    }

    // MARK: Issues beyond the report (#2761)

    func testTheBoardListsOnlyWhatTheReportDoesNotAndStaysSearchable() throws {
        let listed = (1...150).map { item($0, tone: "queued") }
        let body = String(
            decoding: overview(items: listed, counts: (0, 0, 155, 0), awaitingTest: 0, truncated: true), as: UTF8.self)
        let report = try parse(Data(body.utf8))
        func card(_ number: Int, column: String = "ready", closed: String? = nil) -> String {
            let closedAt = closed.map { "\"\($0)\"" } ?? "null"
            return """
            {"issue":{"number":\(number),"url":"https://github.com/example/example/issues/\(number)",\
            "title":"Issue \(number)","taskCode":null,"labels":[],"worker":null,\
            "state":"\(closed == nil ? "open" : "closed")","updatedAt":"2026-03-10T12:00:00Z","closedAt":\(closedAt),\
            "blockedBy":[]},"pr":null,"task":null}
            """
        }
        let ready = (1...155).map { card($0) }.joined(separator: ",")
        let done = [
            card(200, column: "done", closed: "2026-02-28T12:00:00Z"),
            card(201, column: "done", closed: "2026-03-09T12:00:00Z"), card(1, column: "done"),
        ].joined(separator: ",")
        let board = try JSONDecoder().decode(FactoryBoard.self, from: Data("""
        {"project":{"id":"1","repo":"example/example"},"fetchedAt":"2026-03-10T12:00:00Z","stale":false,"columns":[\
        {"id":"ready","cards":[\(ready)]},{"id":"done","cards":[\(done)]}]}
        """.utf8))
        let beyond = board.beyond(report)
        XCTAssertEqual(beyond.open.map(\.id), [151, 152, 153, 154, 155])
        XCTAssertEqual(beyond.done.map(\.id), [201, 200], "Newest closed first, without a task, never listed twice")
        XCTAssertNil(beyond.done.first?.card.task)
        XCTAssertEqual(board.beyond(report, search: "#153").open.map(\.id), [153])
        XCTAssertEqual(board.beyond(report, search: "#153").done.map(\.id), [])
        XCTAssertEqual(board.beyond(report, search: "Issue 200").done.map(\.id), [200])
        // Another project's board is never mixed in.
        XCTAssertTrue(board.beyond(try parse(overview(
            items: [], counts: (0, 0, 0, 0), awaitingTest: 0, project: "2"), project: "2")).open.isEmpty)
        // Done stays reachable with nothing closed lately.
        XCTAssertEqual(FactoryOverviewCopy.shownGroups(report), [.queued, .done])
        XCTAssertEqual(report.count(of: .done), 0)
    }

    // MARK: Home delivery (#2688)

    private let checkedAt = FactoryOverviewTime.date("2026-03-10T12:00:00Z")!

    private func project(_ id: String) -> FactoryProject {
        FactoryProject(
            id: id, name: "Example \(id)", repo: "example/example", defaultBranch: "main", defaultAgent: .codex,
            policy: .deliverPullRequest, mergeRules: nil, sandboxSize: nil
        )
    }

    /// Delivered, waiting on a deployment, waiting for Dan and without any step evidence.
    private func mixedOverview() throws -> FactoryOverview {
        let delivered = item(
            1, tone: "done", steps: steps(Array(repeating: "complete", count: 7)),
            rollout: #"{"status":"verified","basis":"exact","sha":null,"detail":"Live in production."}"#
        )
        let waiting = item(
            2, tone: "working", steps: steps(Array(repeating: "complete", count: 6) + ["current"]),
            rollout: #"{"status":"pending","basis":"exact","sha":null,"detail":"Deploy is running"}"#
        )
        let decision = item(
            3, tone: "needs_dan", action: "Decide whether to retry",
            steps: steps(["complete", "needs_dan"] + Array(repeating: "pending", count: 5))
        )
        let noEvidence = item(4, tone: "queued", steps: "[]")
        return try parse(overview(items: [delivered, waiting, decision, noEvidence], counts: (1, 1, 1, 1)))
    }

    /// A board that only carries the labels of the listed issues.
    private func board(
        _ labels: [Int: [String]] = [:], fetchedAt: String = "2026-03-10T12:00:00Z", stale: Bool = false
    ) throws -> FactoryBoard {
        let cards = labels.sorted { $0.key < $1.key }.map { number, names in
            """
            {"issue":{"number":\(number),"url":"https://github.com/example/example/issues/\(number)",\
            "title":"Issue \(number)","taskCode":null,"labels":[\(names.map { "\"\($0)\"" }.joined(separator: ","))],\
            "worker":null,"state":"open","updatedAt":"2026-03-10T12:00:00Z","closedAt":null,"blockedBy":[]},\
            "pr":null,"task":null}
            """
        }
        return try JSONDecoder().decode(FactoryBoard.self, from: Data("""
        {"project":{"id":"1","repo":"example/example"},"fetchedAt":"\(fetchedAt)","stale":\(stale),\
        "columns":[{"id":"needs_dan","cards":[\(cards.joined(separator: ","))]}]}
        """.utf8))
    }

    private func readDelivery(
        _ value: FactoryOverview, labels: [Int: [String]] = [:], projectError: (any Error)? = nil
    ) async throws -> JarvisDeliveryLoad {
        let list = [project("1")]
        let marked = try board(labels)
        return try await FactoryDeliveryReader.load(
            now: checkedAt.addingTimeInterval(60),
            projects: { JarvisResolved(value: list, error: projectError) },
            overview: { _ in JarvisResolved(value: value, error: nil) },
            board: { _ in JarvisResolved(value: marked, error: nil) }
        )
    }

    func testHomeAndWidgetsShareTheSameThreeProjectReadsAndSkipUnneededBoards() async throws {
        actor Probe {
            var calls = 0
            func read() async {
                calls += 1
                await Task.yield()
            }
        }
        let list = ["1", "2", "3", "4"].map(project)
        let value = try parse(overview(items: [], counts: (0, 0, 0, 0), awaitingTest: 0))
        let cache = JarvisCache(storage: JarvisInMemoryCacheStorage())
        await cache.bind(account: "test")
        let probe = Probe()
        @Sendable func open() async throws -> JarvisDeliveryLoad {
            try await FactoryDeliveryReader.load(
                now: Date(),
                projects: {
                    await JarvisRepository<[FactoryProject]>(cache: cache, kind: .factory, scope: "projects") { _ in
                        await probe.read()
                        return .modified(list, validator: nil)
                    }.resolve()
                },
                overview: { id in
                    await JarvisRepository<FactoryOverview>(cache: cache, kind: .factory, scope: "overview:\(id)") { _ in
                        await probe.read()
                        return .modified(value, validator: nil)
                    }.resolve()
                },
                board: { _ in XCTFail("No board needed"); return .init(value: nil, error: nil) }
            )
        }
        async let home = open()
        async let widget = open()
        _ = try await (home, widget)
        _ = try await open()
        let reads = await probe.calls
        XCTAssertEqual(reads, 4)
    }

    func testADecisionInAFourthProjectIsNeverReadAsAllQuiet() async throws {
        actor Probe {
            var ids = [String]()
            func read(_ id: String) { ids.append(id) }
        }
        let list = ["1", "2", "3", "4"].map(project)
        var bodies = [String: FactoryOverview]()
        for id in ["1", "2", "3"] {
            bodies[id] = try parse(overview(items: [], counts: (0, 0, 0, 0), awaitingTest: 0, project: id), project: id)
        }
        bodies["4"] = try parse(overview(
            items: [item(4, tone: "needs_dan", action: "Decide")], counts: (1, 0, 0, 0), awaitingTest: 0, project: "4"
        ), project: "4")
        let probe = Probe()
        let load = try await FactoryDeliveryReader.load(
            now: checkedAt,
            projects: { JarvisResolved(value: list, error: nil) },
            overview: { [bodies] id in
                await probe.read(id)
                return JarvisResolved(value: bodies[id], error: nil)
            },
            board: { _ in XCTFail("No board needed"); return .init(value: nil, error: nil) }
        )
        let reads = await probe.ids.sorted()
        XCTAssertEqual(reads, ["1", "2", "3"])
        XCTAssertEqual(load.data.count(.needsDan), 0)

        var home = FactoryDeliveryHomeState()
        home.finish(home.begin(opening: true), .success(load))
        XCTAssertTrue(home.isAvailable, "The card stays, to say what it covers")
        XCTAssertEqual(
            JarvisWidgetPhrase.deliveryAsOf(load.data, isStale: false, now: checkedAt, language: .default),
            "3 of 4 projects")
        var snapshot = JarvisWidgetSnapshot(delivery: .init(status: .ok, value: load.data))
        snapshot.updateFactory(now: checkedAt, calendar: .current, language: .default, tasks: [], confirmations: [])
        let entry = JarvisWidgetTimeline.plan(for: .snapshot(snapshot), topic: .delivery, now: checkedAt).entries[0]
        XCTAssertEqual(entry.delivery, .content(load.data, isStale: false))
        XCTAssertNotEqual(entry.factory, .empty)
        XCTAssertEqual(snapshot.factory.value?.scope?.text, "3 of 4 projects")
        XCTAssertEqual(snapshot.home.value?.scope?.text, "3 of 4 projects")
        let factory = try XCTUnwrap(snapshot.factory.value)
        let age = JarvisWidgetPhrase.asOf(
            factory.generatedAt, scope: factory.scope, isStale: false, now: checkedAt, language: .default)
        let lines = JarvisWidgetPhrase.factoryLockLines(factory, asOf: age, language: .default)
        XCTAssertEqual([lines.first, lines.second ?? ""], ["0 need you", "3 of 4 projects"])
        for kind in [JarvisWidgetKind.lockFactory, .factoryMedium] {
            XCTAssertNil(JarvisWidgetLink.factoryFocus(for: JarvisWidgetLink.url(for: kind, entry: entry)))
        }
    }

    func testWidgetsLeadWithDecisionsElseTestsAndNeverTheirSum() throws {
        func figures(_ decisions: Int, _ tests: Int, asOf: String? = nil) throws -> [String] {
            var snapshot = JarvisWidgetSnapshot(delivery: .init(status: .ok, value: JarvisDeliveryWidgetData(
                generatedAt: checkedAt, needsDan: decisions, working: 0, queued: 0, done: 0, items: [], tests: tests
            )))
            snapshot.updateFactory(now: checkedAt, calendar: .current, language: .default, tasks: [], confirmations: [])
            let factory = try XCTUnwrap(snapshot.factory.value)
            let home = try XCTUnwrap(snapshot.home.value)
            let lock = JarvisWidgetPhrase.factoryLockLines(factory, asOf: asOf, language: .default)
            return [
                lock.first, lock.second ?? "",
                JarvisWidgetPhrase.decisionLine(home.approvals, tests: home.tests ?? 0, asOf: asOf, language: .default)
                    ?? "",
                asOf == nil ? JarvisWidgetPhrase.now(home, language: .default) : "",
            ]
        }
        XCTAssertEqual(try figures(0, 27), ["27 awaiting test", "", "27 awaiting test", "27 awaiting test"])
        XCTAssertEqual(try figures(2, 21), ["2 need you", "21 awaiting test", "2 need you", "2 need you"])
        XCTAssertEqual(try figures(1, 0), ["1 needs you", "", "1 needs you", "1 needs you"])
        XCTAssertEqual(try figures(0, 0), ["All quiet", "", "", "All quiet"])
        // An old or partial read gives the second line to its age, and an old zero is said.
        let age = "3 of 5 projects \u{00b7} As of 12:00"
        XCTAssertEqual(try figures(0, 27, asOf: age), ["27 awaiting test", age, "27 awaiting test \u{00b7} \(age)", ""])
        XCTAssertEqual(try figures(2, 21, asOf: age), ["2 need you", age, "2 need you \u{00b7} \(age)", ""])
        XCTAssertEqual(try figures(0, 0, asOf: age), ["0 need you", age, "0 need you \u{00b7} \(age)", ""])
    }

    /// Project 1 holds the decision the widget advertises; Dan last used project 2.
    func testAFactoryWidgetOpensTheProjectHoldingItsDecisionNotTheOneLastOpen() throws {
        func report(_ project: String, _ item: String, tests: Int) throws -> FactoryOverview {
            try parse(
                overview(items: [item], counts: (1, 0, 0, 0), awaitingTest: tests, project: project), project: project)
                .separatingTests()
        }
        let decision = try report("1", item(3, tone: "needs_dan", action: "Decide"), tests: 0)
        let test = try report("2", item(4, tone: "needs_dan", action: "Try it", awaitingTest: true), tests: 1)
        let other = try report("2", item(5, tone: "needs_dan", action: "Decide"), tests: 0)
        let approval = try JSONDecoder().decode(PendingConfirmation.self, from: Data(
            #"{"id":"c1","actionKind":"merge","summary":"Merge","expiresAt":"2026-03-10T13:00:00Z"}"#.utf8))
        let now = checkedAt.addingTimeInterval(60)
        func written(
            _ overviews: [FactoryOverview], approvals: [PendingConfirmation] = []
        ) -> JarvisWidgetSnapshot {
            var snapshot = JarvisWidgetSnapshot(delivery: .init(
                status: .ok, value: JarvisWidgetBuilder.delivery(now: now, overviews: overviews)))
            snapshot.updateFactory(
                now: now, calendar: .current, language: .default, tasks: [], confirmations: approvals)
            return snapshot
        }
        func shown(_ snapshot: JarvisWidgetSnapshot, _ kind: JarvisWidgetKind) -> JarvisWidgetEntry {
            JarvisWidgetTimeline.plan(for: .snapshot(snapshot), topic: kind.topic, now: now).entries[0]
        }
        func assertOpensEveryProject(_ snapshot: JarvisWidgetSnapshot, _ kind: JarvisWidgetKind, _ why: String) {
            let url = JarvisWidgetLink.url(for: kind, entry: shown(snapshot, kind))
            XCTAssertNil(JarvisWidgetLink.factoryFocus(for: url), why)
            XCTAssertEqual(JarvisWidgetLink.destination(for: url), .softwareFactory, why)
        }
        let kinds: [JarvisWidgetKind] = [.factoryMedium, .factoryLarge, .lockFactory]

        let one = written([decision, test])
        for kind in kinds {
            let url = JarvisWidgetLink.url(for: kind, entry: shown(one, kind))
            var context = FactoryViewContext()
            context.open("2")
            context.segment = .tasks
            context.apply(try XCTUnwrap(JarvisWidgetLink.factoryFocus(for: url), kind.rawValue), listed: ["1", "2"])
            XCTAssertEqual(context.projectID, "1", kind.rawValue)
            XCTAssertEqual(context.segment, .floor, kind.rawValue)
            XCTAssertEqual(context.expandedGroups, [.needsDan], kind.rawValue)
            XCTAssertEqual(context.expandedIssue, 3, kind.rawValue)
        }

        // Each decision or test row opens its own item.
        let entry = shown(one, .factoryLarge)
        guard case .content(let factory, _) = entry.factory else { return XCTFail("No Factory figures") }
        XCTAssertEqual(
            factory.tasks.map { JarvisWidgetLink.url(forRow: $0, entry: entry).flatMap(JarvisWidgetLink.factoryFocus) },
            [
                FactoryWorkFocus(projectID: "1", tone: .needsDan, issue: 3),
                FactoryWorkFocus(projectID: "2", tone: .test, issue: 4),
            ]
        )

        // Nothing is guessed when the count spans projects, holds an approval or is not the one in the report.
        var newer = one
        newer.delivery.value?.generatedAt = now
        for kind in kinds {
            assertOpensEveryProject(written([decision, other]), kind, "Decisions in two projects")
            assertOpensEveryProject(written([decision, test], approvals: [approval]), kind, "An approval")
            assertOpensEveryProject(newer, kind, "Figures from an older report")
            assertOpensEveryProject(JarvisWidgetSnapshot(), kind, "Nothing read")
        }
    }

    private actor ReadCounter {
        var calls = 0
        func read() -> Int { calls += 1; return calls }
    }

    func testFactoryPageKeepsReadingAfterWidgetInvalidationAndSharesTheReplacement() async {
        let cache = JarvisCache(storage: JarvisInMemoryCacheStorage())
        await cache.bind(account: "test")
        for scope in ["projects", "1", "overview:1", "releases:1"] {
            let probe = ReadCounter()
            let warm = scope == "1"
            if warm {
                _ = await JarvisRepository<Int>(cache: cache, kind: .factory, scope: scope) { _ in
                    .modified(0, validator: "before")
                }.resolve()
            }
            let (started, start) = AsyncStream<Void>.makeStream()
            let repository = JarvisRepository<Int>(cache: cache, kind: .factory, scope: scope) { validator in
                let call = await probe.read()
                XCTAssertEqual(validator, warm && call == 1 ? "before" : nil)
                if call == 1 {
                    start.yield()
                    try await Task.sleep(for: .seconds(5))
                }
                return .modified(call, validator: nil)
            }
            // The screen consumes updates(), while the widget takes a one-shot snapshot after the write.
            let page = repository.updates(force: warm)
            for await _ in started { break }
            await cache.invalidateAll(kind: .factory)
            async let widget = repository.resolve()
            var shown: [Int] = []
            for await update in page {
                switch update {
                case .cached(let value, _), .fresh(let value): shown.append(value)
                case .failed: XCTFail("Cancelled the visible \(scope) reader")
                default: break
                }
            }
            let snapshot = await widget
            let count = await probe.calls
            XCTAssertEqual(shown, warm ? [0, 2] : [2], scope)
            XCTAssertEqual(snapshot.value, 2, scope)
            XCTAssertEqual(count, 2, scope)
        }
    }

    func testRejoiningWarmPageWaitsForInvalidatedStorageAndRespectsAccountChanges() async {
        struct PausedRemoval: JarvisCacheStorage {
            let store = JarvisInMemoryCacheStorage()
            let began = AsyncStream<Void>.makeStream()
            let release = AsyncStream<Void>.makeStream()

            func read(account: String, key: String) async -> JarvisCacheEntry? {
                await store.read(account: account, key: key)
            }
            func write(_ entry: JarvisCacheEntry, account: String, key: String) async {
                await store.write(entry, account: account, key: key)
            }
            func pause() async {
                began.continuation.finish()
                for await _ in release.stream { break }
            }
            func remove(account: String, key: String) async {
                await pause()
                await store.remove(account: account, key: key)
            }
            func remove(account: String, keyPrefix: String) async {
                await pause()
                await store.remove(account: account, keyPrefix: keyPrefix)
            }
            func removeAll() async { await store.removeAll() }
        }

        for (write, switchAccount) in [(JarvisRepositoryKind.factory, false), (.notes, false), (.notes, true)] {
            let storage = PausedRemoval()
            let now = Date(timeIntervalSince1970: 1_755_000_000)
            let cache = JarvisCache(storage: storage, now: { now })
            await cache.bind(account: "first")
            let kind: JarvisRepositoryKind = write == .factory ? .factory : .tasks
            let scope = write == .factory ? "projects" : "open"
            await storage.write(.init(data: Data("1".utf8), fetchedAt: now, validator: "old"),
                                account: "first", key: kind.key(scope: scope))
            let calls = ReadCounter()
            let (started, start) = AsyncStream<Void>.makeStream()
            let repository = JarvisRepository<Int>(cache: cache, kind: kind, scope: scope) { validator in
                let call = await calls.read()
                XCTAssertEqual(validator, call == 1 ? "old" : nil)
                if call == 1 {
                    start.finish()
                    try await Task.sleep(for: .seconds(5))
                }
                return .modified(2, validator: nil)
            }
            let page = Task {
                var current: [Int] = []
                for await update in repository.updates(force: true) {
                    switch update {
                    case .cached(let value, false), .fresh(let value): current.append(value)
                    default: break
                    }
                }
                return current
            }
            for await _ in started { break }
            let mutation = Task { await cache.invalidateAll(kind: write) }
            for await _ in storage.began.stream { break }
            // The old entry is still physically present. It cannot settle the replacement read.
            let early = try? await withDeadline(.milliseconds(100)) { await page.value }
            XCTAssertNil(early)
            if switchAccount { await cache.bind(account: "second") }
            storage.release.continuation.finish()
            await mutation.value
            let result = await page.value
            let beforeReopen = await calls.calls
            XCTAssertEqual(result, switchAccount ? [] : [2])
            XCTAssertEqual(beforeReopen, switchAccount ? 1 : 2)
            let reopened = await repository.resolve()
            let count = await calls.calls
            XCTAssertEqual(reopened.value, 2)
            XCTAssertEqual(count, 2)
        }
    }

    func testReplacedPageReadReportsFailureAndNeverFollowsAnotherAccount() async {
        let cache = JarvisCache(storage: JarvisInMemoryCacheStorage())
        await cache.bind(account: "test")
        for switching in [false, true] {
            let probe = ReadCounter()
            let (started, start) = AsyncStream<Void>.makeStream()
            let tasks = JarvisRepository<Int>(cache: cache, kind: .tasks, scope: "open") { _ in
                if await probe.read() == 1 {
                    start.yield()
                    try await Task.sleep(for: .seconds(5))
                }
                throw JarvisClientError.networkFailure
            }
            let page = tasks.updates(force: true)
            for await _ in started { break }
            if switching { await cache.bind(account: "another") }
            else { await cache.invalidateAll(kind: .notes) }
            var failures = 0
            for await update in page {
                switch update {
                case .failed: failures += 1
                case .refreshing: break
                default: XCTFail("Stale result reached Tasks")
                }
            }
            let count = await probe.calls
            XCTAssertEqual(failures, switching ? 0 : 1)
            XCTAssertEqual(count, switching ? 1 : 2)
        }
    }

    func testSharedTaskReadSurvivesOneReaderLeavingAndStopsWhenTheLastLeaves() async throws {
        let cache = JarvisCache(storage: JarvisInMemoryCacheStorage())
        await cache.bind(account: "test")
        let calls = ReadCounter()
        let (started, start) = AsyncStream<Void>.makeStream()
        let (released, release) = AsyncStream<Void>.makeStream()
        let repository = JarvisRepository<Int>(cache: cache, kind: .tasks, scope: "open") { _ in
            _ = await calls.read()
            start.yield()
            for await _ in released { break }
            try Task.checkCancellation()
            return .modified(42, validator: "v1")
        }
        let leaving = Task { await repository.resolve() }
        for await _ in started { break }
        var staying = repository.updates().makeAsyncIterator()
        guard case .refreshing = await staying.next() else { return XCTFail("Second reader did not join") }
        leaving.cancel()
        let left = await leaving.value
        XCTAssertNil(left.value)
        release.finish()
        guard case .fresh(let answer) = await staying.next() else { return XCTFail("Shared result lost") }
        XCTAssertEqual(answer, 42)
        let count = await calls.calls
        XCTAssertEqual(count, 1)

        let (began, begin) = AsyncStream<Void>.makeStream()
        let (stopped, stop) = AsyncStream<Bool>.makeStream()
        let pending = JarvisRepository<Int>(cache: cache, kind: .factory, scope: "projects") { _ in
            begin.yield()
            defer { stop.yield(Task.isCancelled); stop.finish() }
            try await Task.sleep(for: .seconds(2))
            return .modified(9, validator: nil)
        }
        let last = Task { await pending.resolve() }
        for await _ in began { break }
        last.cancel()
        for await cancelled in stopped { XCTAssertTrue(cancelled) }
        let held = await pending.cachedValue()
        XCTAssertNil(held)
    }

    func testSwitchingAccountsDropsEvenTheCachedCopyDuringSharedRevalidation() async {
        let cache = JarvisCache(storage: JarvisInMemoryCacheStorage())
        await cache.bind(account: "first")
        let seed = JarvisRepository<Int>(cache: cache, kind: .tasks, scope: "open") { _ in
            .modified(1, validator: "v1")
        }
        _ = await seed.resolve()
        let (started, start) = AsyncStream<Void>.makeStream()
        let refresh = JarvisRepository<Int>(cache: cache, kind: .tasks, scope: "open") { validator in
            XCTAssertEqual(validator, "v1")
            start.yield()
            try await Task.sleep(for: .seconds(60))
            return .notModified
        }
        let retiring = Task { await refresh.resolve(force: true) }
        for await _ in started { break }
        await cache.bind(account: "second")
        let result = await retiring.value
        let held = await refresh.cachedValue()
        XCTAssertNil(result.value)
        XCTAssertNil(held)
    }

    func testNewerFactoryReadRetiresOlderTransportAndPreservesTheNewCopy() async throws {
        let cache = JarvisCache(storage: JarvisInMemoryCacheStorage())
        await cache.bind(account: "test")
        let (started, start) = AsyncStream<Void>.makeStream()
        let first = JarvisRepository<Int>(cache: cache, kind: .factory, scope: "projects") { _ in
            start.yield()
            try await Task.sleep(for: .seconds(60))
            return .modified(1, validator: nil)
        }
        let next = JarvisRepository<Int>(cache: cache, kind: .factory, scope: "projects") { _ in
            .modified(2, validator: nil)
        }
        let old = Task { await first.resolve() }
        for await _ in started { break }
        let answer = await next.resolve(force: true)
        let retired = await old.value
        let cached = await first.cachedValue()
        XCTAssertTrue(retired.superseded)
        XCTAssertEqual(answer.value, 2)
        XCTAssertEqual(cached, 2)
        await cache.clear()
        let empty = await next.cachedValue()
        XCTAssertNil(empty)
    }

    func testHomeDeliveryCountsMixedWorkAndLeadsWithWhatNeedsDan() async throws {
        let load = try await readDelivery(mixedOverview())
        XCTAssertFalse(load.isLastAvailable)
        XCTAssertEqual([load.data.needsDan, load.data.working, load.data.queued, load.data.done], [1, 1, 1, 1])
        // Delivered work is counted but not listed; the technical wait stays working, not something for Dan.
        XCTAssertEqual(load.data.items.map(\.id), [3, 2, 4])
        XCTAssertEqual(load.data.items.map(\.tone), [.needsDan, .working, .queued])
        XCTAssertEqual(load.data.items[0].line, "Decide whether to retry")
        XCTAssertEqual(load.data.items[1].stepsDone, 6)
        XCTAssertEqual(load.data.items[2].stepCount, 0)
        XCTAssertNil(load.data.items[2].stepName)

        var state = FactoryDeliveryHomeState()
        XCTAssertFalse(state.isAvailable)
        state.finish(state.begin(), .success(load))
        XCTAssertTrue(state.isAvailable)
        XCTAssertFalse(state.isStale(at: checkedAt.addingTimeInterval(19 * 60)))
        XCTAssertTrue(state.isStale(at: checkedAt.addingTimeInterval(21 * 60)))
    }

    func testHomeDeliveryShowsAnOlderCopyAsLastAvailableAndNeverGuessesWithoutOne() async throws {
        let older = try await readDelivery(mixedOverview(), projectError: JarvisClientError.networkFailure)
        XCTAssertTrue(older.isLastAvailable)
        XCTAssertEqual(older.data.needsDan, 1)

        // One project without any copy fails the read instead of reporting counts over the rest.
        let list = [project("1"), project("2")]
        let value = try mixedOverview()
        let marked = try board()
        do {
            _ = try await FactoryDeliveryReader.load(
                now: checkedAt,
                projects: { JarvisResolved(value: list, error: nil) },
                overview: { id in
                    id == "1"
                        ? JarvisResolved(value: value, error: nil)
                        : JarvisResolved(value: nil, error: JarvisClientError.networkFailure)
                },
                board: { _ in JarvisResolved(value: marked, error: nil) }
            )
            XCTFail("A project without a copy must fail the read")
        } catch {}
        do {
            _ = try await FactoryDeliveryReader.load(
                now: checkedAt,
                projects: { JarvisResolved(value: [list[0]], error: nil) },
                overview: { _ in JarvisResolved(value: value, error: nil) },
                board: { _ in JarvisResolved(value: nil, error: JarvisClientError.networkFailure) }
            )
            XCTFail("Without labels a test would be counted as a red decision")
        } catch {}

        var state = FactoryDeliveryHomeState()
        state.finish(state.begin(), .failure(JarvisClientError.networkFailure))
        XCTAssertTrue(state.isAvailable)
        XCTAssertNil(state.data)
        state.finish(state.begin(), .success(try await readDelivery(value)))
        state.finish(state.begin(), .failure(JarvisClientError.networkFailure))
        XCTAssertEqual(state.data?.needsDan, 1)
        XCTAssertTrue(state.isLastAvailable)
        XCTAssertTrue(state.isStale(at: checkedAt.addingTimeInterval(60)))
        XCTAssertEqual(
            FactoryOverviewCopy.freshness(isLastAvailable: true, isStale: true, checked: "12:00"),
            "Last available, checked 12:00"
        )
    }

    func testARefusalMetByThePageDropsTheShownCopyAndItsRunningReadUntilACompleteRecheck() async throws {
        let current = try await readDelivery(mixedOverview())
        let partial = JarvisDeliveryLoad(data: current.data, failure: JarvisClientError.networkFailure)
        var state = FactoryDeliveryHomeState()
        // The copy on the phone is up while its read runs, and the Factory page is refused meanwhile.
        let running = state.begin(opening: true)
        state.showCached(current, for: running)
        XCTAssertEqual(state.data?.needsDan, 1)
        state.refuse()
        XCTAssertNil(state.data)
        XCTAssertTrue(state.isAvailable, "Said as not loaded, never as nothing to do")
        XCTAssertFalse(state.isUpdating)
        state.finish(running, .success(current))
        XCTAssertNil(state.data, "The late read brings nothing back")
        state.finish(state.begin(), .success(partial))
        XCTAssertNil(state.data)
        state.finish(state.begin(), .success(current))
        XCTAssertEqual(state.data?.needsDan, 1)
        XCTAssertFalse(state.requiresRevalidation)

        // The card's own refusal, answering behind the copy it just showed.
        let returning = state.begin(opening: true)
        state.showCached(current, for: returning)
        state.finish(returning, .failure(JarvisClientError.notOwner))
        XCTAssertNil(state.data)
        XCTAssertTrue(state.requiresRevalidation)
    }

    func testHomeDeliveryWithdrawsRefusedCountsUntilACompleteRecheck() async throws {
        let current = try await readDelivery(mixedOverview())
        let partial = JarvisDeliveryLoad(data: current.data, failure: JarvisClientError.networkFailure)
        for error in [JarvisClientError.signInRequired, .notOwner, .httpStatus(403), .httpStatus(404), .httpStatus(410)] {
            var state = FactoryDeliveryHomeState()
            let first = state.begin()
            state.finish(first, .success(current))
            state.finish(state.begin(), .failure(JarvisClientError.networkFailure))
            XCTAssertEqual(state.data?.needsDan, 1)
            XCTAssertTrue(state.isLastAvailable)
            state.finish(state.begin(), .failure(error))
            XCTAssertTrue(state.couldNotLoad)
            XCTAssertFalse(state.isLastAvailable)
            XCTAssertNil(state.data)
            state.finish(first, .success(current))
            let returning = state.begin(opening: true)
            state.showCached(current, for: returning)
            XCTAssertNil(state.data)
            state.finish(returning, .success(partial))
            XCTAssertTrue(state.requiresRevalidation)
            XCTAssertNil(state.data)
            state.finish(state.begin(), .success(current))
            XCTAssertFalse(state.requiresRevalidation)
            XCTAssertEqual(state.data?.needsDan, 1)
            state.finish(state.begin(), .success(JarvisDeliveryLoad(data: current.data, failure: error)))
            XCTAssertNil(state.data)
        }
    }

    func testDeliveryDoesNotMaskOneWithdrawnProjectWithAnotherOfflineProject() async throws {
        let list = [project("1"), project("2")]
        let old = try mixedOverview()
        do {
            _ = try await FactoryDeliveryReader.load(
                now: checkedAt,
                projects: { JarvisResolved(value: list, error: nil) },
                overview: { id in
                    if id == "1" { return JarvisResolved(value: nil, error: JarvisClientError.networkFailure) }
                    try? await Task.sleep(for: .milliseconds(20))
                    return JarvisResolved(value: old, error: JarvisClientError.httpStatus(410))
                },
                board: { _ in XCTFail("No board for a withdrawn project"); return JarvisResolved(value: nil, error: nil) }
            )
            XCTFail("A withdrawn contribution must withdraw the total")
        } catch {
            XCTAssertEqual(error as? JarvisClientError, .httpStatus(410))
        }
    }

    func testHomeDeliveryDropsOlderReadsAndEverythingOnAnAccountChange() async throws {
        let load = try await readDelivery(mixedOverview())
        var state = FactoryDeliveryHomeState()
        let first = state.begin()
        let second = state.begin()
        state.finish(first, .success(load))
        XCTAssertNil(state.data)
        state.finish(second, .success(load))
        XCTAssertNotNil(state.data)

        let running = state.begin()
        state.clear()
        XCTAssertFalse(state.isAvailable)
        state.finish(running, .success(load))
        XCTAssertNil(state.data)
        XCTAssertFalse(state.isAvailable)
    }

    func testIssuesWaitingForATestNeedDanButAreNeverDecisionsRunningOrFailedWork() async throws {
        let numbers = [2716, 2729, 2730]
        let blocked = steps(["complete", "complete", "needs_dan", "pending", "pending", "pending", "pending"])
        let value = try parse(overview(
            items: numbers.map { item($0, tone: "needs_dan", action: "Decide", steps: blocked) }, counts: (3, 0, 0, 0)
        ))
        let data = try await readDelivery(
            value, labels: Dictionary(uniqueKeysWithValues: numbers.map { ($0, ["needs-decision", "awaiting-test"]) })
        ).data
        XCTAssertEqual([data.needsDan, data.count(.test), data.working, data.queued, data.done], [0, 3, 0, 0, 0])
        XCTAssertEqual(data.items.map(\.tone), [.test, .test, .test])
        XCTAssertEqual(data.items.map(\.line), Array(repeating: FactoryAwaitingTest.note, count: 3))
        XCTAssertEqual(data.items.map(\.stepCount), [0, 0, 0])
        XCTAssertEqual(data.needsYouTotal, 3)
        XCTAssertEqual(JarvisNeedsYouTone(decisions: data.needsDan, tests: data.count(.test)), .test)

        // A task still claimed for, or crashed on, a test issue is neither running nor failed.
        var snapshot = JarvisWidgetSnapshot(delivery: .init(status: .ok, value: data))
        snapshot.updateFactory(
            now: checkedAt.addingTimeInterval(60), calendar: .current, language: .default,
            tasks: [
                try task("claimed", state: "Running", issue: 2716),
                try task("crashed", state: "NeedsAttention", ended: "\"crashed\"", issue: 2729),
                // Left out of the delivery copy, but its own labels say it waits for a test.
                try task("unlisted", state: "Running", issue: 2800, labels: #"["awaiting-test"]"#),
            ],
            confirmations: []
        )
        let factory = try XCTUnwrap(snapshot.factory.value)
        XCTAssertEqual(
            [factory.awaiting, factory.count(.test), factory.running, factory.failed, factory.count(.waiting)],
            [0, 3, 0, 0, 0]
        )
        XCTAssertEqual(factory.tasks.map(\.status), [.test, .test, .test])
        XCTAssertEqual(factory.tasks.map(\.action), [nil, nil, nil])
        XCTAssertEqual(
            JarvisWidgetPhrase.factoryAttention(factory, language: .default), "3 awaiting test"
        )
        XCTAssertNil(JarvisWidgetPhrase.factoryLockDetail(factory))
        let home = try XCTUnwrap(snapshot.home.value)
        XCTAssertEqual([home.approvals, home.tests ?? 0, home.running], [0, 3, 0])
        XCTAssertEqual(JarvisWidgetPhrase.now(home, language: .default), "3 awaiting test")
    }

    func testAnOlderServerHoldsAFailedDeploymentBackWhileADeliveredPreviewIsATest() async throws {
        let failed = #"{"status":"failed","basis":"exact","sha":null,"detail":"Deploy failed"}"#
        let failing = #"{"number":57,"url":"https://github.com/example/example/pull/57","draft":false,"checks":"failing"}"#
        let value = try parse(overview(
            items: [item(3, tone: "queued", rollout: failed), item(4, tone: "working", pr: failing)],
            counts: (0, 1, 1, 0)
        ))
        let data = try await readDelivery(value, labels: [3: ["awaiting-test"], 4: ["awaiting-test"]]).data
        XCTAssertEqual([data.needsDan, data.count(.test), data.queued, data.needsYouTotal], [0, 1, 1, 1])
        XCTAssertEqual(data.items.map(\.id), [4, 3])
        XCTAssertEqual(data.items.map(\.tone), [.test, .queued])
    }

    func testADecisionBesideATestIsCountedAndNamedApart() async throws {
        let value = try parse(overview(
            items: [
                item(3, tone: "needs_dan", action: "Decide the label names"),
                item(4, tone: "needs_dan", action: "Decide"),
                item(5, tone: "working"),
                item(6, tone: "needs_dan", action: "Decide"),
            ],
            counts: (3, 1, 0, 0)
        ))
        let data = try await readDelivery(
            value, labels: [3: ["needs-decision"], 4: ["awaiting-test"], 6: ["awaiting-test"]]
        ).data
        XCTAssertEqual([data.needsDan, data.count(.test), data.working, data.needsYouTotal], [1, 2, 1, 3])
        XCTAssertEqual(data.items.map(\.id), [3, 4, 6])
        XCTAssertEqual(data.items.first?.line, "Decide the label names")
        XCTAssertEqual(JarvisNeedsYouTone(decisions: data.needsDan, tests: data.count(.test)), .decision)

        var snapshot = JarvisWidgetSnapshot(delivery: .init(status: .ok, value: data))
        snapshot.updateFactory(
            now: checkedAt.addingTimeInterval(60), calendar: .current, language: .default,
            // Listed as working, so its test label neither adds a test nor hides the task.
            tasks: [try task("held", state: "Running", issue: 5, labels: #"["awaiting-test"]"#)], confirmations: []
        )
        let factory = try XCTUnwrap(snapshot.factory.value)
        XCTAssertEqual(factory.running, 1)
        XCTAssertEqual([factory.awaiting, factory.count(.test), factory.needsYouTotal], [1, 2, 3])
        XCTAssertEqual(JarvisWidgetPhrase.factoryLockDetail(factory), "2 awaiting test")
        XCTAssertEqual(
            JarvisWidgetPhrase.now(try XCTUnwrap(snapshot.home.value), language: .default), "1 needs you"
        )
    }

    func testHomeSplitsTwentyEightNeedingDanIntoTwoDecisionsAndTwentySixTestsOnce() async throws {
        let value = try parse(overview(
            items: [
                item(3, tone: "needs_dan", action: "Answer"), item(4, tone: "needs_dan", action: "Answer"),
                item(2688, tone: "needs_dan", action: "Try it", awaitingTest: true),
            ],
            counts: (28, 0, 0, 0), awaitingTest: 26, truncated: true
        ))
        let home = JarvisHomeDelivery(try await readDelivery(value).data)
        XCTAssertEqual([home.decisions, home.tests], [2, 26])
        XCTAssertEqual(home.next?.id, 3)
        XCTAssertEqual(home.focus(on: .needsDan), FactoryWorkFocus(projectID: "1", tone: .needsDan))
        XCTAssertEqual(home.focus(on: .test), FactoryWorkFocus(projectID: "1", tone: .test))

        let separated = value.separatingTests()
        XCTAssertEqual([separated.counts.needsDan, separated.counts.tests], [2, 26])
        XCTAssertEqual(separated.separatingTests().counts.needsDan, 2, "Tests are taken out only once")
        let fourth = FactoryWorkFocus(projectID: "1", tone: .needsDan, issue: 4)
        XCTAssertEqual(separated.items(focusedOn: fourth).map(\.id), [4, 3])
        XCTAssertEqual(separated.items(focusedOn: home.focus(on: .test)).map(\.id), [2688])
    }

    func testHomeDeliveryCountsOpenTheProjectHoldingThemEvenWhenItsListIsCut() throws {
        func separated(_ project: String, _ rows: [String], _ needsDan: Int, _ tests: Int) throws -> FactoryOverview {
            let body = overview(
                items: rows, counts: (needsDan, 0, 0, 0), awaitingTest: tests, truncated: true, project: project)
            return try parse(body, project: project).separatingTests()
        }
        let decision = try separated("1", [item(3, tone: "needs_dan", action: "Answer")], 1, 0)
        let cut = try separated("2", [], 26, 26)
        let home = JarvisHomeDelivery(
            JarvisWidgetBuilder.delivery(now: checkedAt, overviews: [decision, cut]))
        XCTAssertEqual([home.decisions, home.tests], [1, 26])
        XCTAssertEqual(home.focus(on: .test), FactoryWorkFocus(projectID: "2", tone: .test))
        XCTAssertEqual(home.focus(on: .needsDan), FactoryWorkFocus(projectID: "1", tone: .needsDan))
        // None listed is not none waiting.
        XCTAssertEqual([cut.count(of: .test), cut.unlisted(of: .test), cut.items.count], [26, 26, 0])
        XCTAssertEqual([cut.count(of: .needsDan), cut.unlisted(of: .needsDan)], [0, 0])
        XCTAssertEqual(decision.unlisted(of: .needsDan), 0)

        // With tests in two projects the listed one opens, and says how many wait elsewhere.
        let listed = try separated("3", [item(5, tone: "needs_dan", action: "Try it", awaitingTest: true)], 6, 6)
        let split = JarvisHomeDelivery(
            JarvisWidgetBuilder.delivery(now: checkedAt, overviews: [decision, cut, listed]))
        XCTAssertEqual(split.tests, 32)
        XCTAssertEqual(split.focus(on: .test), FactoryWorkFocus(projectID: "3", tone: .test, elsewhere: 26))
        XCTAssertEqual(
            split.focus(on: .test, projectID: "3", issue: 5),
            FactoryWorkFocus(projectID: "3", tone: .test, issue: 5, elsewhere: 26))
        XCTAssertEqual([listed.count(of: .test), listed.unlisted(of: .test)], [6, 5])
    }

    func testAStaleProjectLinkKeepsItsProjectAndIssueInsteadOfAnotherProjectsWork() {
        let focus = FactoryWorkFocus(projectID: "gone", tone: .test, issue: 2688)
        XCTAssertTrue(focus.isUnlisted(in: ["1", "2"]))
        var context = FactoryViewContext()
        context.apply(focus, listed: ["1", "2"])
        context.reconcile(listed: ["1", "2"])
        XCTAssertEqual([context.projectID, context.expandedIssue.map(String.init)], ["gone", "2688"])
        context.showProjects()
        context.open("gone")
        context.reconcile(listed: ["1", "2"])
        XCTAssertNil(context.projectID, "A project Dan left that is gone closes itself")
        XCTAssertFalse(focus.isUnlisted(in: ["gone"]))
        XCTAssertFalse(FactoryWorkFocus(projectID: nil, tone: .test).isUnlisted(in: ["1"]))
    }

    func testAnEmptyProjectListKeepsAStaleLinkAndOffersAnotherProjectOnlyWhenThereIsOne() {
        let focus = FactoryWorkFocus(projectID: "gone", tone: .test, issue: 2688)
        XCTAssertEqual(FactoryProjectsNotice(focus: focus, listed: []), .unlisted(offersAnother: false))
        XCTAssertEqual(FactoryProjectsNotice(focus: focus, listed: ["1"]), .unlisted(offersAnother: true))
        XCTAssertNil(FactoryProjectsNotice(focus: focus, listed: ["gone"]))
        XCTAssertEqual(FactoryProjectsNotice(focus: nil, listed: []), .empty)
        XCTAssertEqual(FactoryProjectsNotice(focus: FactoryWorkFocus(projectID: nil, tone: .test), listed: []), .empty)
        XCTAssertNil(FactoryProjectsNotice(focus: nil, listed: ["1"]))
    }

    func testACutListWithHeldWorkCountsOnlyTheTestsTheBackendCounts() throws {
        let body = overview(
            items: [
                item(3, tone: "needs_dan", action: "Answer"),
                item(5, tone: "needs_dan", action: "Try it", awaitingTest: true),
                // Labelled for a test but blocked: the backend lists it as queued and leaves it out of the tests.
                item(7, tone: "queued"),
            ],
            counts: (4, 0, 1, 0), awaitingTest: 3, truncated: true
        )
        let separated = try parse(body).separatingTests()
        XCTAssertEqual([separated.count(of: .test), separated.unlisted(of: .test)], [3, 2])
        XCTAssertEqual([separated.count(of: .needsDan), separated.unlisted(of: .needsDan)], [1, 0])
        XCTAssertEqual(separated.items(focusedOn: .init(projectID: "1", tone: .test)).map(\.id), [5])
    }

    func testHomeDeliveryWithOnlyDecisionsOnlyTestsOrNothingForDan() async throws {
        func home(_ row: String, counts: (Int, Int, Int, Int), awaitingTest: Int) async throws -> JarvisHomeDelivery {
            let value = try parse(overview(items: [row], counts: counts, awaitingTest: awaitingTest))
            return JarvisHomeDelivery(try await readDelivery(value).data)
        }
        let decision = try await home(item(3, tone: "needs_dan", action: "Answer"), counts: (1, 0, 0, 0), awaitingTest: 0)
        XCTAssertEqual([decision.decisions, decision.tests], [1, 0])
        XCTAssertEqual(decision.next?.tone, .needsDan)
        let test = try await home(
            item(5, tone: "needs_dan", action: "Try it", awaitingTest: true), counts: (1, 0, 0, 0), awaitingTest: 1)
        XCTAssertEqual([test.decisions, test.tests], [0, 1])
        XCTAssertEqual(test.next?.tone, .test)
        let quiet = try await home(item(6, tone: "working"), counts: (0, 1, 0, 0), awaitingTest: 0)
        XCTAssertEqual([quiet.decisions, quiet.tests], [0, 0])
        XCTAssertNil(quiet.next)
    }

    func testHomeHeadlineDropsIssueNumbersAndKeepsOtherNumbers() {
        XCTAssertEqual(JarvisHomeDelivery.headline("2553: Verify uncertain opens (#2899)"), "Verify uncertain opens")
        XCTAssertEqual(JarvisHomeDelivery.headline("#2688 Factory overview"), "Factory overview")
        XCTAssertEqual(JarvisHomeDelivery.headline("24-hour steps on iPhone (2027)"), "24-hour steps on iPhone (2027)")
    }

    func testAFactoryFocusRequestSurvivesTheMoveToFactoryOnly() {
        var navigation = JarvisNavigationState()
        let focus = FactoryWorkFocus(projectID: "1", tone: .test, issue: 2688)
        navigation.requestFactoryFocus(focus)
        navigation.navigate(to: .softwareFactory)
        XCTAssertEqual(navigation.requestedFactoryFocus, focus)
        navigation.consumeFactoryFocus(focus)
        XCTAssertNil(navigation.requestedFactoryFocus)
        navigation.requestFactoryFocus(focus)
        navigation.navigate(to: .today)
        XCTAssertNil(navigation.requestedFactoryFocus)
        navigation.requestFactoryFocus(FactoryWorkFocus(projectID: "../x", tone: .test))
        XCTAssertNil(navigation.requestedFactoryFocus)
    }

    func testThreeTestsNamedByTheServerAreNoDecisionsAndFailedChecksStayVisible() async throws {
        let failing = #"{"number":57,"url":"https://github.com/example/example/pull/57","draft":false,"checks":"failing"}"#
        let blocked = steps(["complete", "complete", "complete", "needs_dan", "pending", "pending", "pending"])
        let value = try parse(overview(
            items: [
                item(2716, tone: "needs_dan", action: "Try it", steps: blocked, pr: failing, awaitingTest: true),
                item(2729, tone: "needs_dan", action: "Try it", awaitingTest: true),
                item(2730, tone: "needs_dan", action: "Try it", awaitingTest: true),
            ],
            counts: (3, 0, 0, 0), awaitingTest: 3
        ))
        let data = try await readDelivery(value).data
        XCTAssertEqual([data.needsDan, data.count(.test), data.working, data.needsYouTotal], [0, 3, 0, 3])
        XCTAssertEqual(data.items.map(\.tone), [.test, .test, .test])
        XCTAssertEqual(data.items.first?.line, "Checks failed \u{00b7} Headline 2716")
        let checks = value.separatingTests().items.first?.steps.first { $0.id == .checks }
        XCTAssertEqual(checks?.state, .current)
        XCTAssertEqual(checks?.detail, "Failing")

        // Failed checks on a test stay failed, once: the listed one in its test line, the other in its own row.
        var snapshot = JarvisWidgetSnapshot(delivery: .init(status: .ok, value: data))
        snapshot.updateFactory(
            now: checkedAt.addingTimeInterval(60), calendar: .current, language: .default,
            tasks: [
                try task("listed", state: "Running", issue: 2716, checks: "failure"),
                try task("unlisted", state: "Running", issue: 2800, checks: "failure", labels: #"["awaiting-test"]"#),
            ],
            confirmations: []
        )
        let factory = try XCTUnwrap(snapshot.factory.value)
        XCTAssertEqual(
            [factory.awaiting, factory.count(.test), factory.running, factory.failed, factory.needsYouTotal],
            [0, 3, 0, 2, 3]
        )
        XCTAssertEqual(factory.tasks.filter { $0.status == .failed }.map(\.id), ["unlisted"])
        // A test built without a Factory task still counts as failed.
        snapshot.updateFactory(
            now: checkedAt.addingTimeInterval(60), calendar: .current, language: .default, tasks: [], confirmations: []
        )
        XCTAssertEqual(snapshot.factory.value?.failed, 1)

        // The server's flags win over a stale label on the board.
        let decision = try parse(overview(
            items: [item(3, tone: "needs_dan", action: "Decide")], counts: (1, 0, 0, 0), awaitingTest: 0
        ))
        let kept = try await readDelivery(decision, labels: [3: ["awaiting-test"]]).data
        XCTAssertEqual([kept.needsDan, kept.count(.test)], [1, 0])

        // The server's figure also covers tests left out of a truncated list.
        let truncated = try parse(overview(
            items: [item(2729, tone: "needs_dan", action: "Try it", awaitingTest: true)],
            counts: (4, 0, 0, 0), awaitingTest: 3, truncated: true
        )).separatingTests()
        XCTAssertEqual([truncated.counts.needsDan, truncated.counts.tests ?? 0], [1, 3])
    }

    func testAStaleOrOlderBoardNeverTurnsAnOlderServersDecisionIntoATest() throws {
        let value = try parse(overview(items: [item(3, tone: "needs_dan", action: "Decide")], counts: (1, 0, 0, 0)))
        let current = try board([3: ["awaiting-test"]])
        XCTAssertEqual(value.separatingTests(current).items.map(\.tone), [.test])

        for outdated in [
            try board([3: ["awaiting-test"]], stale: true),
            try board([3: ["awaiting-test"]], fetchedAt: "2026-03-10T11:59:00.000Z"),
        ] {
            let kept = value.separatingTests(outdated)
            XCTAssertEqual(kept.items.map(\.tone), [.needsDan])
            XCTAssertEqual([kept.counts.needsDan, kept.counts.tests ?? 0], [1, 0])
        }
    }

    func testWrongStatusOrProjectIsAnInvalidResponse() {
        let body = overview(items: [], counts: (0, 0, 0, 0))
        XCTAssertThrowsError(try parse(body, status: 503))
        XCTAssertThrowsError(try parse(body, project: "2"))
        XCTAssertThrowsError(try parse(Data("{}".utf8)))
    }

    func testDeliveryWidgetKeepsOnlyOpenItemsNeedsDanFirstAndSaysWhereTheyStand() throws {
        let blocked = item(
            3, tone: "needs_dan", action: "Decide the label names", priority: "\"high\"",
            steps: steps(["complete", "complete", "needs_dan", "pending", "pending", "pending", "pending"]),
            area: "{\"name\":\"daily\",\"source\":\"label\"}"
        )
        let shipped = item(9, tone: "done", steps: steps(Array(repeating: "complete", count: 7)))
        let list = [item(5, tone: "queued"), item(6, tone: "working"), shipped, blocked, item(7, tone: "working"), item(8, tone: "queued")]
        let value = try parse(overview(items: list, counts: (1, 2, 2, 1)))
        let data = JarvisWidgetBuilder.delivery(now: Date(timeIntervalSince1970: 1_773_144_060), overviews: [value])
        XCTAssertEqual(data.items.map(\.id), [3, 6, 7])
        XCTAssertEqual([data.needsDan, data.working, data.queued, data.done], [1, 2, 2, 1])
        XCTAssertEqual(data.items.first?.line, "Decide the label names")
        XCTAssertEqual(JarvisWidgetPhrase.deliveryDetail(data.items[0]), "PR open 2/7 \u{00b7} High \u{00b7} daily")
        XCTAssertEqual(JarvisWidgetPhrase.needsYou(data.needsDan, language: .default), "1 needs you")
        XCTAssertEqual(JarvisWidgetKind.releasesMedium.topic, .releases)
        for topic in [JarvisWidgetKind.releasesMedium.topic, JarvisWidgetKind.lockFactory.topic] {
            XCTAssertEqual(JarvisWidgetLink.destination(for: JarvisWidgetLink.url(for: topic)), .softwareFactory)
        }
    }

    func testDeliveryWidgetTurnsStaleWhenTheBackendStopsRecheckingAndKeepsTheNumbers() throws {
        let value = try parse(overview(items: [item(6, tone: "working")], counts: (0, 1, 0, 0)))
        let generated = try XCTUnwrap(FactoryOverviewTime.date("2026-03-10T12:00:00Z"))
        let data = JarvisWidgetBuilder.delivery(now: generated.addingTimeInterval(60), overviews: [value])
        XCTAssertEqual(data.generatedAt, generated)

        func state(_ status: JarvisWidgetSnapshot.Section<JarvisDeliveryWidgetData>.Status, after: TimeInterval)
            -> JarvisWidgetViewState<JarvisDeliveryWidgetData> {
            let snapshot = JarvisWidgetSnapshot(delivery: .init(status: status, value: data))
            return JarvisWidgetTimeline.plan(for: .snapshot(snapshot), topic: .delivery, now: generated.addingTimeInterval(after))
                .entries[0].delivery
        }
        XCTAssertEqual(state(.ok, after: 10 * 60), .content(data, isStale: false))
        XCTAssertEqual(state(.ok, after: 31 * 60), .content(data, isStale: true))
        XCTAssertEqual(state(.error, after: 10 * 60), .content(data, isStale: true))

        let plan = JarvisWidgetTimeline.plan(
            for: .snapshot(JarvisWidgetSnapshot(delivery: .init(status: .ok, value: data))),
            topic: .delivery, now: generated.addingTimeInterval(10 * 60)
        )
        XCTAssertEqual(plan.entries.last?.date, generated.addingTimeInterval(30 * 60))
        XCTAssertEqual(plan.reloadAfter, generated.addingTimeInterval(25 * 60))

        var utc = Calendar(identifier: .gregorian)
        utc.timeZone = try XCTUnwrap(TimeZone(identifier: "UTC"))
        func asOf(_ data: JarvisDeliveryWidgetData, isStale: Bool, after: TimeInterval) -> String? {
            JarvisWidgetPhrase.deliveryAsOf(
                data, isStale: isStale, now: generated.addingTimeInterval(after), language: .default, calendar: utc
            )
        }
        XCTAssertNil(asOf(data, isStale: false, after: 10 * 60))
        XCTAssertEqual(asOf(data, isStale: true, after: 10 * 60), "As of 12:00")
        var partial = data
        partial.isStale = true
        XCTAssertEqual(asOf(partial, isStale: false, after: 10 * 60), "As of 12:00")
        let earlierDay = try XCTUnwrap(asOf(data, isStale: true, after: 86_400))
        XCTAssertTrue(earlierDay.contains("Mar"))
        XCTAssertFalse(earlierDay.contains("12:00"))

        // An old "nothing there" is not shown as a current empty state.
        let nothing = JarvisDeliveryWidgetData(generatedAt: generated, needsDan: 0, working: 0, queued: 0, done: 0, items: [])
        let old = JarvisWidgetSnapshot(delivery: .init(status: .ok, value: nothing))
        XCTAssertEqual(
            JarvisWidgetTimeline.plan(for: .snapshot(old), topic: .delivery, now: generated.addingTimeInterval(31 * 60))
                .entries[0].delivery,
            .content(nothing, isStale: true)
        )
    }

    private func task(
        _ id: String, state: String, ended: String = "null", issue: Int? = nil, checks: String? = nil,
        labels: String = "null"
    ) throws -> FactoryTaskRecord {
        let pull = checks.map {
            """
            "checkConclusion":"\($0)","pullRequest":{"number":57,"state":"open",\
            "url":"https://github.com/example/example/pull/57"},
            """
        } ?? ""
        return try JSONDecoder().decode(FactoryTaskRecord.self, from: Data("""
        {"id":"\(id)","projectId":"1","title":"Task \(id)","request":"Example","source":"board","agent":"codex",\
        "issueNumber":\(issue.map(String.init) ?? "null"),"issueLabels":\(labels),\(pull)\
        "state":"\(state)","priority":0,"attemptCount":1,"latestSessionEndReason":\(ended),\
        "createdAt":"2026-03-10T11:00:00Z"}
        """.utf8))
    }

    func testOneDecisionAndOneTechnicalFailureIsOneThingThatNeedsDanThroughADisconnectAndRetry() throws {
        let value = try parse(overview(
            items: [item(3, tone: "needs_dan", action: "Decide the label names")], counts: (1, 0, 0, 0)
        ))
        let tasks = [
            try task("crashed", state: "NeedsAttention", ended: "\"crashed\""),
            try task("paused", state: "Paused"),
            // Stopped on the listed decision itself: one row, not two.
            try task("decided", state: "Paused", issue: 3),
        ]
        let now = checkedAt.addingTimeInterval(60)
        var snapshot = JarvisWidgetSnapshot()
        func refresh(_ status: JarvisWidgetSnapshot.Section<JarvisDeliveryWidgetData>.Status, at date: Date) {
            snapshot.delivery = .init(status: status, value: JarvisWidgetBuilder.delivery(now: date, overviews: [value]))
            snapshot.updateFactory(
                now: date, calendar: .current, language: .default, tasks: tasks, confirmations: []
            )
        }
        func home() throws -> String {
            JarvisWidgetPhrase.now(try XCTUnwrap(snapshot.home.value), language: .default)
        }

        refresh(.ok, at: now)
        let factory = try XCTUnwrap(snapshot.factory.value)
        XCTAssertEqual([factory.awaiting, factory.failed, factory.count(.waiting)], [1, 1, 1])
        XCTAssertEqual(factory.tasks.map(\.status), [.awaiting, .failed, .waiting])
        XCTAssertEqual(factory.tasks.map(\.action), [nil, .retry, .resume])
        XCTAssertEqual(try home(), "1 needs you")

        // Disconnected: the delivery copy is old, so what is built from it is marked old and keeps its numbers.
        refresh(.offline, at: now.addingTimeInterval(60))
        XCTAssertEqual(snapshot.factory.status, .offline)
        XCTAssertEqual(snapshot.home.status, .offline)
        XCTAssertEqual(try home(), "1 needs you")

        refresh(.ok, at: now.addingTimeInterval(120))
        XCTAssertEqual(snapshot.factory.status, .ok)
        XCTAssertEqual(try home(), "1 needs you")

        // Without any delivery copy the number is unknown: the last figures stay, and a first read shows none.
        let lastFactory = snapshot.factory.value
        snapshot.delivery = .init(status: .error)
        snapshot.updateFactory(now: now, calendar: .current, language: .default, tasks: [], confirmations: [])
        XCTAssertEqual(snapshot.factory, .init(status: .error, value: lastFactory))
        var first = JarvisWidgetSnapshot(delivery: .init(status: .error))
        first.updateFactory(now: now, calendar: .current, language: .default, tasks: tasks, confirmations: [])
        XCTAssertNil(first.factory.value)
        XCTAssertNil(first.home.value)
        XCTAssertEqual(first.factory.status, .error)
    }

    func testFactoryAndHomeKeepTheCheckedTimeAndNeverReadAsQuietWhenNotCurrent() throws {
        let value = try parse(overview(items: [], counts: (0, 0, 0, 0)))
        let written = checkedAt.addingTimeInterval(60)
        let current = JarvisWidgetBuilder.delivery(now: written, overviews: [value])
        var partial = current
        partial.isStale = true
        var utc = Calendar(identifier: .gregorian)
        utc.timeZone = try XCTUnwrap(TimeZone(identifier: "UTC"))

        func check(
            _ delivery: JarvisDeliveryWidgetData,
            status: JarvisWidgetSnapshot.Section<JarvisDeliveryWidgetData>.Status = .ok,
            after: TimeInterval = 120, line: String?
        ) throws {
            var snapshot = JarvisWidgetSnapshot(delivery: .init(status: status, value: delivery))
            snapshot.updateFactory(now: written, calendar: utc, language: .default, tasks: [], confirmations: [])
            XCTAssertEqual(snapshot.factory.value?.generatedAt, checkedAt)
            let date = checkedAt.addingTimeInterval(after)
            func entry(_ topic: JarvisWidgetTopic) -> JarvisWidgetEntry {
                JarvisWidgetTimeline.plan(for: .snapshot(snapshot), topic: topic, now: date).entries[0]
            }

            guard case .content(let home, let stale) = entry(.home).home else { return XCTFail("No Home figures") }
            XCTAssertEqual(home.generatedAt, checkedAt)
            XCTAssertEqual(stale, line != nil)
            let age = JarvisWidgetPhrase.asOf(
                home.generatedAt, isStale: stale, now: date, language: .default, calendar: utc
            )
            XCTAssertEqual(
                JarvisWidgetPhrase.decisionLine(home.approvals, tests: home.tests ?? 0, asOf: age, language: .default),
                line
            )

            // A current "nothing" is the empty state; an old one keeps its figures, marked old.
            switch entry(.factory).factory {
            case .empty: XCTAssertNil(line)
            case .content(_, let factoryStale): XCTAssertEqual([factoryStale, line != nil], [true, true])
            default: XCTFail("No Factory figures")
            }
        }

        let old = "0 need you \u{00b7} As of 12:00"
        try check(current, line: nil)
        try check(current, status: .offline, line: old)
        try check(partial, line: old)
        try check(current, after: 31 * 60, line: old)

        // Tests seen before a disconnect stay counted, marked old; a fresh read that finds none clears them.
        var testing = current
        testing.tests = 3
        try check(testing, status: .offline, line: "3 awaiting test \u{00b7} As of 12:00")
        try check(testing, after: 31 * 60, line: "3 awaiting test \u{00b7} As of 12:00")
        var snapshot = JarvisWidgetSnapshot(delivery: .init(status: .offline, value: testing))
        snapshot.updateFactory(now: written, calendar: utc, language: .default, tasks: [], confirmations: [])
        XCTAssertEqual(snapshot.factory.value?.needsYouTotal, 3)
        snapshot.delivery = .init(status: .ok, value: current)
        snapshot.updateFactory(now: written, calendar: utc, language: .default, tasks: [], confirmations: [])
        XCTAssertEqual(snapshot.factory.status, .ok)
        XCTAssertEqual(snapshot.factory.value?.needsYouTotal, 0)
        XCTAssertEqual(snapshot.home.value?.needsYouTotal, 0)
    }

    func testFailedAndPausedTasksNeverReadAsQuietAndAreCountedBeyondTheFiveRows() throws {
        func factory(_ records: [FactoryTaskRecord]) -> JarvisFactoryWidgetData {
            JarvisWidgetBuilder.factory(
                now: checkedAt, calendar: .current, language: .default, tasks: records, confirmations: [],
                decisions: JarvisDeliveryWidgetData(
                    generatedAt: checkedAt, needsDan: 0, working: 0, queued: 0, done: 0, items: []
                )
            )
        }
        func line(_ data: JarvisFactoryWidgetData) -> String? {
            JarvisWidgetPhrase.factoryAttention(data, language: .default)
        }
        let paused = try (1...6).map { try task("paused\($0)", state: "Paused") }
        let crashed = try task("crashed", state: "NeedsAttention", ended: "\"crashed\"")

        var data = factory(paused)
        XCTAssertEqual(data.tasks.count, 5)
        XCTAssertEqual(data.count(.waiting), 6)
        XCTAssertEqual(line(data), "6 waiting")

        data = factory(paused + [crashed])
        XCTAssertEqual(line(data), "1 failed")
        let aged = JarvisWidgetPhrase.factoryLockLines(data, asOf: "As of 12:00", language: .default)
        XCTAssertEqual([aged.first, aged.second ?? ""], ["1 failed", "As of 12:00"])
        data.awaiting = 2
        XCTAssertEqual(line(data), "2 need you \u{00b7} 1 failed")
        let quiet = factory([])
        XCTAssertNil(line(quiet))
        XCTAssertNil(JarvisWidgetPhrase.factoryLockDetail(quiet))
        XCTAssertEqual(JarvisNeedsYouTone(decisions: quiet.awaiting, tests: quiet.count(.test)), .quiet)

        // A snapshot stored before the total existed still decodes and counts its rows.
        var object = try XCTUnwrap(
            JSONSerialization.jsonObject(with: JSONEncoder().encode(factory(paused))) as? [String: Any]
        )
        object["waiting"] = nil
        object["tests"] = nil
        let old = try JSONDecoder().decode(
            JarvisFactoryWidgetData.self, from: JSONSerialization.data(withJSONObject: object)
        )
        XCTAssertNil(old.waiting)
        XCTAssertEqual(line(old), "5 waiting")
    }

    func testAPullRequestWithFailedChecksIsFailedOnceAndAPassingOneStaysInReview() throws {
        func factory(_ state: String, checks: String) throws -> JarvisFactoryWidgetData {
            JarvisWidgetBuilder.factory(
                now: checkedAt, calendar: .current, language: .default,
                tasks: [try task("pr", state: state, checks: checks)], confirmations: [],
                decisions: JarvisDeliveryWidgetData(
                    generatedAt: checkedAt, needsDan: 0, working: 0, queued: 0, done: 0, items: []
                )
            )
        }
        func counts(_ data: JarvisFactoryWidgetData) -> [Int] {
            [data.awaiting, data.failed, data.count(.waiting), data.review]
        }
        func attention(_ data: JarvisFactoryWidgetData) -> String? {
            JarvisWidgetPhrase.factoryAttention(data, language: .default)
        }

        let failed = try factory("Ready", checks: "failure")
        XCTAssertEqual(counts(failed), [0, 1, 0, 0])
        XCTAssertEqual(failed.tasks.map(\.status), [.failed])
        XCTAssertEqual(failed.tasks.map(\.action), [nil])
        XCTAssertEqual(attention(failed), "1 failed")
        XCTAssertEqual(JarvisWidgetPhrase.factoryLockDetail(failed), "PR 57 \u{00b7} checks failed")
        XCTAssertEqual(counts(try factory("Paused", checks: "failure")), [0, 1, 0, 0])

        let passed = try factory("Ready", checks: "success")
        XCTAssertEqual(counts(passed), [0, 0, 0, 1])
        XCTAssertNil(attention(passed))
        XCTAssertEqual(JarvisWidgetPhrase.factoryLockDetail(passed), "PR 57 \u{00b7} checks passed")
    }

    func testASnapshotWrittenBeforeTheDeliverySectionStillDecodes() throws {
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .iso8601
        var object = try XCTUnwrap(
            JSONSerialization.jsonObject(with: encoder.encode(JarvisWidgetSnapshot())) as? [String: Any]
        )
        object["delivery"] = nil
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        let old = try decoder.decode(JarvisWidgetSnapshot.self, from: JSONSerialization.data(withJSONObject: object))
        XCTAssertEqual(old.delivery.status, .loading)
        XCTAssertNil(old.delivery.value)
    }

    // MARK: Factory freshness and one source per count (#2761)

    private func report(
        _ items: [String], counts: (Int, Int, Int, Int), awaitingTest: Int, at time: String = "2026-03-10T12:00:00Z"
    ) throws -> FactoryOverview {
        let body = String(decoding: overview(items: items, counts: counts, awaitingTest: awaitingTest), as: UTF8.self)
        return try parse(Data(body.replacingOccurrences(
            of: "\"generatedAt\":\"2026-03-10T12:00:00Z\"", with: "\"generatedAt\":\"\(time)\""
        ).utf8))
    }

    /// Dan's screenshot: the phone's board predated two answered decisions and counted a deferred test.
    private func answeredSinceTheBoard() throws -> (board: FactoryBoard, report: FactoryOverview) {
        let old = try board([
            2634: ["needs-decision"], 2762: ["needs-decision"], 1: ["awaiting-test"], 2: ["awaiting-test"],
            2730: ["awaiting-test", "deferred"],
        ], fetchedAt: "2026-03-10T07:00:00Z")
        let flagged = [1, 2].map { item($0, tone: "needs_dan", action: "Try it", awaitingTest: true) }
        let fresh = try report(
            flagged + [item(2634, tone: "working"), item(2762, tone: "queued"), item(2730, tone: "queued")],
            counts: (2, 1, 2, 0), awaitingTest: 2
        )
        return (old, fresh)
    }

    func testAnOlderBoardNeverRedrawsAnsweredDecisionsOrCountsHeldTests() throws {
        let value = try answeredSinceTheBoard()
        let labelsOnly = FactoryFloor.rows(from: value.board, report: nil)
        XCTAssertEqual(labelsOnly.filter(\.needsDecision).map(\.id), [2634, 2762])
        XCTAssertEqual(labelsOnly.filter(\.isAwaitingTest).map(\.id), [1, 2, 2730])

        var feed = FactoryProjectFeed()
        feed.accept(value.board)
        feed.accept(value.report)
        let shown = try XCTUnwrap(feed.report)
        XCTAssertEqual([shown.count(of: .needsDan), shown.count(of: .test)], [0, 2])
        let rows = FactoryFloor.rows(from: value.board, report: shown)
        XCTAssertEqual(rows.filter(\.isAwaitingTest).map(\.id), [1, 2])
        XCTAssertEqual(rows.filter { $0.column == .inProgress }.map(\.id), [2634])
        XCTAssertEqual(rows.filter { $0.column == .backlog }.map(\.id), [2762, 2730])
        XCTAssertFalse(rows.contains(where: \.needsDecision))
        XCTAssertEqual(rows.filter(\.needsYou).map(\.id), [1, 2])
    }

    func testAReportOlderThanTheBoardLeavesTheLabelsInCharge() throws {
        let newBoard = try board([1: ["awaiting-test"], 2: ["needs-decision"]])
        let older = try report(
            [item(1, tone: "working"), item(2, tone: "working")], counts: (0, 2, 0, 0), awaitingTest: 0,
            at: "2026-03-10T07:00:00Z"
        )
        let rows = FactoryFloor.rows(from: newBoard, report: older.separatingTests())
        XCTAssertEqual(rows.filter(\.needsDecision).map(\.id), [2])
        XCTAssertEqual(rows.filter(\.isAwaitingTest).map(\.id), [1])
    }

    func testOnlyAProvenReportMayStandInForNow() throws {
        let opened = checkedAt
        let value = try report([], counts: (0, 0, 0, 0), awaitingTest: 0)
        var feed = FactoryProjectFeed()
        feed.accept(value)
        XCTAssertNotNil(feed.report)
        XCTAssertNil(feed.provenReport, "A kept copy proves nothing")
        func read(at seconds: TimeInterval, succeeds: Bool) {
            feed.require(since: opened.addingTimeInterval(seconds), quiet: true)
            XCTAssertNotNil(feed.beginRead())
            if succeeds { feed.accept(value) }
            feed.finishRead(succeeded: succeeds)
        }
        read(at: 0, succeeds: true)
        XCTAssertNotNil(feed.provenReport)
        feed.noteChange(at: opened.addingTimeInterval(40))
        XCTAssertNil(feed.provenReport, "A change not read yet overtakes it")
        read(at: 40, succeeds: false)
        XCTAssertEqual(feed.state, .current, "The page still says nothing")
        XCTAssertNil(feed.provenReport)
        read(at: 80, succeeds: true)
        XCTAssertNotNil(feed.provenReport)
        feed.finishCheck(succeeded: false)
        XCTAssertNil(feed.provenReport, "A failed check takes the proof away")
        feed.finishCheck(succeeded: true)
        XCTAssertNotNil(feed.provenReport)
    }

    func testEventReadsHappenQuietlyAndOnlyAskedForOrRepeatedFailuresShow() throws {
        let opened = checkedAt
        var feed = FactoryProjectFeed()
        feed.require(since: opened)
        XCTAssertNotNil(feed.beginRead())
        feed.accept(try report([], counts: (0, 0, 0, 0), awaitingTest: 0))
        feed.finishRead(succeeded: true)
        for (seconds, expected) in [(40.0, FactoryReadState.current), (80.0, .lastAvailable)] {
            feed.require(since: opened.addingTimeInterval(seconds), quiet: true)
            XCTAssertEqual(feed.state, .current, "A server event shows nothing")
            XCTAssertNotNil(feed.beginRead())
            feed.finishRead(succeeded: false)
            XCTAssertEqual(feed.state, expected, "One lost read changes nothing; a second says so")
        }
        // Pulling asks anew, and its failure says so at once.
        feed.require(since: opened.addingTimeInterval(90))
        XCTAssertEqual(feed.state, .updating)
        XCTAssertNotNil(feed.beginRead())
        feed.finishRead(succeeded: false)
        XCTAssertEqual(feed.state, .lastAvailable)
        feed.require(since: opened.addingTimeInterval(120))
        _ = feed.beginRead()
        feed.finishRead(succeeded: true)
        XCTAssertTrue(feed.state == .current && feed.hasConfirmed)
        // A board brought on screen is read for the same reason, and says when it cannot be.
        feed.showBoard()
        XCTAssertEqual(feed.beginRead(), opened.addingTimeInterval(120))
        XCTAssertEqual(feed.state, .updating)
        feed.finishRead(succeeded: false)
        XCTAssertEqual(feed.state, .lastAvailable)
    }

    func testABurstOfEventsMakesOneReadAndAFailingOneWaitsLonger() {
        var pacer = FactoryRefreshPacer()
        let start = checkedAt
        XCTAssertEqual(pacer.delay(for: "1", now: start), FactoryRefreshPacer.burst)
        XCTAssertNil(pacer.delay(for: "1", now: start.addingTimeInterval(1)), "The burst is one read")
        XCTAssertEqual(pacer.delay(for: "2", now: start), FactoryRefreshPacer.burst)
        pacer.fired("1")
        pacer.startedRead("1", at: start)
        XCTAssertEqual(pacer.delay(for: "1", now: start.addingTimeInterval(10)), 20, "Reads start 30 s apart")
        pacer.fired("1")
        pacer.finishedRead("1", succeeded: false)
        pacer.finishedRead("1", succeeded: false)
        XCTAssertEqual(pacer.delay(for: "1", now: start.addingTimeInterval(10)), 110)
        pacer.fired("1")
        for _ in 0..<10 { pacer.finishedRead("1", succeeded: false) }
        XCTAssertEqual(pacer.delay(for: "1", now: start), FactoryRefreshPacer.longest)
        pacer.fired("1")
        pacer.finishedRead("1", succeeded: true)
        XCTAssertEqual(pacer.delay(for: "1", now: start.addingTimeInterval(40)), FactoryRefreshPacer.burst)
    }

    /// A slow server answers with its earlier reading and sends a board event once the fresh one is ready.
    func testAStaleAnswerLetsItsEventReadSoonOnceAndAVisitChecksItOnce() throws {
        var pacer = FactoryRefreshPacer()
        let start = checkedAt
        pacer.startedRead("1", at: start)
        pacer.finishedRead("1", succeeded: true, stale: true)
        XCTAssertEqual(pacer.delay(for: "1", now: start.addingTimeInterval(8)), FactoryRefreshPacer.burst)
        pacer.fired("1")
        // Still stale: the next event is paced like any other, so a stuck server is never hammered.
        pacer.startedRead("1", at: start.addingTimeInterval(10))
        pacer.finishedRead("1", succeeded: true, stale: true)
        XCTAssertEqual(pacer.delay(for: "1", now: start.addingTimeInterval(11)), 29)
        pacer.fired("1")
        pacer.startedRead("1", at: start.addingTimeInterval(40))
        pacer.finishedRead("1", succeeded: true)
        pacer.startedRead("1", at: start.addingTimeInterval(80))
        pacer.finishedRead("1", succeeded: true, stale: true)
        XCTAssertEqual(pacer.delay(for: "1", now: start.addingTimeInterval(81)), FactoryRefreshPacer.burst)

        let stale = try parse(Data(String(
            decoding: overview(items: [], counts: (0, 0, 0, 0), awaitingTest: 0), as: UTF8.self)
            .replacingOccurrences(of: "\"stale\":false,\"doneWindowHours\"", with: "\"stale\":true,\"doneWindowHours\"")
            .utf8))
        XCTAssertTrue(stale.stale)
        var feed = FactoryProjectFeed()
        feed.accept(stale)
        XCTAssertTrue(feed.lastAnswerStale)
        // A visit checks it once, in case the event was missed; the same visit asking again changes nothing.
        let visited = start.addingTimeInterval(-60)
        feed.revisit(since: visited, now: start)
        XCTAssertEqual(feed.beginRead(), start)
        feed.accept(stale)
        feed.finishRead(succeeded: true)
        feed.revisit(since: visited, now: start.addingTimeInterval(1))
        XCTAssertNil(feed.beginRead())
    }

    /// A read already running when a task was asked for says nothing about its row; the one made for it does.
    func testATaskRowWaitsForTheReadMadeForItThenIsThereOrGone() throws {
        let empty = try JSONDecoder().decode(FactoryBoard.self, from: Data(
            #"{"project":{"id":"1","repo":"example/example"},"fetchedAt":"2026-03-10T12:00:00Z","stale":false,"columns":[]}"#.utf8))
        let asked = Date(timeIntervalSince1970: 1_800_000_000)
        var feed = FactoryProjectFeed()
        feed.require(since: asked.addingTimeInterval(-30), board: true)
        XCTAssertNotNil(feed.beginRead())
        feed.require(since: asked, board: true, quiet: true)
        XCTAssertEqual(feed.taskRow("21", since: asked), .waiting)
        feed.accept(empty)
        feed.finishRead(succeeded: true)
        XCTAssertEqual(feed.taskRow("21", since: asked), .waiting, "That read began before he asked")
        XCTAssertNotNil(feed.beginRead())
        XCTAssertEqual(feed.taskRow("21", since: asked), .waiting)
        feed.finishRead(succeeded: false)
        XCTAssertEqual(feed.taskRow("21", since: asked), .gone)
    }

    func testASlowAnswerIsNotOfflineAndAnAnsweredTestLeavesTheBoardAndHome() async throws {
        XCTAssertFalse(JarvisFactoryConnectionPolicy.isNetworkFailure(JarvisClientError.timedOut))
        XCTAssertFalse(JarvisFactoryConnectionPolicy.isNetworkFailure(URLError(.timedOut)))
        XCTAssertTrue(JarvisFactoryConnectionPolicy.isNetworkFailure(JarvisClientError.networkFailure))

        let cards = try board([1: ["awaiting-test"], 2: ["needs-decision"]]).answering([1, 2])
        XCTAssertEqual(cards.columns.flatMap(\.cards).map(\.id), [2], "Only an answered test leaves")

        let tests = [1, 2].map { item($0, tone: "needs_dan", action: "Try it", awaitingTest: true) }
        let value = try report(tests, counts: (2, 0, 0, 0), awaitingTest: 2)
        let saved = try await readDelivery(value)
        let list = [project("1")]
        let answered = try await FactoryDeliveryReader.load(
            now: checkedAt,
            projects: { JarvisResolved(value: list, error: nil) },
            overview: { _ in JarvisResolved(value: value, error: nil) },
            board: { _ in JarvisResolved(value: nil, error: nil) },
            answered: { report in
                var report = report
                report.items.removeAll { $0.id == 1 }
                report.counts.tests = 1
                return report
            }
        )
        var state = FactoryDeliveryHomeState()
        state.finish(state.begin(), .success(saved))
        XCTAssertEqual(state.data?.tests, 2)
        // Returning Home shows the kept copy without the answered test at once.
        let returned = state.begin(opening: true)
        state.showCached(answered, for: returned)
        XCTAssertEqual(state.data?.tests, 1)
    }

    func testAnOlderCopyNeverConfirmsAPull() throws {
        var feed = FactoryProjectFeed()
        feed.require(since: checkedAt, board: true)
        _ = feed.beginRead()
        feed.accept(try report([], counts: (0, 0, 0, 0), awaitingTest: 0))
        feed.accept(try board(fetchedAt: "2026-03-10T12:00:00Z"))
        feed.finishRead(succeeded: true)
        XCTAssertEqual(feed.state, .current)

        for (seconds, olderReport) in [(60.0, true), (120.0, false)] {
            let pulled = checkedAt.addingTimeInterval(seconds)
            feed.require(since: pulled, board: true)
            _ = feed.beginRead()
            XCTAssertEqual(
                feed.accept(try report([], counts: (0, 0, 0, 0), awaitingTest: 0,
                                       at: olderReport ? "2026-03-10T11:00:00Z" : "2026-03-10T12:00:00Z")),
                !olderReport)
            XCTAssertEqual(
                feed.accept(try board(fetchedAt: olderReport ? "2026-03-10T12:00:00Z" : "2026-03-10T11:00:00Z",
                                      stale: true)),
                olderReport)
            feed.finishRead(succeeded: true)
            XCTAssertEqual(feed.state, .lastAvailable)
            XCTAssertTrue(feed.hasAnswered(since: pulled), "The pull ends")
        }
    }

    func testABurstOfChangesNeverDisturbsTheListOrHoldsAPull() throws {
        let opened = checkedAt
        var feed = FactoryProjectFeed()
        feed.require(since: opened)
        _ = feed.beginRead()
        feed.accept(try report([], counts: (0, 0, 0, 0), awaitingTest: 0))
        feed.finishRead(succeeded: true)

        // The backend marks a board stale when a change overtook its read; the next event reads it again.
        for (seconds, stale, expected) in [
            (40.0, true, FactoryReadState.current), (80.0, false, .current), (120.0, true, .current),
            (160.0, true, .partial),
        ] {
            feed.require(since: opened.addingTimeInterval(seconds), board: true, quiet: true)
            _ = feed.beginRead()
            feed.accept(try board(fetchedAt: "2026-03-10T12:0\(Int(seconds) / 40):00Z", stale: stale))
            XCTAssertNotEqual(feed.state, .lastAvailable)
            feed.finishRead(succeeded: true)
            XCTAssertEqual(feed.state, expected, "at \(seconds)")
        }

        // Dan pulls while a change's read runs, and more changes keep arriving.
        feed.require(since: opened.addingTimeInterval(200), quiet: true)
        _ = feed.beginRead()
        let pulled = opened.addingTimeInterval(201)
        feed.require(since: pulled)
        XCTAssertTrue(feed.failureWouldShow, "He asked, so a failure is said")
        feed.finishRead(succeeded: true)
        XCTAssertFalse(feed.hasAnswered(since: pulled), "That read began before he pulled")
        _ = feed.beginRead()
        feed.require(since: opened.addingTimeInterval(230), quiet: true)
        feed.finishRead(succeeded: true)
        XCTAssertTrue(feed.hasAnswered(since: pulled), "The pull ends although another read is owed")
        XCTAssertNotNil(feed.beginRead())
        XCTAssertFalse(feed.failureWouldShow, "One failed read behind the page says nothing")
    }

    func testAnOlderReportFromABusyServerNeverAddsAnAnsweredTestBack() async throws {
        let tests = [1, 2].map { item($0, tone: "needs_dan", action: "Try it", awaitingTest: true) }
        let newer = try await readDelivery(report(
            [tests[1]], counts: (1, 0, 0, 0), awaitingTest: 1, at: "2026-03-10T12:05:00Z"))
        let older = try await readDelivery(report(tests, counts: (2, 0, 0, 0), awaitingTest: 2))
        var state = FactoryDeliveryHomeState()
        state.finish(state.begin(), .success(newer))
        state.finish(state.begin(), .success(older))
        XCTAssertEqual(state.data?.tests, 1)
    }

    func testAProjectFeedNeverCallsAnOlderCopyCurrentAndReadsOncePerReason() throws {
        let opened = checkedAt
        let answered = checkedAt.addingTimeInterval(30)
        let before = try report([item(3, tone: "needs_dan", action: "Decide")], counts: (1, 0, 0, 0), awaitingTest: 0)
        let after = try report(
            [item(3, tone: "working")], counts: (0, 1, 0, 0), awaitingTest: 0, at: "2026-03-10T12:01:00Z"
        )
        var feed = FactoryProjectFeed()
        XCTAssertEqual(feed.state, .loading)
        XCTAssertNil(feed.beginRead())
        feed.require(since: opened)
        feed.accept(before)
        XCTAssertEqual(feed.state, .updating)
        XCTAssertEqual(feed.beginRead(), opened)
        XCTAssertNil(feed.beginRead(), "One read at a time")
        feed.require(since: answered)
        XCTAssertNil(feed.beginRead())
        feed.finishRead(succeeded: true)
        XCTAssertEqual(feed.state, .updating, "The read began before Dan answered")
        XCTAssertEqual(feed.beginRead(), answered)
        feed.accept(after)
        feed.finishRead(succeeded: true)
        XCTAssertEqual(feed.state, .current)
        XCTAssertNil(feed.beginRead(), "No read without a reason")

        feed.accept(before)
        XCTAssertEqual(feed.report?.count(of: .needsDan), 0, "A late older answer never brings the decision back")

        feed.require(since: answered.addingTimeInterval(30))
        XCTAssertNotNil(feed.beginRead())
        feed.finishRead(succeeded: false)
        XCTAssertEqual(feed.state, .lastAvailable)
        XCTAssertNil(feed.beginRead(), "A failure waits for a new reason")

        var missing = FactoryProjectFeed()
        missing.require(since: opened)
        XCTAssertNotNil(missing.beginRead())
        missing.finishRead(succeeded: false)
        XCTAssertEqual(missing.state, .unavailable)
        XCTAssertNil(missing.report)
    }

    func testLeavingAProjectStopsAskingForItsBoardAndItsOldCardsNoLongerDateTheFigures() throws {
        var feed = FactoryProjectFeed()
        feed.require(since: checkedAt, board: true)
        XCTAssertNotNil(feed.beginRead())
        feed.accept(try board(fetchedAt: "2026-03-10T07:00:00Z", stale: true))
        feed.accept(try report([], counts: (0, 0, 0, 0), awaitingTest: 0))
        feed.finishRead(succeeded: true)
        XCTAssertEqual(feed.state, .partial)

        feed.require(since: checkedAt.addingTimeInterval(30))
        XCTAssertFalse(feed.wantsBoard)
        XCTAssertNotNil(feed.beginRead())
        feed.finishRead(succeeded: true)
        XCTAssertEqual(feed.state, .current)
        XCTAssertEqual(feed.checkedAt, checkedAt)
    }

    func testAnOlderServerWithoutTheBoardCountsNothingRatherThanTestsAsDecisions() throws {
        var feed = FactoryProjectFeed()
        feed.accept(try parse(overview(items: [item(1, tone: "needs_dan", action: "Try it")], counts: (1, 0, 0, 0))))
        XCTAssertNil(feed.report)
        feed.accept(try board([1: ["awaiting-test"]]))
        XCTAssertEqual(feed.report?.count(of: .needsDan), 0)
        XCTAssertEqual(feed.report?.count(of: .test), 1)
    }

    func testADeepLinkOpensTheExactSubsetOfItsProjectAndAReturnKeepsIt() {
        let link = JarvisWidgetLink.url(for: FactoryWorkFocus(projectID: "2", tone: .test, issue: 2858))
        XCTAssertEqual(link.absoluteString, "jarvis-widget://delivery?project=2&tone=test&issue=2858")
        XCTAssertEqual(JarvisWidgetLink.destination(for: link), .softwareFactory)
        XCTAssertEqual(
            JarvisWidgetLink.factoryFocus(for: link), FactoryWorkFocus(projectID: "2", tone: .test, issue: 2858))
        XCTAssertNil(JarvisWidgetLink.factoryFocus(for: JarvisWidgetLink.url(for: .delivery)))
        for bad in ["jarvis-widget://delivery?tone=test&project=x", "jarvis-widget://delivery?tone=test&issue=0",
                    "jarvis-widget://notes?tone=test"] {
            XCTAssertNil(JarvisWidgetLink.factoryFocus(for: URL(string: bad)!), bad)
        }
        var context = FactoryViewContext()
        XCTAssertNil(context.projectID)
        context.apply(FactoryWorkFocus(projectID: "2", tone: .test, issue: 10, elsewhere: 3), listed: ["1", "2"])
        XCTAssertEqual(context.projectID, "2")
        XCTAssertEqual(context.segment, .floor)
        XCTAssertEqual(context.expandedGroups, [.test])
        XCTAssertEqual(context.expandedIssue, 10)
        XCTAssertEqual(context.focus?.elsewhere, 3)
        context.segment = .tasks
        context.expandedQueue = [.backlog]
        context.open("2")
        XCTAssertEqual(context.segment, .tasks, "The same project keeps where Dan was")
        XCTAssertEqual(context.expandedQueue, [.backlog])
        context.open("1")
        XCTAssertEqual(context.segment, .floor)
        XCTAssertNil(context.focus)
        XCTAssertEqual(context.expandedGroups, [.needsDan, .test])
        context.apply(FactoryWorkFocus(projectID: nil, tone: .needsDan), listed: ["2"])
        XCTAssertEqual(context.projectID, "1", "Without a project the open one stays")
        context.showProjects()
        XCTAssertNil(context.projectID)
        context.showTask("21", projectID: "2")
        XCTAssertEqual([context.projectID, context.expandedTaskID], ["2", "21"])
        XCTAssertEqual(context.segment, .tasks)
    }

    func testOpeningHomeShowsTheSavedCountsAsUpdatingAndNeverOverAnAnswer() async throws {
        let saved = try await readDelivery(mixedOverview())
        var state = FactoryDeliveryHomeState()
        let opened = state.begin(opening: true)
        state.showCached(saved, for: opened)
        XCTAssertEqual(state.data?.needsDan, 1)
        XCTAssertTrue(state.isUpdating)
        let quiet = try await readDelivery(parse(overview(items: [], counts: (0, 0, 0, 0), awaitingTest: 0)))
        state.finish(opened, .success(quiet))
        XCTAssertEqual(state.data?.needsDan, 0)
        XCTAssertFalse(state.isUpdating)
        let periodic = state.begin()
        state.showCached(saved, for: periodic)
        XCTAssertEqual(state.data?.needsDan, 0, "A saved copy never replaces an answer on screen")
        XCTAssertFalse(state.isUpdating)
    }

    // MARK: Launch warm-up and quiet returns (#2946)

    private actor Requests {
        private(set) var paths: [String] = []
        private var gate: [CheckedContinuation<Bool, Never>] = []
        private var holding = true

        /// False when the held request was released as a failure.
        @discardableResult
        func record(_ path: String) async -> Bool {
            paths.append(path)
            guard holding else { return true }
            return await withCheckedContinuation { gate.append($0) }
        }

        func release(succeeding: Bool = true) {
            holding = false
            gate.forEach { $0.resume(returning: succeeding) }
            gate = []
        }

        func clear() { paths = [] }
    }

    private final class MovingClock: @unchecked Sendable {
        private let lock = NSLock()
        private var date = Date(timeIntervalSince1970: 1_800_000_000)
        var now: Date { lock.withLock { date } }
        func advance(_ seconds: TimeInterval) { lock.withLock { date += seconds } }
    }

    private static func overviewRepository(
        _ cache: JarvisCache, _ id: String, _ requests: Requests, value: FactoryOverview
    ) -> JarvisRepository<FactoryOverview> {
        JarvisRepository(cache: cache, kind: .factory, scope: "overview:\(id)") { _ in
            await requests.record(id)
            return .modified(value, validator: nil)
        }
    }

    /// The Factory store's project read, built from the shared policy, repository and feed. Returns the states seen.
    private static func factoryRead(
        _ repository: JarvisRepository<FactoryOverview>, into feed: inout FactoryProjectFeed
    ) async -> [FactoryReadState] {
        guard let since = feed.beginRead() else { return [] }
        var states = [feed.state]
        var succeeded = false
        let required = FactoryReadPolicy.requirement(since: since, shown: feed.overview)
        for await update in repository.updates(newerThan: required, onlyIfRequired: true) {
            switch update {
            case .cached(let value, let isStale):
                feed.accept(value)
                succeeded = !isStale
            case .fresh(let value):
                feed.accept(value)
                succeeded = true
            case .failed: succeeded = false
            case .refreshing: break
            }
            states.append(feed.state)
        }
        feed.finishRead(succeeded: succeeded)
        return states + [feed.state]
    }

    func testTheLaunchWarmUpAndHomeShareOneSlowReadInEitherOrder() async throws {
        let value = try parse(overview(items: [], counts: (0, 0, 0, 0), awaitingTest: 0))
        let list = ["1", "2", "3", "4"].map(project)
        for homeStartsFirst in [true, false] {
            let cache = JarvisCache(storage: JarvisInMemoryCacheStorage())
            await cache.bind(account: "test")
            let requests = Requests()
            let projects = JarvisRepository<[FactoryProject]>(cache: cache, kind: .factory, scope: "projects") { _ in
                await requests.record("projects")
                return .modified(list, validator: nil)
            }
            @Sendable func home() async throws -> JarvisDeliveryLoad {
                let since = Date().addingTimeInterval(-FactoryReadPolicy.homeOpeningAge)
                return try await FactoryDeliveryReader.load(
                    now: Date(),
                    projects: { await projects.resolve(newerThan: since) },
                    overview: { id in
                        await Self.overviewRepository(cache, id, requests, value: value).resolve(newerThan: since)
                    },
                    board: { _ in .init(value: nil, error: nil) }
                )
            }
            @Sendable func warm() async {
                let since = FactoryReadPolicy.visitSince(Date())
                var listed: [FactoryProject] = []
                for await update in projects.updates(newerThan: { _ in since }, onlyIfRequired: true) {
                    if case .fresh(let value) = update { listed = value }
                    if case .cached(let value, _) = update { listed = value }
                }
                await withTaskGroup(of: Void.self) { group in
                    for project in listed.prefix(FactoryReadPolicy.warmedProjects) {
                        group.addTask {
                            var feed = FactoryProjectFeed()
                            feed.revisit(since: since)
                            _ = await Self.factoryRead(
                                Self.overviewRepository(cache, project.id, requests, value: value), into: &feed)
                            XCTAssertEqual(feed.state, .current)
                        }
                    }
                }
            }
            let first = Task { if homeStartsFirst { _ = try? await home() } else { await warm() } }
            while await requests.paths.isEmpty { try await Task.sleep(for: .milliseconds(5)) }
            try await Task.sleep(for: .milliseconds(20))
            let second = Task { if homeStartsFirst { await warm() } else { _ = try? await home() } }
            try await Task.sleep(for: .milliseconds(50))
            await requests.release()
            await first.value
            await second.value
            let paths = await requests.paths
            XCTAssertEqual(paths.sorted(), ["1", "2", "3", "projects"], "Home first: \(homeStartsFirst)")
        }
    }

    func testAReturnShowsKeptFiguresAndReadsOnlyOldOnesBehindThem() async throws {
        let clock = MovingClock()
        let cache = JarvisCache(storage: JarvisInMemoryCacheStorage(), now: { clock.now })
        await cache.bind(account: "test")
        let requests = Requests()
        await requests.release()
        let value = try parse(overview(items: [], counts: (0, 0, 0, 0), awaitingTest: 0))
        let repository = Self.overviewRepository(cache, "1", requests, value: value)
        var feed = FactoryProjectFeed()
        feed.revisit(since: FactoryReadPolicy.visitSince(clock.now))
        _ = await Self.factoryRead(repository, into: &feed)

        clock.advance(60)
        feed.revisit(since: FactoryReadPolicy.visitSince(clock.now))
        var states = await Self.factoryRead(repository, into: &feed)
        var count = await requests.paths.count
        XCTAssertEqual(count, 1, "A minute later nothing is asked")
        XCTAssertFalse(states.contains(.updating))
        XCTAssertEqual(feed.state, .current)

        clock.advance(600)
        feed.revisit(since: FactoryReadPolicy.visitSince(clock.now))
        states = await Self.factoryRead(repository, into: &feed)
        count = await requests.paths.count
        XCTAssertEqual(count, 2)
        XCTAssertFalse(states.contains(.updating), "An older copy is checked quietly")

        // A widget action drops the copy: the next visit asks again, also just after a pull.
        feed.require(since: clock.now)
        _ = await Self.factoryRead(repository, into: &feed)
        await requests.clear()
        await cache.invalidateAll(kind: .factory)
        clock.advance(10)
        feed.revisit(since: FactoryReadPolicy.visitSince(clock.now))
        _ = await Self.factoryRead(repository, into: &feed)
        count = await requests.paths.count
        XCTAssertEqual(count, 1)
    }

    // A load at t=0 and a return a minute later: the store's visit, built from the shared policy and repository.
    func testAReturnAsksNothingAndThenChecksTheListAndReportsAsTheyAge() async throws {
        let clock = MovingClock()
        let cache = JarvisCache(storage: JarvisInMemoryCacheStorage(), now: { clock.now })
        await cache.bind(account: "test")
        let requests = Requests()
        await requests.release()
        let value = try parse(overview(items: [], counts: (0, 0, 0, 0), awaitingTest: 0))
        let added = project("2")
        let projects = JarvisRepository<[FactoryProject]>(cache: cache, kind: .factory, scope: "projects") { _ in
            await requests.record("projects")
            return .modified(clock.now > Date(timeIntervalSince1970: 1_800_000_000) ? [added] : [], validator: nil)
        }
        let report = Self.overviewRepository(cache, "1", requests, value: value)
        @Sendable func read(since: Date) async -> [FactoryProject] {
            var listed: [FactoryProject] = []
            for await update in projects.updates(newerThan: { _ in since }, onlyIfRequired: true) {
                if case .cached(let value, _) = update { listed = value }
                if case .fresh(let value) = update { listed = value }
            }
            for await _ in report.updates(newerThan: { _ in since }, onlyIfRequired: true) {}
            return listed
        }
        func keptAt() async -> [Date] {
            [await projects.cachedAskedAt(), await report.cachedAskedAt()].compactMap { $0 }
        }
        let loaded = clock.now
        _ = await read(since: FactoryReadPolicy.visitSince(clock.now))
        var kept = await keptAt()
        XCTAssertNil(FactoryReadPolicy.catchUp(keptAt: kept, enteredAt: loaded), "All read by this visit")

        await requests.clear()
        clock.advance(60)
        let entered = clock.now
        var listed = await read(since: FactoryReadPolicy.visitSince(entered))
        var paths = await requests.paths
        XCTAssertEqual(paths, [], "A minute later nothing is asked")
        XCTAssertEqual(listed, [])
        kept = await keptAt()
        let due = try XCTUnwrap(FactoryReadPolicy.catchUp(keptAt: kept, enteredAt: entered))
        XCTAssertEqual(due, loaded.addingTimeInterval(FactoryReadPolicy.freshFor), "What is left, not a new wait")

        clock.advance(due.timeIntervalSince(entered))
        listed = await read(since: entered)
        paths = await requests.paths
        XCTAssertEqual(paths.sorted(), ["1", "projects"])
        XCTAssertEqual(listed, [added], "A project added while away is seen")
        kept = await keptAt()
        XCTAssertNil(FactoryReadPolicy.catchUp(keptAt: kept, enteredAt: entered), "Once, then events")

        // A copy too old on entry is read by the visit, so a failure is not tried again behind it.
        XCTAssertNil(FactoryReadPolicy.catchUp(keptAt: [loaded], enteredAt: loaded.addingTimeInterval(121)))
        XCTAssertEqual(
            FactoryReadPolicy.catchUp(keptAt: [loaded], enteredAt: loaded.addingTimeInterval(119)),
            loaded.addingTimeInterval(120))
    }

    // A pull that only joined a read begun before it never takes that read's failure for its own answer.
    func testAReadBegunBeforeAPullIsFollowedByOneSharedRequestWhetherItFailsOrNot() async throws {
        for succeeds in [false, true] {
            let clock = MovingClock()
            let cache = JarvisCache(storage: JarvisInMemoryCacheStorage(), now: { clock.now })
            await cache.bind(account: "test")
            let requests = Requests()
            let repository = JarvisRepository<Int>(cache: cache, kind: .factory, scope: "projects") { _ in
                guard await requests.record("projects") else { throw JarvisClientError.networkFailure }
                return .modified(await requests.paths.count, validator: nil)
            }
            let readAhead = Task { await repository.resolve() }
            while await requests.paths.isEmpty { try await Task.sleep(for: .milliseconds(5)) }
            clock.advance(1)
            let pulled = clock.now
            let first = Task { await repository.resolve(newerThan: pulled) }
            let second = Task { await repository.resolve(newerThan: pulled) }
            try await Task.sleep(for: .milliseconds(50))
            clock.advance(1)
            await requests.release(succeeding: succeeds)
            let answers = [await first.value, await second.value]
            let early = await readAhead.value
            let count = await requests.paths.count
            XCTAssertEqual(answers.map(\.value), [2, 2], "succeeds: \(succeeds)")
            XCTAssertEqual(answers.compactMap { $0.error == nil ? nil : 1 }, [])
            XCTAssertEqual(early.value, succeeds ? 1 : nil, "Who began the read keeps its own answer")
            XCTAssertEqual(count, 2)
        }
        // Its own failed request is not repeated.
        let cache = JarvisCache(storage: JarvisInMemoryCacheStorage())
        await cache.bind(account: "test")
        let requests = Requests()
        await requests.release()
        let failing = JarvisRepository<Int>(cache: cache, kind: .factory, scope: "projects") { _ in
            await requests.record("projects")
            throw JarvisClientError.networkFailure
        }
        let answer = await failing.resolve(newerThan: Date())
        let count = await requests.paths.count
        XCTAssertNotNil(answer.error)
        XCTAssertEqual(count, 1)
    }

    func testAPullKeepsTheListAndAKnownListStaysWhileItIsChecked() throws {
        let start = Date(timeIntervalSince1970: 1_800_000_000)
        var list = FactoryListReads()
        let visit = try XCTUnwrap(list.begin(quiet: true))
        XCTAssertTrue(list.isLoading)
        list.received(askedAt: start)
        list.end(visit, completed: true)

        // The list may be empty: checking it shows nothing new.
        let check = try XCTUnwrap(list.begin(quiet: true, behind: true))
        XCTAssertFalse(list.isLoading)
        // A pull takes over from a check, and a check that starts beside the pull stays out.
        let pull = try XCTUnwrap(list.begin(quiet: false))
        XCTAssertFalse(list.owns(check))
        XCTAssertNil(list.begin(quiet: true, behind: true))
        XCTAssertNil(list.begin(quiet: true))
        XCTAssertTrue(list.owns(pull))
        XCTAssertFalse(list.isLoading)
        list.fail(asked: start.addingTimeInterval(30))
        list.end(pull, completed: true)
        XCTAssertTrue(list.failed)

        // A list kept from before the failed pull does not undo it, and neither does a silent check failing.
        let later = try XCTUnwrap(list.begin(quiet: true, behind: true))
        list.received(askedAt: start.addingTimeInterval(10))
        list.fail(asked: start.addingTimeInterval(60), behind: true)
        list.end(later, completed: true)
        XCTAssertTrue(list.failed)
        let retry = try XCTUnwrap(list.begin(quiet: false))
        XCTAssertTrue(list.isLoading, "Retry after a failure says it is loading")
        XCTAssertTrue(list.failed)
        list.end(retry, completed: false)
        XCTAssertTrue(list.isLoading, "A cancelled read answered nothing")
        XCTAssertNotNil(list.begin(quiet: true))
        list.received(askedAt: start.addingTimeInterval(31))
        XCTAssertFalse(list.failed, "A list asked for since the failure recovers")

        var unlisted = FactoryListReads()
        unlisted.kept()
        let lookup = try XCTUnwrap(unlisted.begin(quiet: true, missing: true))
        unlisted.received(askedAt: start)
        XCTAssertTrue(unlisted.isLoading, "An older list does not say the project is unavailable")
        unlisted.end(lookup, completed: true)
        XCTAssertFalse(unlisted.isLoading)
    }

    func testAReadBesideTheFeedConfirmsItsCopyAndNeverHidesAFailedPull() throws {
        let value = try parse(overview(items: [], counts: (0, 0, 0, 0), awaitingTest: 0))
        var feed = FactoryProjectFeed()
        feed.finishCheck(succeeded: false)
        XCTAssertEqual(feed.state, .unavailable, "Nothing to show is said, not loading forever")
        XCTAssertTrue(feed.acceptChecked(value))
        feed.finishCheck(succeeded: true)
        XCTAssertEqual(feed.state, .current)
        XCTAssertTrue(feed.hasConfirmed)
        XCTAssertNil(feed.beginRead(), "It owes nothing")
        feed.finishCheck(succeeded: false)
        XCTAssertEqual(feed.state, .current)

        feed.require(since: Date())
        _ = feed.beginRead()
        feed.finishRead(succeeded: false)
        XCTAssertTrue(feed.acceptChecked(value))
        feed.finishCheck(succeeded: true)
        XCTAssertEqual(feed.state, .lastAvailable)
    }

    func testAKeptReportWithoutFeedbackIsNotReadAgainWhileTheShownOneHoldsIt() async throws {
        var failed = item(1, tone: "queued")
        failed.removeLast()
        failed += #","testVerdict":"failed","testFeedback":{"reasons":["crashes"],"note":"Synthetic"}}"#
        let value = try parse(overview(items: [failed], counts: (0, 0, 1, 0), awaitingTest: 0))
        XCTAssertNotNil(value.items.first?.testFeedback)
        let cache = JarvisCache(storage: JarvisInMemoryCacheStorage())
        await cache.bind(account: "test")
        let requests = Requests()
        await requests.release()
        let repository = Self.overviewRepository(cache, "1", requests, value: value)
        var feed = FactoryProjectFeed()
        for _ in 0..<2 {
            feed.revisit(since: FactoryReadPolicy.visitSince(Date()))
            _ = await Self.factoryRead(repository, into: &feed)
        }
        var count = await requests.paths.count
        XCTAssertEqual(count, 1)
        XCTAssertNotNil(feed.report?.items.first?.testFeedback)
        // A new session has only the kept copy, so it asks for the feedback once.
        var restarted = FactoryProjectFeed()
        restarted.revisit(since: FactoryReadPolicy.visitSince(Date()))
        _ = await Self.factoryRead(repository, into: &restarted)
        count = await requests.paths.count
        XCTAssertEqual(count, 2)
    }

    func testAQuietReadThatFailsSaysSoWhenNothingWasConfirmed() throws {
        let value = try parse(overview(items: [], counts: (0, 0, 0, 0), awaitingTest: 0))
        var feed = FactoryProjectFeed()
        feed.accept(value)
        feed.revisit(since: Date())
        _ = feed.beginRead()
        feed.finishRead(succeeded: false)
        XCTAssertEqual(feed.state, .lastAvailable, "A kept copy that was never checked")

        feed.revisit(since: Date().addingTimeInterval(1))
        _ = feed.beginRead()
        feed.finishRead(succeeded: true)
        feed.revisit(since: Date().addingTimeInterval(2), board: true)
        _ = feed.beginRead()
        feed.finishRead(succeeded: false)
        XCTAssertEqual(feed.state, .lastAvailable, "A board that never came is not loading forever")
        // The delayed check brings the report but not the board: Retry stays until the board itself arrives.
        XCTAssertTrue(feed.acceptChecked(value))
        feed.finishCheck(succeeded: false)
        XCTAssertEqual(feed.state, .lastAvailable)
        XCTAssertNil(feed.board)
        XCTAssertTrue(feed.acceptChecked(try board()))
        feed.finishCheck(succeeded: true)
        XCTAssertEqual(feed.state, .current)
        feed.hideBoard()
        XCTAssertEqual(feed.state, .current, "One failed background read changes nothing")

        let visit = Date().addingTimeInterval(3)
        feed.revisit(since: visit)
        _ = feed.beginRead()
        feed.finishRead(succeeded: false)
        feed.revisit(since: visit)
        XCTAssertNil(feed.beginRead(), "The list arriving in the same visit does not retry at once")
        feed.revisit(since: visit.addingTimeInterval(1))
        XCTAssertNotNil(feed.beginRead())
    }

    func testAReadOlderThanTheOpeningIsReadAgainEvenWhileFresh() async {
        let cache = JarvisCache(storage: JarvisInMemoryCacheStorage())
        await cache.bind(account: "test")
        let counter = ReadCounter()
        let repository = JarvisRepository<Int>(cache: cache, kind: .factory, scope: "overview:1") { _ in
            .modified(await counter.read(), validator: nil)
        }
        let first = await repository.resolve()
        let warm = await repository.resolve()
        let opening = await repository.resolve(newerThan: Date())
        XCTAssertEqual([first.value, warm.value, opening.value], [1, 1, 2])
    }
}

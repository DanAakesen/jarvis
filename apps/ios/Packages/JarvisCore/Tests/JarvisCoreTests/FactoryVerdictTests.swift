import XCTest
@testable import JarvisCore

/// Factory test verdicts (#2946). Every request here is scripted; nothing leaves the test.
@MainActor
final class FactoryVerdictTests: XCTestCase {
    // MARK: Builders

    private func steps(_ states: [String]) -> [[String: Any]] {
        zip(["queued", "coding", "pull_request", "checks", "review", "merged", "released"], states)
            .map { ["id": $0, "state": $1] }
    }

    private func item(
        _ number: Int, tone: String = "needs_dan", awaiting: Bool = true, revision: String? = "r1",
        area: String? = "iphone", extra: [String: Any] = [:]
    ) -> [String: Any] {
        var value: [String: Any] = [
            "issue": ["number": number, "url": "https://github.com/example/example/issues/\(number)", "title": "Item \(number)"],
            "tone": tone, "headline": "Headline", "steps": [], "stale": false,
            "updatedAt": "2026-03-10T12:00:00Z", "evidenceAt": "2026-03-10T12:00:00Z",
        ]
        if tone == "needs_dan" {
            value["action"] = "Try it"
            value["awaitingTest"] = awaiting
        }
        if let revision, tone == "needs_dan", awaiting { value["test"] = ["revision": revision, "try": "Try", "expect": "See"] }
        if let area { value["area"] = ["name": area, "source": "label"] }
        value.merge(extra) { _, new in new }
        return value
    }

    private func body(
        _ items: [[String: Any]], project: String = "1", truncated: Bool = false, counts: [String: Int]? = nil,
        extra: [String: Any] = [:]
    ) throws -> Data {
        func count(_ tone: String) -> Int { items.filter { $0["tone"] as? String == tone }.count }
        let figures = counts ?? [
            "needsDan": count("needs_dan"), "working": count("working"), "queued": count("queued"), "done": count("done"),
            "total": items.count, "awaitingTest": items.filter { $0["awaitingTest"] as? Bool == true }.count,
        ]
        var value: [String: Any] = [
            "project": ["id": project, "repo": "example/example"], "generatedAt": "2026-03-10T12:00:00Z",
            "reason": "request", "stale": false, "doneWindowHours": 48, "counts": figures, "items": items,
            "truncated": truncated, "drift": [],
        ]
        value.merge(extra) { _, new in new }
        return try JSONSerialization.data(withJSONObject: value)
    }

    private func report(_ items: [[String: Any]], project: String = "1", truncated: Bool = false,
                        counts: [String: Int]? = nil, extra: [String: Any] = [:]) throws -> FactoryOverview {
        try JarvisFactoryClient.parseOverview(
            HTTPResponse(statusCode: 200, body: try body(
                items, project: project, truncated: truncated, counts: counts, extra: extra)),
            projectId: project
        ).separatingTests()
    }

    private func store(
        _ sender: FakeVerdictSender?, storage: any FactoryVerdictStorage = FactoryMemoryVerdictStorage(),
        sleeper: ManualSleeper = ManualSleeper()
    ) -> FactoryVerdictStore {
        let store = FactoryVerdictStore(storage: storage, sleep: { try await sleeper.sleep($0) })
        if let sender { store.connect(sender) }
        return store
    }

    private func eventually(_ condition: () -> Bool, file: StaticString = #filePath, line: UInt = #line) async {
        for _ in 0..<2_000 where !condition() { try? await Task.sleep(for: .milliseconds(1)) }
        XCTAssertTrue(condition(), file: file, line: line)
    }

    // MARK: Contract

    func testBreakdownsComeFromTheServerBeforeTheListIsCutAndAreNeverGuessed() throws {
        let listed = (1...150).map { item($0, area: $0.isMultiple(of: 2) ? "ios" : "windows") }
        let counts = ["needsDan": 170, "working": 30, "queued": 0, "done": 0, "total": 200, "awaitingTest": 170]
        let value = try report(listed, truncated: true, counts: counts, extra: [
            "testDevices": ["iphone": 90, "windows": 75, "watch": 2, "backend": 1, "other": 2],
            "workingStages": ["coding": 20, "checks": 6, "review": 3, "release": 1, "other": 0],
            "workingFailing": ["coding": 0, "checks": 2, "review": 0, "release": 0, "other": 0],
        ])
        XCTAssertEqual(value.count(of: .test), 170)
        XCTAssertEqual(value.deviceCounts?[.iphone], 90)
        XCTAssertEqual(value.stageCounts?[.checks], 6)
        XCTAssertEqual(value.failingItemsLabel, "2 items with failing checks")

        // Without the server's counts a cut list claims nothing exact.
        let bare = try report(listed, truncated: true, counts: counts)
        XCTAssertNil(bare.deviceCounts)
        XCTAssertNil(bare.stageCounts)
        XCTAssertNil(bare.failingItemsLabel)
        let failing = #"{"number":1,"url":"https://github.com/example/example/pull/1","draft":false,"checks":"failing"}"#
        let pr = try JSONSerialization.jsonObject(with: Data(failing.utf8))
        let oneListed = try report(
            [item(1, tone: "working", area: nil, extra: ["pr": pr])], truncated: true,
            counts: ["needsDan": 0, "working": 4, "queued": 0, "done": 0, "total": 4])
        XCTAssertEqual(oneListed.failingItemsLabel, "At least 1 item with failing checks")
        XCTAssertNil(oneListed.stageCounts)

        // A failing count above its stage is a payload that does not add up.
        XCTAssertThrowsError(try report([], extra: [
            "workingStages": ["coding": 0, "checks": 0, "review": 0, "release": 0, "other": 0],
            "workingFailing": ["coding": 1, "checks": 0, "review": 0, "release": 0, "other": 0],
        ]))
    }

    func testAnOlderServerOffersNoVerdictAndAHandledItemIsNeverDoneEarly() throws {
        let old = try report([item(1, revision: nil)])
        XCTAssertFalse(old.items[0].canAnswer)
        XCTAssertEqual(old.deviceCounts, [.iphone: 1])

        let pr: [String: Any] = ["number": 9, "url": "https://github.com/example/example/pull/9", "draft": false,
                                 "checks": "passing"]
        let open = steps(["complete", "complete", "complete", "complete", "current", "pending", "pending"])
        let value = try report([
            item(2, tone: "working", extra: ["testVerdict": "approved", "pr": pr, "steps": open]),
            item(3, tone: "working", extra: ["testVerdict": "approved",
                                             "rollout": ["status": "verified", "basis": "exact", "detail": "Live"]]),
            item(4, tone: "done", extra: ["testVerdict": "approved"]),
            item(5, tone: "queued", extra: ["testVerdict": "a-new-word"]),
        ])
        let approved = [2, 3, 4].map { number in value.items.first { $0.id == number }?.approvedText }
        XCTAssertEqual(approved, ["Approved, waiting to merge", "Approved", "Tested by you"])
        XCTAssertNil(value.items.first { $0.id == 5 }?.verdict)
        XCTAssertFalse(value.items.contains(where: \.canAnswer))
        let live = try report([item(6, extra: ["rollout": ["status": "verified", "basis": "exact", "detail": "Live"]])])
        XCTAssertEqual(live.items[0].approveConsequence,
                       "Approve records your OK. The issue stays open until delivery is confirmed.")
        XCTAssertEqual(try report([item(7, extra: ["pr": pr, "steps": open])]).items[0].approveConsequence,
                       "Approve records your OK. Merging stays with the Orchestrator.")
    }

    func testDansFeedbackIsShownFromTheServerButNeverKeptOnDisk() async throws {
        let note = "Synthetic private note"
        let response = HTTPResponse(statusCode: 200, headers: ["ETag": "\"a\""], body: try body([
            item(1, tone: "queued", extra: [
                "testVerdict": "failed", "testFeedback": ["reasons": ["crashes", "unknown_code"], "note": note],
            ]),
        ]))
        let transport = VerdictTransport([.response(response)])
        let client = try client(transport)
        guard case .modified(let overview, let validator) = try await client.fetchOverview(projectId: "1", validator: nil)
        else { return XCTFail("No overview") }
        XCTAssertNil(validator, "A 304 could not give the note back")
        let url = try await transport.requests.first.map { $0.url.query() ?? "" }
        XCTAssertEqual(url, "project=1&include=tests&verdicts=1")
        let asked = await transport.requests.first?.headers
        let waits = await transport.requests.first?.timeout
        XCTAssertEqual(waits, JarvisFactoryClient.readTimeout, "Slow reads are waited for")
        XCTAssertEqual(asked?["X-Jarvis-Test-Devices"], "1")
        XCTAssertEqual(overview.items[0].currentFeedback?.reasons, [.crashes])
        XCTAssertEqual(overview.items[0].currentFeedback?.note, note)

        let kept = try JSONEncoder().encode(overview)
        XCTAssertFalse(String(decoding: kept, as: UTF8.self).contains(note))
        let copy = try JSONDecoder().decode(FactoryOverview.self, from: kept)
        XCTAssertTrue(copy.withholdsFeedback)
        XCTAssertEqual(copy.keepingFeedback(of: overview).items[0].testFeedback?.note, note)

        // A later test never shows the old failure.
        let retest = try report([item(1, revision: "r2", extra: [
            "testVerdict": "failed", "testFeedback": ["reasons": ["crashes"]],
        ])])
        XCTAssertNil(retest.items[0].currentFeedback)
    }

    // MARK: Shared tests (#2970)

    /// Shared iPhone and Watch (1), Watch only (2), Windows only (3) and no device (4).
    private func sharedTests(serverCounts: Bool = true) throws -> FactoryOverview {
        let devices = ["iphone": 1, "windows": 1, "watch": 2, "backend": 0, "other": 1]
        return try report([
            item(1, extra: ["testDeviceKeys": ["watch", "iphone", "watch"]]),
            item(2, area: "watch", extra: ["testDeviceKeys": ["watch"]]),
            item(3, area: "windows", extra: ["testDeviceKeys": ["windows"]]),
            item(4, area: nil),
        ], extra: serverCounts ? ["testDevices": devices] : [:])
    }

    private func listed(_ value: FactoryOverview, on device: FactoryDevice) -> [Int] {
        value.items(in: .test).filter { $0.devices.contains(device) }.map(\.id).sorted()
    }

    func testASharedTestIsUnderEachOfItsDevicesAndOnceInAll() throws {
        for value in [try sharedTests(), try sharedTests(serverCounts: false)] {
            XCTAssertEqual(value.count(of: .test), 4)
            XCTAssertEqual(value.items(in: .test).map(\.id).sorted(), [1, 2, 3, 4])
            XCTAssertEqual(value.deviceCounts?.filter { $0.value > 0 }, [.iphone: 1, .watch: 2, .windows: 1, .other: 1])
            XCTAssertEqual(listed(value, on: .iphone), [1])
            XCTAssertEqual(listed(value, on: .watch), [1, 2])
            XCTAssertEqual(listed(value, on: .windows), [3])
            XCTAssertEqual(listed(value, on: .other), [4])
        }
        let shared = try XCTUnwrap(sharedTests().items.first { $0.id == 1 })
        XCTAssertEqual(shared.deviceLabel, "iPhone + Watch")
        XCTAssertTrue(shared.matches("iphone") && shared.matches("watch"))

        // Without keys, or with only ones this app does not know, the area decides as before.
        let old = try report([item(1), item(2, area: "watch", extra: ["testDeviceKeys": ["ipad"]])])
        XCTAssertEqual(old.deviceCounts, [.iphone: 1, .watch: 1])

        // A cut list says what each filter leaves out.
        let cut = try report(
            [item(1, extra: ["testDeviceKeys": ["iphone", "watch"]])], truncated: true,
            counts: ["needsDan": 5, "working": 0, "queued": 0, "done": 0, "total": 5, "awaitingTest": 5],
            extra: ["testDevices": ["iphone": 3, "windows": 1, "watch": 4, "backend": 0, "other": 0]])
        XCTAssertEqual([cut.unlistedTests(on: .iphone), cut.unlistedTests(on: .watch), cut.unlistedTests(on: nil)],
                       [2, 3, 4])
    }

    func testOneVerdictOnASharedTestLeavesEachOfItsDevicesOnce() async throws {
        for verdict in [FactoryVerdict.approved, .failed] {
            let sender = FakeVerdictSender()
            let storage = FactoryMemoryVerdictStorage()
            let outbox = store(sender, storage: storage)
            let value = try sharedTests()
            // The copy kept on disk has the devices too, so an offline restart counts the same.
            let kept = try JSONDecoder().decode(FactoryOverview.self, from: JSONEncoder().encode(value))
            XCTAssertEqual(kept.items.map(\.devices), value.items.map(\.devices))
            let shared = try XCTUnwrap(kept.items.first { $0.id == 1 })
            let draft = verdict == .failed ? FactoryFailureDraft(reasons: [.crashes]) : nil
            XCTAssertTrue(outbox.record(verdict, on: shared, project: "1", draft: draft, isOnline: true))
            XCTAssertFalse(outbox.record(verdict, on: shared, project: "1", draft: draft, isOnline: true))

            let restarted = store(nil, storage: storage)
            for entries in [outbox.entries, restarted.entries] {
                let hidden = kept.answering(entries)
                XCTAssertEqual(hidden.count(of: .test), 3)
                XCTAssertEqual(hidden.deviceCounts, [.iphone: 0, .watch: 1, .windows: 1, .backend: 0, .other: 1])
                XCTAssertEqual(hidden.answering(entries), hidden, "Applied again, nothing more comes off")
            }

            outbox.flush()
            await outbox.waitForSends()
            await eventually { outbox.entries.first?.phase == .saved }
            let sent = await sender.sent
            XCTAssertEqual(sent.map(\.issue), [1], "One verdict for the issue, whatever the device")
            // Once the server's report has it as answered, its counts stand as sent.
            let fresh = try report(
                [item(1, tone: "queued", extra: ["testVerdict": verdict.rawValue]), item(2, area: "watch")],
                extra: ["testDevices": ["iphone": 0, "windows": 0, "watch": 1, "backend": 0, "other": 0]])
            XCTAssertEqual(fresh.answering(outbox.entries), fresh)
        }
    }

    // MARK: Request

    private func client(_ transport: VerdictTransport) throws -> JarvisFactoryClient {
        JarvisFactoryClient(client: try JarvisClient(
            configuration: JarvisClientConfiguration(
                baseURL: URL(string: "https://api.example.invalid/api")!,
                retryPolicy: RetryPolicy(maximumRetries: 1, delay: .zero)),
            transport: transport, tokenStore: VerdictTokenStore(), accessTokenProvider: VerdictTokenProvider()))
    }

    private func request(_ verdict: FactoryVerdict, _ draft: FactoryFailureDraft? = nil) -> FactoryVerdictRequest {
        FactoryVerdictRequest(project: "1", revision: "r1", requestID: UUID(), verdict: verdict, draft: draft)
    }

    private func receipt(_ request: FactoryVerdictRequest, issue: Int) -> HTTPResponse {
        HTTPResponse(statusCode: 200, body: Data(#"""
        {"requestId":"\#(request.requestId)","verdict":"\#(request.verdict.rawValue)","issue":\#(issue),"project":"1"}
        """#.utf8))
    }

    func testEachAllowedAnswerSendsItsExactBody() async throws {
        let answers: [(FactoryVerdictRequest, [String: Any])] = [
            (request(.approved, FactoryFailureDraft(reasons: [.crashes], note: "ignored")), ["reasons": [String]()]),
            (request(.failed, FactoryFailureDraft(reasons: [.tooSlow, .notThere])), ["reasons": ["not_there", "too_slow"]]),
            (request(.failed, FactoryFailureDraft(note: "  It froze.  ")), ["reasons": [String](), "note": "It froze."]),
            (request(.failed, FactoryFailureDraft(reasons: [.looksWrong], note: "Clipped")),
             ["reasons": ["looks_wrong"], "note": "Clipped"]),
        ]
        for (request, expected) in answers {
            XCTAssertTrue(request.isValid)
            let transport = VerdictTransport([.response(receipt(request, issue: 2858))])
            let answer = try await client(transport).sendVerdict(request, issue: 2858)
            XCTAssertEqual(answer.requestId, request.requestId)
            let sent = try await transport.requests
            XCTAssertEqual(sent.first?.url.path, "/api/factory/issues/2858/verdict")
            XCTAssertEqual(sent.first?.method, .post)
            XCTAssertEqual(sent.first?.timeout, .seconds(90), "A 26 s save is not given up on")
            var json = try XCTUnwrap(JSONSerialization.jsonObject(with: XCTUnwrap(sent.first?.body)) as? [String: Any])
            XCTAssertEqual(json.removeValue(forKey: "project") as? String, "1")
            XCTAssertEqual(json.removeValue(forKey: "revision") as? String, "r1")
            XCTAssertEqual(json.removeValue(forKey: "requestId") as? String, request.requestId)
            XCTAssertEqual(json.removeValue(forKey: "verdict") as? String, request.verdict.rawValue)
            XCTAssertEqual(json as NSDictionary, expected as NSDictionary)
        }
        XCTAssertFalse(request(.failed, FactoryFailureDraft(note: "   ")).isValid)
        // A note over the limit is never cut: it is not sent and stays as written.
        let long = FactoryFailureDraft(reasons: [.crashes], note: String(repeating: "👍", count: 1_001))
        XCTAssertEqual(long.noteOverflow, 2)
        XCTAssertEqual(long.trimmedNote, long.note)
        XCTAssertFalse(long.isSendable)
        XCTAssertFalse(request(.failed, long).isValid)
        let outbox = store(FakeVerdictSender())
        let item = try report([item(1)]).items[0]
        XCTAssertFalse(outbox.record(.failed, on: item, project: "1", draft: long, isOnline: true))
        XCTAssertEqual(outbox.draft(project: "1", issue: 1), long)
    }

    /// No automatic retry: a lost first answer must never end up read as "nothing saved".
    func testEachSendIsOneAttemptAndItsOutcomeIsClassified() async throws {
        let approved = request(.approved)
        func status(_ code: Int, _ body: String = "") -> VerdictTransport.Stub {
            .response(HTTPResponse(statusCode: code, body: Data(body.utf8)))
        }
        let cases: [(VerdictTransport.Stub, FactoryVerdictFailure)] = [
            (status(409, #"{"code":"stale"}"#), .stale), (status(409, #"{"code":"conflict"}"#), .stale),
            (status(404), .refused), (status(400), .refused), (status(403), .noAccess),
            (status(503, #"{"code":"unavailable"}"#), .unavailable), (status(503, "upstream reset"), .unconfirmed),
            (status(502, #"{"code":"unconfirmed"}"#), .unconfirmed), (status(500), .unconfirmed),
            (.failure(.timedOut), .unconfirmed), (.failure(.network), .unconfirmed), (status(200, "{}"), .unconfirmed),
        ]
        for (stub, expected) in cases {
            let transport = VerdictTransport([stub, .response(receipt(approved, issue: 1))])
            do {
                _ = try await client(transport).sendVerdict(approved, issue: 1)
                XCTFail("Expected \(expected)")
            } catch let failure as FactoryVerdictFailure {
                XCTAssertEqual(failure, expected)
            }
            let attempts = await transport.requests.count
            XCTAssertEqual(attempts, 1, "\(expected)")
        }
    }

    // MARK: Slow network (#2946)

    func testConsecutiveApprovalsSayWhatIsOnItsWayAndConfirmWithoutARefresh() async throws {
        let gate = ManualSleeper()
        let outbox = store(FakeVerdictSender(gate: gate))
        var reached = [Bool]()
        outbox.onAnswer = { _, _, answered in reached.append(answered) }
        let value = try report([item(1), item(2), item(3)])

        outbox.record(.approved, on: value.items[0], project: "1", isOnline: true)
        XCTAssertEqual(outbox.toast?.text, "Approving #1")
        outbox.record(.approved, on: value.items[1], project: "1", isOnline: true)
        outbox.record(.approved, on: value.items[2], project: "1", isOnline: true)
        XCTAssertEqual(outbox.toast?.text, "Approving #3 \u{B7} 2 more sending")
        XCTAssertEqual(value.answering(outbox.entries).count(of: .test), 0, "Rows and count go at once")
        outbox.flush()
        XCTAssertEqual(outbox.toast?.text, "Sending 3 answers\u{2026}")
        await gate.wait(for: 3)
        gate.fire()
        await outbox.waitForSends()
        await eventually { outbox.entries.allSatisfy { $0.phase == .saved } }
        XCTAssertEqual(outbox.toast?.text.hasPrefix("Saved: #"), true)
        XCTAssertEqual(reached, [true, true, true])
    }

    func testALostReplyIsAskedAboutWithTheSameRequestAndSavedOnce() async throws {
        let sender = FakeVerdictSender([.unconfirmed, .unconfirmed])
        let storage = FactoryMemoryVerdictStorage()
        let outbox = store(sender, storage: storage)
        let value = try report([item(1)])
        await send(outbox, .approved, value.items[0])
        let id = try XCTUnwrap(outbox.entries.first?.id)
        XCTAssertEqual(outbox.entries.first?.problem, "Not confirmed")
        XCTAssertEqual(value.answering(outbox.entries).count(of: .test), 1, "Back on the list")

        // The Factory opened again: asked once, however often it is asked for, and still unknown.
        outbox.recover()
        outbox.recover()
        XCTAssertTrue(outbox.isChecking(id))
        await outbox.waitForSends()
        await eventually { !outbox.isChecking(id) }
        var sent = await sender.sent
        XCTAssertEqual(sent.map(\.request.requestId), [id, id])
        XCTAssertEqual(sent.first?.request, sent.last?.request)

        // After a restart it is asked again and the server, which saved it, answers once.
        let replay = FakeVerdictSender()
        let restarted = store(replay, storage: storage)
        await restarted.waitForSends()
        await eventually { restarted.entries.first?.phase == .saved }
        XCTAssertEqual(restarted.toast?.text, "Saved: #1 approved")
        XCTAssertEqual(value.answering(restarted.entries).count(of: .test), 0)
        sent = await replay.sent
        XCTAssertEqual(sent.map(\.request.requestId), [id])
    }

    func testAnOlderReportNeverBringsAnAnsweredTestBack() async throws {
        let outbox = store(FakeVerdictSender())
        let value = try report([item(1, revision: "r2")])
        outbox.record(.approved, on: value.items[0], project: "1", isOnline: true,
                      reportedAt: "2026-03-10T12:00:00Z")
        outbox.flush()
        await outbox.waitForSends()
        await eventually { outbox.entries.first?.phase == .saved }

        // A slow read from before the answer, with an earlier test or without the item, and the same report again.
        let early: [String: Any] = ["generatedAt": "2026-03-10T11:00:00Z"]
        let older = try report([item(1, revision: "r1")], extra: early)
        for stale in [older, try report([item(2)], extra: early), value] {
            outbox.reconcile(stale)
            XCTAssertEqual(outbox.entries.map(\.phase), [.saved])
        }
        XCTAssertEqual(older.answering(outbox.entries).count(of: .test), 0)
        XCTAssertEqual(value.answering(outbox.entries).count(of: .test), 0)
        // The server's own word settles it.
        outbox.reconcile(try report(
            [item(1, tone: "queued", extra: ["testVerdict": "approved"])],
            extra: ["generatedAt": "2026-03-10T12:05:00Z"]))
        XCTAssertTrue(outbox.entries.isEmpty)
        // A Board that still carries the label keeps it hidden, however new, until a newer test is named.
        XCTAssertEqual(outbox.answered(project: "1", report: nil), [1])
        outbox.clear()
        XCTAssertEqual(outbox.answered(project: "1", report: nil), [])
    }

    func testAnAnsweredTestStaysOutWhileItsRevisionCannotBeReadAlsoAfterARestart() async throws {
        let storage = FactoryMemoryVerdictStorage()
        let outbox = store(FakeVerdictSender(), storage: storage)
        let value = try report([item(1)])
        // The backend could not read the Try comment, so the test has no revision.
        let unreadable = try report([item(1, revision: nil)], extra: ["generatedAt": "2026-03-10T12:01:00Z"])
        await send(outbox, .approved, value.items[0])
        await eventually { outbox.entries.first?.phase == .saved }
        XCTAssertEqual(outbox.answering(unreadable).count(of: .test), 0)
        XCTAssertEqual(outbox.answering(unreadable).items.count, 0)

        outbox.reconcile(try report(
            [item(1, tone: "queued", extra: ["testVerdict": "approved"])],
            extra: ["generatedAt": "2026-03-10T12:05:00Z"]))
        XCTAssertTrue(outbox.entries.isEmpty)
        // After a restart, cached copies from before the confirmation still do not offer it.
        let restarted = store(FakeVerdictSender(), storage: storage)
        XCTAssertEqual(restarted.answering(value).count(of: .test), 0)
        XCTAssertEqual(restarted.answering(unreadable).count(of: .test), 0)
        XCTAssertEqual(restarted.answered(project: "1", report: unreadable), [1])

        // A named newer test is a new one, and stays offered when it cannot be read later.
        let newer = try report([item(1, revision: "r2")], extra: ["generatedAt": "2026-03-10T12:10:00Z"])
        XCTAssertEqual(restarted.answering(newer).count(of: .test), 1)
        restarted.reconcile(newer)
        XCTAssertEqual(restarted.answered(project: "1", report: newer), [])
        let later = try report([item(1, revision: nil)], extra: ["generatedAt": "2026-03-10T12:20:00Z"])
        XCTAssertEqual(restarted.answering(later).count(of: .test), 1)
        XCTAssertTrue(storage.loadSettled().isEmpty)
    }

    func testEveryUnconfirmedNoteSurvivesADifferentSavedAnswerAndARestart() async throws {
        let storage = FactoryMemoryVerdictStorage()
        let outbox = store(FakeVerdictSender([.unconfirmed, .unconfirmed]), storage: storage)
        let value = try report([item(1)])
        let first = FactoryFailureDraft(reasons: [.crashes], note: "Synthetic first")
        let second = FactoryFailureDraft(reasons: [.tooSlow], note: "Synthetic second")
        await send(outbox, .failed, value.items[0], first)
        await send(outbox, .failed, value.items[0], second)
        await send(outbox, .approved, value.items[0])
        await eventually { outbox.entries.contains { $0.phase == .saved } }

        let restarted = store(FakeVerdictSender(), storage: storage)
        XCTAssertEqual(restarted.keptWords(project: "1", issue: 1), [first, second])
        // An approval shown by the report proves nothing about the words; matching feedback does, for those words.
        restarted.reconcile(try report([item(1, tone: "queued", extra: ["testVerdict": "approved"])]))
        XCTAssertEqual(restarted.keptWords(project: "1", issue: 1), [first, second])
        restarted.reconcile(try answered(1, first))
        XCTAssertEqual(restarted.keptWords(project: "1", issue: 1), [second])
        restarted.clear()
        XCTAssertTrue(storage.load().isEmpty && storage.loadSettled().isEmpty)
    }

    func testUndoOfADifferentAnswerRestoresTheUncertainOneOnce() async throws {
        let outbox = store(FakeVerdictSender([.unconfirmed]))
        let value = try report([item(1)])
        let words = FactoryFailureDraft(reasons: [.crashes], note: "Synthetic")
        await send(outbox, .failed, value.items[0], words)
        outbox.record(.approved, on: value.items[0], project: "1", isOnline: true)
        XCTAssertEqual(outbox.keptWords(project: "1", issue: 1), [words])
        XCTAssertTrue(outbox.undo(try XCTUnwrap(outbox.entry(project: "1", issue: 1)?.id)))
        XCTAssertEqual(outbox.entries.map(\.phase), [.unconfirmed])
        XCTAssertEqual(outbox.draft(project: "1", issue: 1), words)
    }

    func testBoardAndOverviewAgreeOnAnAnsweredTestUntilANewerOneIsNamed() async throws {
        let storage = FactoryMemoryVerdictStorage()
        let outbox = store(FakeVerdictSender(), storage: storage)
        let value = try report([item(1)])
        await send(outbox, .approved, value.items[0])
        await eventually { outbox.entries.first?.phase == .saved }
        outbox.reconcile(try report(
            [item(1, tone: "queued", extra: ["testVerdict": "approved"])],
            extra: ["generatedAt": "2026-03-10T12:05:00Z"]))

        // A Board read after the confirmation can still carry the label.
        let board = try JSONDecoder().decode(FactoryBoard.self, from: Data(#"""
        {"project":{"id":"1","repo":"example/example"},"fetchedAt":"2026-03-10T12:06:00Z","stale":false,"columns":[
        {"id":"needs_dan","cards":[{"issue":{"number":1,"url":"https://github.com/example/example/issues/1",
        "title":"Item 1","taskCode":null,"labels":["awaiting-test"],"worker":null,"state":"open",
        "updatedAt":"2026-03-10T12:00:00Z","closedAt":null,"blockedBy":[]},"pr":null,"task":null}]}]}
        """#.utf8))
        /// The Overview's test count and the Board's, as the app builds them.
        func counts(_ outbox: FactoryVerdictStore, _ report: FactoryOverview?) -> [Int] {
            let shown = report.map { outbox.answering($0) }
            let cards = board.answering(outbox.answered(project: "1", report: report))
            let rows = FactoryFloor.rows(from: cards, report: shown)
            return [shown?.count(of: .test) ?? 0, rows.filter(\.isAwaitingTest).count]
        }
        let unreadable = try report([item(1, revision: nil)], extra: ["generatedAt": "2026-03-10T12:06:00Z"])
        let restarted = store(FakeVerdictSender(), storage: storage)
        for outbox in [outbox, restarted] {
            XCTAssertEqual(counts(outbox, unreadable), [0, 0])
            XCTAssertEqual(counts(outbox, value), [0, 0], "Nor from a copy from before the answer")
            XCTAssertEqual(counts(outbox, nil), [0, 0])
        }
        // A newer test shows on both, also from a cached report that was never reconciled.
        let newer = try report([item(1, revision: "r2")], extra: ["generatedAt": "2026-03-10T12:10:00Z"])
        XCTAssertEqual(counts(restarted, newer), [1, 1])
    }

    func testAReconnectDuringAPOSTThatThenTimesOutSendsTheSameRequestOnceMore() async throws {
        let gate = ManualSleeper()
        let id = UUID()
        let request = FactoryVerdictRequest(project: "1", revision: "r1", requestID: id, verdict: .approved)
        let transport = VerdictTransport(
            [.failure(.timedOut), .response(receipt(request, issue: 1))], gate: gate)
        let outbox = store(nil)
        outbox.connect(try client(transport))
        let value = try report([item(1)])
        outbox.record(.approved, on: value.items[0], project: "1", isOnline: true, requestID: id)
        outbox.flush()
        await gate.wait(for: 1)
        // The stream drops and returns while the POST is still out.
        outbox.reconnected()
        outbox.reconnected()
        var attempts = await transport.requests.count
        XCTAssertEqual(attempts, 1, "Never two at once")
        gate.fire()
        await gate.wait(for: 2)
        XCTAssertTrue(outbox.isChecking(request.requestId))
        gate.fire()
        await outbox.waitForSends()
        await eventually { outbox.entries.first?.phase == .saved }
        let sent = await transport.requests
        attempts = sent.count
        XCTAssertEqual(attempts, 2)
        let bodies = try sent.map {
            try JSONDecoder().decode(FactoryVerdictRequest.self, from: XCTUnwrap($0.body))
        }
        XCTAssertEqual(bodies, [request, request])
    }

    func testAReconnectAsksOncePerSignalAndNeverAfterTheAccountLeft() async throws {
        let gate = ManualSleeper()
        let sender = FakeVerdictSender([.unconfirmed, .unconfirmed], gate: gate)
        let outbox = store(sender)
        let value = try report([item(1), item(2)])
        outbox.record(.approved, on: value.items[0], project: "1", isOnline: true)
        outbox.flush()
        await gate.wait(for: 1)
        outbox.reconnected()
        gate.fire()
        await gate.wait(for: 2)
        gate.fire()
        await outbox.waitForSends()
        await eventually { !outbox.isChecking(outbox.entries[0].id) }
        var sent = await sender.sent
        XCTAssertEqual(sent.count, 2, "Still lost: not asked again without another signal")
        XCTAssertEqual(sent.first?.request, sent.last?.request)

        // Access lapses while a POST is out: its late reply changes nothing and nothing is sent for it.
        outbox.record(.approved, on: value.items[1], project: "1", isOnline: true)
        outbox.flush()
        await gate.wait(for: 3)
        outbox.reconnected()
        outbox.disconnect()
        gate.fire()
        for _ in 0..<100 { await Task.yield() }
        sent = await sender.sent
        XCTAssertEqual(sent.filter { $0.issue == 2 }.count, 1)
        XCTAssertEqual(outbox.entry(project: "1", issue: 2)?.phase, .sending)
        outbox.clear()
        XCTAssertTrue(outbox.entries.isEmpty)
    }

    // MARK: A 409 is final (#2946)

    func testAFinal409OnARepeatRetiresTheRequestAlsoAfterARestartAndKeepsTheNote() async throws {
        let storage = FactoryMemoryVerdictStorage()
        let sender = FakeVerdictSender([.unconfirmed, .stale])
        let outbox = store(sender, storage: storage)
        let value = try report([item(1)])
        let draft = FactoryFailureDraft(reasons: [.crashes], note: "Synthetic")
        await send(outbox, .failed, value.items[0], draft)
        let refused = try XCTUnwrap(outbox.entries.first?.id)
        outbox.reconnected()
        await outbox.waitForSends()
        await eventually { outbox.entries.first?.phase == .stale }
        XCTAssertNil(outbox.entries.first?.unanswered, "Nothing is left to ask about")
        XCTAssertEqual(outbox.draft(project: "1", issue: 1), draft)
        XCTAssertEqual(outbox.entries.first?.mayStillSave, false)

        // Nothing is sent by itself: not on reconnect, not after a restart.
        outbox.reconnected()
        let quiet = FakeVerdictSender()
        let restarted = store(quiet, storage: storage)
        restarted.reconnected()
        await restarted.waitForSends()
        var sent = await quiet.sent
        XCTAssertTrue(sent.isEmpty)
        XCTAssertEqual(restarted.draft(project: "1", issue: 1), draft)

        // His fresh answer, the same words, is a new request.
        await send(restarted, .failed, value.items[0], draft)
        await eventually { restarted.entries.first?.phase == .saved }
        sent = await quiet.sent
        XCTAssertEqual(sent.count, 1)
        XCTAssertNotEqual(sent.first?.request.requestId, refused)
        XCTAssertEqual(sent.first?.request.note, "Synthetic")
    }

    func testARefusedRequestKeptAsPossiblySavedByAnEarlierBuildIsNotReused() async throws {
        let old = request(.approved)
        let storage = FactoryMemoryVerdictStorage(
            [FactoryVerdictEntry(issue: 1, request: old, phase: .stale, unanswered: old)])
        let sender = FakeVerdictSender()
        let outbox = store(sender, storage: storage)
        let value = try report([item(1)])
        await send(outbox, .approved, value.items[0])
        let sent = await sender.sent
        XCTAssertEqual(sent.count, 1)
        XCTAssertNotEqual(sent.first?.request.requestId, old.requestId)
    }

    func testA409ForAChangedAnswerKeepsTheEarlierUncertainOneWithoutSendingIt() async throws {
        let storage = FactoryMemoryVerdictStorage()
        let sender = FakeVerdictSender([.unconfirmed, .stale])
        let outbox = store(sender, storage: storage)
        let value = try report([item(1)])
        let draft = FactoryFailureDraft(reasons: [.crashes], note: "Synthetic")
        await send(outbox, .failed, value.items[0], draft)
        let first = try XCTUnwrap(outbox.entries.first?.id)
        await send(outbox, .approved, value.items[0])
        await eventually { outbox.entries.contains { $0.phase == .stale } }
        XCTAssertEqual(outbox.entry(project: "1", issue: 1)?.unanswered?.requestId, first)
        XCTAssertEqual(outbox.keptWords(project: "1", issue: 1), [draft])
        outbox.reconnected()
        await outbox.waitForSends()
        var sent = await sender.sent
        XCTAssertEqual(sent.count, 2, "The answer he replaced is never cast for him")

        // Undoing a later tap brings back the refusal, not an automatic send.
        outbox.record(.approved, on: value.items[0], project: "1", isOnline: true)
        XCTAssertTrue(outbox.undo(try XCTUnwrap(outbox.entry(project: "1", issue: 1)?.id)))
        XCTAssertEqual(outbox.entry(project: "1", issue: 1)?.phase, .stale)
        outbox.reconnected()
        await outbox.waitForSends()
        sent = await sender.sent
        XCTAssertEqual(sent.count, 2)

        // Choosing the first answer again asks with its own request, so it cannot count twice.
        await send(outbox, .failed, value.items[0], draft)
        sent = await sender.sent
        XCTAssertEqual(sent.map(\.request.requestId).last, first)
    }

    func testA409ForAnOldCheckReplacesTheSameAnswerStillWaitingWithANewRequest() async throws {
        let gate = ManualSleeper()
        let holds = ManualSleeper()
        let sender = FakeVerdictSender([.unconfirmed, .stale], gate: gate)
        let outbox = store(sender, sleeper: holds)
        let value = try report([item(1)])
        outbox.record(.approved, on: value.items[0], project: "1", isOnline: true)
        outbox.flush()
        await gate.wait(for: 1)
        gate.fire()
        await outbox.waitForSends()
        await eventually { outbox.entries.first?.phase == .unconfirmed }
        let refused = try XCTUnwrap(outbox.entries.first?.id)
        outbox.reconnected()
        await gate.wait(for: 2)
        // He taps Approve again while that check is still out, and the check is refused for good.
        outbox.record(.approved, on: value.items[0], project: "1", isOnline: true)
        XCTAssertEqual(outbox.entries.first?.id, refused, "Not yet known to be refused")
        gate.fire()
        await eventually { outbox.entries.first?.id != refused }
        let fresh = try XCTUnwrap(outbox.entries.first)
        XCTAssertEqual(fresh.phase, .holding)
        XCTAssertNil(fresh.unanswered)
        XCTAssertEqual(outbox.toast?.undoID, fresh.id, "Undo still belongs to what waits")
        outbox.flush()
        await gate.wait(for: 3)
        gate.fire()
        await outbox.waitForSends()
        await eventually { outbox.entries.first?.phase == .saved }
        let sent = await sender.sent
        XCTAssertEqual(sent.map { $0.request.requestId == refused }, [true, true, false])
    }

    func testA409LeavesTheReplacedTestActionableWithANewRequestOnly() async throws {
        let sender = FakeVerdictSender([.unconfirmed, .stale])
        let outbox = store(sender)
        let value = try report([item(1)])
        await send(outbox, .approved, value.items[0])
        outbox.reconnected()
        await outbox.waitForSends()
        await eventually { outbox.entries.first?.phase == .stale }
        let newer = try report([item(1, revision: "r2")], extra: ["generatedAt": "2026-03-10T12:10:00Z"])
        outbox.reconcile(newer)
        outbox.reconnected()
        await outbox.waitForSends()
        var sent = await sender.sent
        XCTAssertEqual(sent.count, 2)
        XCTAssertEqual(outbox.answering(newer).count(of: .test), 1)
        await send(outbox, .approved, newer.items[0])
        sent = await sender.sent
        XCTAssertEqual(sent.map(\.request.revision), ["r1", "r1", "r2"])
        XCTAssertNotEqual(sent[2].request.requestId, sent[1].request.requestId)
    }

    func testA409ForACheckHeNoLongerWaitsForLeavesNoDoubtOnHisNewerAnswer() async throws {
        let gate = ManualSleeper()
        let sender = FakeVerdictSender([.unconfirmed, .stale, .unavailable], gate: gate)
        let outbox = store(sender)
        let value = try report([item(1)])
        outbox.record(.approved, on: value.items[0], project: "1", isOnline: true)
        outbox.flush()
        await gate.wait(for: 1)
        gate.fire()
        await outbox.waitForSends()
        await eventually { outbox.entries.first?.phase == .unconfirmed }
        outbox.reconnected()
        await gate.wait(for: 2)
        let draft = FactoryFailureDraft(reasons: [.crashes], note: "Synthetic")
        outbox.record(.failed, on: value.items[0], project: "1", draft: draft, isOnline: true)
        gate.fire()
        await eventually { outbox.entries.first?.unanswered == nil }
        outbox.flush()
        await gate.wait(for: 3)
        gate.fire()
        await outbox.waitForSends()
        await eventually { outbox.entries.first?.phase == .unavailable }
        XCTAssertEqual(outbox.entries.first?.problem, "Not saved, try again")
        XCTAssertEqual(outbox.draft(project: "1", issue: 1), draft)
    }

    func testUnavailableAndUnconfirmedRepeatsKeepTheirRequestUntilAReceipt() async throws {
        let sender = FakeVerdictSender([.unconfirmed, .unavailable, .unconfirmed])
        let storage = FactoryMemoryVerdictStorage()
        let outbox = store(sender, storage: storage)
        let value = try report([item(1)])
        await send(outbox, .approved, value.items[0])
        for expected in [FactoryVerdictEntry.Phase.unavailable, .unconfirmed, .saved] {
            outbox.reconnected()
            await outbox.waitForSends()
            await eventually { outbox.entries.first?.phase == expected }
        }
        let sent = await sender.sent
        XCTAssertEqual(sent.count, 4)
        XCTAssertEqual(Set(sent.map(\.request.requestId)).count, 1)
    }

    // MARK: Changed choices and late replies (#2946)

    /// A check is out for an uncertain approval, so each test decides when it answers.
    private func checking(
        _ verdict: FactoryVerdict = .approved, _ draft: FactoryFailureDraft? = nil
    ) async throws -> (FactoryVerdictStore, HeldVerdictSender, FactoryMemoryVerdictStorage, FactoryOverview, String) {
        let sender = HeldVerdictSender()
        let storage = FactoryMemoryVerdictStorage()
        let outbox = store(nil, storage: storage)
        outbox.connect(sender)
        let value = try report([item(1)])
        outbox.record(verdict, on: value.items[0], project: "1", draft: draft, isOnline: true)
        outbox.flush()
        await sender.wait(for: 1)
        await sender.answer(0, .unconfirmed)
        await eventually { outbox.entries.first?.phase == .unconfirmed }
        outbox.reconnected()
        await sender.wait(for: 2)
        return (outbox, sender, storage, value, try XCTUnwrap(outbox.entries.first?.id))
    }

    private func undoNewest(_ outbox: FactoryVerdictStore) throws {
        XCTAssertTrue(outbox.undo(try XCTUnwrap(outbox.toast?.undoID)))
    }

    /// Nothing may be sent by a later start of the app.
    private func assertQuietRestart(
        _ storage: FactoryMemoryVerdictStorage, file: StaticString = #filePath, line: UInt = #line
    ) async -> FactoryVerdictStore {
        let sender = FakeVerdictSender()
        let restarted = store(sender, storage: storage)
        restarted.reconnected()
        await restarted.waitForSends()
        let sent = await sender.sent
        XCTAssertTrue(sent.isEmpty, file: file, line: line)
        return restarted
    }

    func testA409BeforeOrAfterUndoClosesTheRestoredAnswerAlsoAfterARestart() async throws {
        for undoFirst in [true, false] {
            let (outbox, sender, storage, value, refused) = try await checking()
            outbox.record(.failed, on: value.items[0], project: "1", draft: .init(note: "Synthetic"), isOnline: true)
            if undoFirst {
                try undoNewest(outbox)
                XCTAssertTrue(outbox.isChecking(refused), "Its check is still out")
            }
            await sender.answer(1, .stale)
            if !undoFirst {
                await eventually { outbox.entries.first?.unanswered == nil }
                try undoNewest(outbox)
            }
            await eventually { outbox.entries.first?.phase == .stale }
            XCTAssertNil(outbox.entries.first?.unanswered)

            let restarted = await assertQuietRestart(storage)
            restarted.connect(sender)
            restarted.record(.approved, on: value.items[0], project: "1", isOnline: true)
            XCTAssertNotEqual(restarted.entries.first?.id, refused)
        }
    }

    func testUndoKeepsTheWordsOnlyAnEarlierAnswerHolds() async throws {
        let storage = FactoryMemoryVerdictStorage()
        let outbox = store(FakeVerdictSender([.unconfirmed, .stale]), storage: storage)
        let value = try report([item(1)])
        let words = FactoryFailureDraft(reasons: [.crashes], note: "Synthetic")
        await send(outbox, .failed, value.items[0], words)
        let first = try XCTUnwrap(outbox.entries.first?.id)
        await send(outbox, .approved, value.items[0])
        await eventually { outbox.entries.contains { $0.phase == .stale } }
        outbox.record(.approved, on: value.items[0], project: "1", isOnline: true)
        try undoNewest(outbox)
        XCTAssertEqual(outbox.keptWords(project: "1", issue: 1), [words])

        let restarted = await assertQuietRestart(storage)
        XCTAssertEqual(restarted.keptWords(project: "1", issue: 1), [words])
        XCTAssertEqual(restarted.draft(project: "1", issue: 1), words)
        // Sending the words again is the same answer, so it asks with the same request.
        let sender = FakeVerdictSender()
        restarted.connect(sender)
        await send(restarted, .failed, value.items[0], words)
        let sent = await sender.sent
        XCTAssertEqual(sent.map(\.request.requestId), [first])
    }

    func testALateReceiptCountsWhileANewerChoiceWaitsAndAfterUndo() async throws {
        let words = FactoryFailureDraft(reasons: [.crashes], note: "Synthetic")
        let (outbox, sender, storage, value, first) = try await checking(.failed, words)
        outbox.record(.approved, on: value.items[0], project: "1", isOnline: true)
        XCTAssertEqual(outbox.keptWords(project: "1", issue: 1), [words])
        await sender.answer(1)
        await eventually { outbox.entries.map(\.phase) == [.holding] }
        XCTAssertNil(outbox.entries.first?.unanswered)
        XCTAssertTrue(outbox.keptWords(project: "1", issue: 1).isEmpty, "A receipt is proof they arrived")
        try undoNewest(outbox)
        XCTAssertEqual(outbox.entries.map(\.id), [first])
        XCTAssertEqual(outbox.entries.map(\.phase), [.saved])
        XCTAssertEqual(outbox.notice?.text, "Saved: #1 sent back")
        let restarted = await assertQuietRestart(storage)
        XCTAssertEqual(restarted.answering(value).count(of: .test), 0)
    }

    func testALateReceiptAfterUndoSavesTheRestoredAnswer() async throws {
        let (outbox, sender, storage, value, first) = try await checking()
        outbox.record(.failed, on: value.items[0], project: "1", draft: .init(note: "Synthetic"), isOnline: true)
        try undoNewest(outbox)
        await sender.answer(1)
        await eventually { outbox.entries.first?.phase == .saved }
        XCTAssertEqual(outbox.entries.map(\.id), [first])
        _ = await assertQuietRestart(storage)
    }

    func testALostCheckAfterUndoIsStillAskedAgainForTheReconnectThatOvertookIt() async throws {
        let (outbox, sender, _, value, first) = try await checking()
        outbox.record(.failed, on: value.items[0], project: "1", draft: .init(note: "Synthetic"), isOnline: true)
        outbox.reconnected()
        try undoNewest(outbox)
        await sender.answer(1, .unconfirmed)
        await sender.wait(for: 3)
        let sent = await sender.sent
        XCTAssertEqual(sent.map(\.requestId), [first, first, first])
    }

    func testA409ForAnOldCheckNeverLetsTheSameAnswerChosenAgainResendIt() async throws {
        let (outbox, sender, storage, value, refused) = try await checking()
        outbox.record(.failed, on: value.items[0], project: "1", draft: .init(note: "Synthetic"), isOnline: true)
        outbox.flush()
        await sender.wait(for: 3)
        await sender.answer(2, .stale)
        await eventually { outbox.entries.first?.phase == .stale }
        // His approval again, while the old check of it is still out.
        outbox.record(.approved, on: value.items[0], project: "1", isOnline: true)
        XCTAssertEqual(outbox.entry(project: "1", issue: 1)?.id, refused)
        await sender.answer(1, .stale)
        await eventually { outbox.entry(project: "1", issue: 1)?.id != refused }
        outbox.flush()
        await sender.wait(for: 4)
        await sender.answer(3)
        await eventually { outbox.entry(project: "1", issue: 1)?.phase == .saved }
        let sent = await sender.sent
        XCTAssertEqual(sent.map { $0.requestId == refused }, [true, true, false, false])
        _ = await assertQuietRestart(storage)
    }

    func testAReceiptForAReplacedAnswerIsTheAnswerForItsTest() async throws {
        let (outbox, sender, storage, value, first) = try await checking()
        let words = FactoryFailureDraft(reasons: [.crashes], note: "Synthetic")
        outbox.record(.failed, on: value.items[0], project: "1", draft: words, isOnline: true)
        outbox.flush()
        await sender.wait(for: 3)
        await sender.answer(2, .stale)
        await eventually { outbox.entries.first?.phase == .stale }
        outbox.record(.approved, on: value.items[0], project: "1", isOnline: true)
        try undoNewest(outbox)
        await sender.answer(1)
        await eventually { outbox.entry(project: "1", issue: 1)?.phase == .saved }
        XCTAssertEqual(outbox.entry(project: "1", issue: 1)?.id, first)

        let restarted = await assertQuietRestart(storage)
        XCTAssertEqual(restarted.answering(value).count(of: .test), 0)
        XCTAssertEqual(restarted.answered(project: "1", report: value), [1])
        XCTAssertEqual(restarted.keptWords(project: "1", issue: 1), [words], "The refused words stay")
        XCTAssertFalse(restarted.record(.approved, on: value.items[0], project: "1", isOnline: true))
        // A newer test of the same work is offered and answered on its own.
        let newer = try report([item(1, revision: "r2")], extra: ["generatedAt": "2026-03-10T12:10:00Z"])
        XCTAssertEqual(restarted.answering(newer).count(of: .test), 1)
        XCTAssertTrue(restarted.record(.approved, on: newer.items[0], project: "1", isOnline: true))
    }

    func testAReceiptWhileAnotherChoiceWaitsMeansThatChoiceIsNeverSent() async throws {
        for restart in [false, true] {
            let (outbox, sender, storage, value, _) = try await checking()
            outbox.record(.failed, on: value.items[0], project: "1", draft: .init(note: "First"), isOnline: true)
            outbox.flush()
            await sender.wait(for: 3)
            await sender.answer(2, .unconfirmed)
            await eventually { outbox.entries.first?.phase == .unconfirmed }
            let replacement = try XCTUnwrap(outbox.entries.first?.id)
            outbox.recover()
            await sender.wait(for: 4)
            let other = FactoryFailureDraft(note: "Second")
            outbox.record(.failed, on: value.items[0], project: "1", draft: other, isOnline: true)
            await sender.answer(3)
            await eventually { outbox.entry(project: "1", issue: 1)?.savedInstead?.requestId == replacement }
            if !restart {
                outbox.flush()
                await sender.answer(1, .stale)
                await outbox.waitForSends()
                let sent = await sender.sent
                XCTAssertEqual(sent.count, 4)
            }
            let reopened = await assertQuietRestart(storage)
            XCTAssertEqual(reopened.entry(project: "1", issue: 1)?.id, replacement)
            XCTAssertEqual(reopened.entry(project: "1", issue: 1)?.phase, .saved)
            XCTAssertEqual(reopened.keptWords(project: "1", issue: 1), [other], "Unsent words are not lost")
        }
    }

    func testEveryUncertainRequestStaysInDoubtThroughUndoAndRestart() async throws {
        let (outbox, sender, storage, value, _) = try await checking()
        outbox.record(.failed, on: value.items[0], project: "1", draft: .init(note: "Second"), isOnline: true)
        outbox.flush()
        await sender.wait(for: 3)
        await sender.answer(2, .unconfirmed)
        await eventually { outbox.entries.first?.phase == .unconfirmed }
        let second = try XCTUnwrap(outbox.entries.first?.request)
        outbox.record(.failed, on: value.items[0], project: "1", draft: .init(note: "Third"), isOnline: true)
        await sender.answer(1, .stale)
        await eventually { outbox.entries.last?.unanswered == second }
        try undoNewest(outbox)
        XCTAssertEqual(outbox.entry(project: "1", issue: 1)?.problem, "Not confirmed")
        XCTAssertEqual(outbox.toast?.text, "#1 not confirmed. It may still go through.")

        let check = FakeVerdictSender([.unavailable])
        let restarted = store(check, storage: storage)
        await restarted.waitForSends()
        await eventually { restarted.entries.contains { $0.phase == .unavailable } }
        XCTAssertEqual(restarted.entry(project: "1", issue: 1)?.problem, "Not confirmed")
        let sent = await check.sent
        XCTAssertEqual(sent.map(\.request), [second])
    }

    func testAnEarlierBuildsUncertainAnswerKeepsItsOwnDoubt() async throws {
        let older = request(.approved)
        let latest = request(.failed, FactoryFailureDraft(note: "Synthetic"))
        let storage = FactoryMemoryVerdictStorage(
            [FactoryVerdictEntry(issue: 1, request: latest, phase: .unconfirmed, unanswered: older)])
        let outbox = store(FakeVerdictSender([.unavailable]), storage: storage)
        await outbox.waitForSends()
        await eventually { outbox.entries.first?.phase == .unavailable }
        XCTAssertEqual(outbox.entries.first?.inDoubt, [older, latest])
    }

    func testAWarningBehindUndoIsReplacedByWhatHappenedSince() async throws {
        let (outbox, sender, _, value, _) = try await checking()
        outbox.record(.failed, on: value.items[0], project: "1", draft: .init(note: "Synthetic"), isOnline: true)
        await sender.answer(1, .stale)
        await eventually { outbox.entries.first?.unanswered == nil }
        try undoNewest(outbox)
        XCTAssertEqual(outbox.toast?.text, "#1 changed or already answered. Check it again.")
    }

    func testTheSavedAnswerIsWhatIsSaidWhenUndoExpires() async throws {
        for refusedInBetween in [false, true] {
            let (outbox, sender, _, value, original) = try await checking()
            outbox.record(.failed, on: value.items[0], project: "1", draft: .init(note: "Second"), isOnline: true)
            if refusedInBetween {
                outbox.flush()
                await sender.wait(for: 3)
                await sender.answer(2, .stale)
                await eventually { outbox.entries.first?.phase == .stale }
                outbox.record(.failed, on: value.items[0], project: "1", draft: .init(note: "Third"), isOnline: true)
            }
            await sender.answer(1)
            await eventually { outbox.entry(project: "1", issue: 1)?.savedInstead?.requestId == original }
            outbox.commit(try XCTUnwrap(outbox.toast?.undoID))
            XCTAssertEqual(outbox.toast?.text, "Saved: #1 approved")
        }
    }

    func testAnotherIssuesProblemDoesNotHideTheSavedAnswerAtExpiry() async throws {
        let sender = HeldVerdictSender()
        let outbox = store(nil)
        outbox.connect(sender)
        let value = try report([item(1), item(2)])
        outbox.record(.approved, on: value.items[0], project: "1", isOnline: true)
        outbox.flush()
        await sender.wait(for: 1)
        await sender.answer(0, .unconfirmed)
        await eventually { outbox.entries.first?.phase == .unconfirmed }
        outbox.reconnected()
        await sender.wait(for: 2)
        outbox.record(.approved, on: value.items[1], project: "1", isOnline: true)
        outbox.record(.failed, on: value.items[0], project: "1", draft: .init(note: "Synthetic"), isOnline: true)
        await sender.wait(for: 3)
        await sender.answer(2, .unavailable)
        await eventually { outbox.entry(project: "1", issue: 2)?.phase == .unavailable }
        await sender.answer(1)
        await eventually { outbox.entry(project: "1", issue: 1)?.savedInstead != nil }
        outbox.commit(try XCTUnwrap(outbox.toast?.undoID))
        XCTAssertEqual(outbox.toast?.text, "Saved: #1 approved")
    }

    func testAConfirmedNoteIsNeverAlreadyThereOnANewerTest() async throws {
        let words = FactoryFailureDraft(reasons: [.crashes], note: "Synthetic R1 ")
        let (outbox, sender, storage, value, _) = try await checking(.failed, words)
        outbox.record(.approved, on: value.items[0], project: "1", isOnline: true)
        await sender.answer(1)
        await eventually { outbox.entry(project: "1", issue: 1)?.savedInstead != nil }
        try undoNewest(outbox)
        XCTAssertEqual(outbox.draft(project: "1", issue: 1), .init(), "Confirmed words are cleared at once")
        outbox.reconcile(try report([item(1, revision: "r2")], extra: ["generatedAt": "2026-03-10T12:10:00Z"]))
        XCTAssertEqual(outbox.draft(project: "1", issue: 1, revision: "r2"), .init())
        let restarted = await assertQuietRestart(storage)
        XCTAssertEqual(restarted.draft(project: "1", issue: 1, revision: "r2"), .init())
    }

    func testWordsNotShownToHaveArrivedStayWithTheirOwnTest() async throws {
        let sent = FactoryFailureDraft(reasons: [.crashes], note: "Sent")
        let unsent = FactoryFailureDraft(reasons: [.looksWrong], note: "Not sent")
        let (outbox, _, storage, _, _) = try await checking(.failed, sent)
        outbox.changedUnderfoot(unsent, project: "1", issue: 2, revision: "r1")
        let next = try report(
            [item(1, revision: "r2"), item(2, revision: "r2")], extra: ["generatedAt": "2026-03-10T12:10:00Z"])
        outbox.reconcile(next)
        for (issue, words) in [(1, sent), (2, unsent)] {
            XCTAssertEqual(outbox.keptWords(project: "1", issue: issue), [words])
            XCTAssertEqual(outbox.draft(project: "1", issue: issue), .init(), "Not preselected on the newer test")
            XCTAssertEqual(outbox.draft(project: "1", issue: issue, revision: "r1"), words)
        }
        let restarted = store(nil, storage: storage)
        XCTAssertEqual(restarted.keptWords(project: "1", issue: 2), [unsent])
        XCTAssertEqual(restarted.draft(project: "1", issue: 2, revision: "r2"), .init())
    }

    func testWordsAReportShowsArrivedAreNotKeptAgainByALaterChoice() async throws {
        let sender = HeldVerdictSender()
        let storage = FactoryMemoryVerdictStorage()
        let outbox = store(nil, storage: storage)
        outbox.connect(sender)
        let value = try report([item(1)])
        let first = FactoryFailureDraft(note: "First"), second = FactoryFailureDraft(note: "Second")
        outbox.record(.failed, on: value.items[0], project: "1", draft: first, isOnline: true)
        outbox.flush()
        await sender.wait(for: 1)
        await sender.answer(0, .unconfirmed)
        await eventually { outbox.entries.first?.phase == .unconfirmed }
        outbox.record(.failed, on: value.items[0], project: "1", draft: second, isOnline: true)
        outbox.flush()
        await sender.wait(for: 2)
        outbox.reconcile(try answered(1, first))
        await sender.answer(1, .stale)
        await eventually { outbox.entry(project: "1", issue: 1)?.phase == .stale }
        outbox.record(.approved, on: value.items[0], project: "1", isOnline: true)
        XCTAssertEqual(outbox.keptWords(project: "1", issue: 1), [second])
        XCTAssertNotEqual(outbox.draft(project: "1", issue: 1), first)
        outbox.flush()
        let restarted = store(nil, storage: storage)
        XCTAssertEqual(restarted.keptWords(project: "1", issue: 1), [second])
    }

    func testTheSavedAnswerIsSaidWhicheverWayAReportAndItsReceiptArrive() async throws {
        let words = FactoryFailureDraft(reasons: [.crashes], note: "Synthetic")
        let newer = try report([item(1, revision: "r2")], extra: ["generatedAt": "2026-03-10T12:10:00Z"])
        for (refused, reportFirst, undone, offersNewer) in [
            (false, false, false, false), (true, false, false, false), (false, false, true, false),
            (true, false, true, false), (false, false, false, true), (false, true, false, false),
            (true, true, false, false),
        ] {
            let name = "refused \(refused), reportFirst \(reportFirst), undone \(undone), newer \(offersNewer)"
            let (outbox, sender, storage, value, _) = try await checking(.failed, words)
            if refused {
                outbox.record(.approved, on: value.items[0], project: "1", isOnline: true)
                outbox.flush()
                await sender.wait(for: 3)
                await sender.answer(2, .stale)
                await eventually { outbox.entries.contains { $0.phase == .stale } }
            }
            outbox.record(.approved, on: value.items[0], project: "1", isOnline: true)
            let hold = try XCTUnwrap(outbox.toast?.undoID)
            let confirmation = offersNewer ? newer : try answered(1, words)
            if reportFirst { outbox.reconcile(confirmation) }
            await sender.answer(1)
            await outbox.waitForSends()
            if !reportFirst { outbox.reconcile(confirmation) }
            if undone { XCTAssertTrue(outbox.undo(hold), name) } else { outbox.commit(hold) }
            XCTAssertEqual(outbox.toast?.text, "Saved: #1 sent back", name)
            let sent = await sender.sent
            XCTAssertEqual(sent.count, refused ? 3 : 2, name)

            outbox.reconcile(newer)
            XCTAssertEqual(outbox.answering(newer).count(of: .test), 1, name)
            let restarted = await assertQuietRestart(storage)
            XCTAssertEqual(restarted.draft(project: "1", issue: 1, revision: "r2"), .init(), name)
            XCTAssertTrue(restarted.keptWords(project: "1", issue: 1).isEmpty || offersNewer, name)
        }
    }

    // MARK: Outbox

    func testRapidTapsUndoAndTheCountdownSendOnce() async throws {
        let sender = FakeVerdictSender()
        let sleeper = ManualSleeper()
        let outbox = store(sender, sleeper: sleeper)
        let first = try report([item(1), item(2, area: "windows")], extra: [
            "testDevices": ["iphone": 1, "windows": 1, "watch": 0, "backend": 0, "other": 0],
        ])

        XCTAssertTrue(outbox.record(.approved, on: first.items[0], project: "1", isOnline: true))
        XCTAssertFalse(outbox.record(.approved, on: first.items[0], project: "1", isOnline: true))
        let hidden = first.answering(outbox.entries)
        XCTAssertEqual(hidden.items(in: .test).map(\.id), [2])
        XCTAssertEqual(hidden.count(of: .test), 1)
        XCTAssertEqual(hidden.deviceCounts?[.iphone], 0)
        let id = try XCTUnwrap(outbox.notice?.undoID)
        XCTAssertTrue(outbox.undo(id))
        XCTAssertEqual(first.answering(outbox.entries).count(of: .test), 2)
        await outbox.waitForSends()
        var sent = await sender.sent
        XCTAssertEqual(sent.count, 0, "Undo sends nothing")

        XCTAssertTrue(outbox.record(.approved, on: first.items[0], project: "1", isOnline: true))
        await sleeper.wait(for: 2)
        sleeper.fire()
        await eventually { outbox.entries.first?.phase != .holding }
        await outbox.waitForSends()
        await eventually { outbox.entries.first?.phase == .saved }
        sent = await sender.sent
        XCTAssertEqual(sent.map(\.issue), [1])

        // A second verdict sends the one still waiting, and leaving the Factory sends the last.
        XCTAssertTrue(outbox.record(.approved, on: first.items[1], project: "1", isOnline: true))
        let third = try report([item(3)]).items[0]
        XCTAssertTrue(outbox.record(.failed, on: third, project: "1",
                                    draft: FactoryFailureDraft(reasons: [.crashes]), isOnline: true))
        await outbox.waitForSends()
        sent = await sender.sent
        XCTAssertEqual(sent.map(\.issue), [1, 2])
        outbox.flush()
        await outbox.waitForSends()
        sent = await sender.sent
        XCTAssertEqual(sent.map(\.issue), [1, 2, 3])
    }

    func testAFailedSaveBringsTheItemAndNoteBackAndRetriesTheSameRequest() async throws {
        let sender = FakeVerdictSender([.unconfirmed])
        let storage = FactoryMemoryVerdictStorage()
        let outbox = store(sender, storage: storage)
        let value = try report([item(1)])
        let draft = FactoryFailureDraft(reasons: [.doesNotWork], note: "Synthetic")

        XCTAssertFalse(outbox.record(.failed, on: value.items[0], project: "1", draft: draft, isOnline: false))
        XCTAssertTrue(outbox.entries.isEmpty)
        XCTAssertEqual(outbox.draft(project: "1", issue: 1), draft, "Offline keeps what he wrote")
        XCTAssertTrue(outbox.record(.failed, on: value.items[0], project: "1", draft: draft, isOnline: true))
        outbox.flush()
        await outbox.waitForSends()
        await eventually { outbox.entries.first?.phase == .unconfirmed }
        XCTAssertEqual(value.answering(outbox.entries).count(of: .test), 1, "The item is back")
        XCTAssertEqual(outbox.entry(project: "1", issue: 1)?.problem, "Not confirmed")
        XCTAssertEqual(outbox.draft(project: "1", issue: 1), draft)
        XCTAssertEqual(outbox.notice?.text, "#1 not confirmed. It may still go through.")

        XCTAssertTrue(outbox.record(.failed, on: value.items[0], project: "1", draft: draft, isOnline: true))
        outbox.flush()
        await outbox.waitForSends()
        let sent = await sender.sent
        XCTAssertEqual(sent.count, 2)
        XCTAssertEqual(sent[0].request, sent[1].request, "Saved once, however often it is sent")
        await eventually { outbox.entries.first?.phase == .saved }
        XCTAssertEqual(outbox.notice?.text, "Saved: #1 sent back", "A receipt is proof")
    }

    func testAnAnswerThatMayBeSavedIsNeverCalledUnsavedUntilTheReportSettlesIt() async throws {
        let sender = FakeVerdictSender([.unconfirmed, .unavailable, .stale])
        let outbox = store(sender)
        var read = [String]()
        outbox.onAnswer = { project, _, _ in read.append(project) }
        let value = try report([item(1)])
        let draft = FactoryFailureDraft(reasons: [.crashes], note: "Synthetic")
        let warning = "Your failed result may still go through. Send it again to check."
        func send(_ verdict: FactoryVerdict, _ draft: FactoryFailureDraft? = nil) async {
            outbox.record(verdict, on: value.items[0], project: "1", draft: draft, isOnline: true)
            outbox.flush()
            await outbox.waitForSends()
            await eventually { outbox.entries.first?.phase != .sending }
        }

        await send(.failed, draft)
        XCTAssertEqual(read, ["1"], "Read again")
        await send(.failed, draft)
        XCTAssertEqual(outbox.entry(project: "1", issue: 1)?.phase, .unavailable)
        XCTAssertEqual(outbox.entry(project: "1", issue: 1)?.problem, "Not confirmed")
        XCTAssertEqual(outbox.entry(project: "1", issue: 1)?.explanation, warning)
        XCTAssertEqual(outbox.notice?.text, "#1 not confirmed. It may still go through.")

        // Undo of an opposite answer brings the uncertain one back, with its words.
        XCTAssertTrue(outbox.record(.approved, on: value.items[0], project: "1", isOnline: true))
        XCTAssertTrue(outbox.undo(try XCTUnwrap(outbox.notice?.undoID)))
        XCTAssertEqual(outbox.entry(project: "1", issue: 1)?.explanation, warning)
        XCTAssertEqual(outbox.draft(project: "1", issue: 1), draft)

        await send(.approved)
        XCTAssertEqual(outbox.entry(project: "1", issue: 1)?.problem, "Check again")
        var sent = await sender.sent
        XCTAssertEqual(sent.map(\.request.verdict), [.failed, .failed, .approved])
        XCTAssertEqual(sent[0].request, sent[1].request)

        // The server shows an answer later. Without a receipt it may be anyone's, and his words are not on it.
        outbox.reconcile(try report([item(1, tone: "queued", extra: ["testVerdict": "failed"])]))
        XCTAssertNil(outbox.entry(project: "1", issue: 1))
        XCTAssertEqual(outbox.notice?.text, "#1 marked failed. Your words are kept here.")
        XCTAssertEqual(outbox.draft(project: "1", issue: 1), draft)

        // With nothing uncertain, the service's word that it saved nothing is said as it is.
        let clean = store(FakeVerdictSender([.unavailable]))
        clean.record(.approved, on: value.items[0], project: "1", isOnline: true)
        clean.flush()
        await clean.waitForSends()
        await eventually { clean.entries.first?.phase == .unavailable }
        XCTAssertEqual(clean.entry(project: "1", issue: 1)?.problem, "Not saved, try again")
        XCTAssertEqual(clean.notice?.text, "Jarvis is unavailable. #1 not saved.")
        sent = await sender.sent
        XCTAssertEqual(sent.count, 3)
    }

    func testAnAnswerLostWithTheAppStaysUncertainAfterRestart() async throws {
        let gate = ManualSleeper()
        let storage = FactoryMemoryVerdictStorage()
        let outbox = store(FakeVerdictSender(gate: gate), storage: storage)
        let value = try report([item(1)])
        outbox.record(.approved, on: value.items[0], project: "1", isOnline: true)
        outbox.flush()
        await gate.wait(for: 1)

        let restarted = store(FakeVerdictSender([.unavailable]), storage: storage)
        await restarted.waitForSends()
        await eventually { restarted.entries.first?.phase == .unavailable }
        XCTAssertEqual(restarted.entry(project: "1", issue: 1)?.problem, "Not confirmed")
        restarted.reconcile(try report([item(1, tone: "queued", extra: ["testVerdict": "approved"])]))
        XCTAssertEqual(restarted.notice?.text, "#1 marked approved.")
        outbox.clear()
        gate.fire()
    }

    private func answered(_ number: Int, _ draft: FactoryFailureDraft?) throws -> FactoryOverview {
        var extra: [String: Any] = ["testVerdict": "failed"]
        if let draft { extra["testFeedback"] = ["reasons": draft.reasons.map(\.rawValue), "note": draft.note] }
        return try report([item(number, tone: "queued", extra: extra)])
    }

    private func send(
        _ outbox: FactoryVerdictStore, _ verdict: FactoryVerdict, _ item: FactoryOverviewItem,
        _ draft: FactoryFailureDraft? = nil
    ) async {
        outbox.record(verdict, on: item, project: "1", draft: draft, isOnline: true)
        outbox.flush()
        await outbox.waitForSends()
        await eventually { !outbox.entries.contains { $0.phase == .sending } }
    }

    func testWordsNothingShowsAsArrivedStayOnThisPhone() async throws {
        let storage = FactoryMemoryVerdictStorage()
        let outbox = store(FakeVerdictSender([.unconfirmed, .stale]), storage: storage)
        let value = try report([item(1), item(2)])
        let a = FactoryFailureDraft(reasons: [.crashes], note: "Synthetic A")
        let b = FactoryFailureDraft(reasons: [.looksWrong], note: "Synthetic B")

        await send(outbox, .failed, value.items[0], a)
        await send(outbox, .failed, value.items[0], b)
        // The first answer, or another device's, is on the issue: B is not, and is not said to be.
        outbox.reconcile(try answered(1, a))
        XCTAssertEqual(outbox.draft(project: "1", issue: 1), b)
        XCTAssertEqual(storage.load().compactMap(\.draft), [b], "In the protected file, so a restart keeps it")
        XCTAssertEqual(outbox.notice?.text, "#1 marked failed with other feedback. Your words are kept here.")

        // After a restart it prefills and is never sent by itself, also when a newer test is approved.
        let replay = FakeVerdictSender()
        let restarted = store(replay, storage: storage)
        await restarted.waitForSends()
        XCTAssertEqual(restarted.draft(project: "1", issue: 1), b)
        await send(restarted, .approved, try report([item(1, revision: "r2")]).items[0])
        await eventually { restarted.entries.contains { $0.phase == .saved } }
        let resent = await replay.sent
        XCTAssertEqual(resent.map(\.request.verdict), [.approved])
        XCTAssertEqual(restarted.keptWords(project: "1", issue: 1), [b])
        // Only feedback holding the same words shows that they arrived.
        restarted.reconcile(try answered(1, b))
        XCTAssertTrue(restarted.keptWords(project: "1", issue: 1).isEmpty)
    }

    func testOnlyProofOrSignOutRemovesUnconfirmedWords() async throws {
        let storage = FactoryMemoryVerdictStorage()
        let outbox = store(FakeVerdictSender([.unconfirmed]), storage: storage)
        let item = try report([item(2)]).items[0]
        let words = FactoryFailureDraft(reasons: [.crashes], note: "Synthetic")
        await send(outbox, .failed, item, words)

        // A list without the item says nothing about delivery.
        outbox.reconcile(try report([self.item(1)]))
        XCTAssertEqual(outbox.entry(project: "1", issue: 2)?.phase, .unconfirmed)
        // A newer test, and an answer that sends no feedback back, keep them.
        outbox.reconcile(try report([self.item(2, revision: "r2")]))
        XCTAssertNil(outbox.entry(project: "1", issue: 2))
        outbox.reconcile(try answered(2, nil))
        XCTAssertEqual(outbox.keptWords(project: "1", issue: 2), [words])
        outbox.clear()
        XCTAssertTrue(storage.load().isEmpty, "Sign-out wipes them")

        // The same words on the issue arrived, whoever sent them.
        let same = store(FakeVerdictSender([.unconfirmed]))
        await send(same, .failed, item, words)
        same.reconcile(try answered(2, words))
        XCTAssertTrue(same.entries.isEmpty)
        XCTAssertEqual(same.notice?.text, "#2 marked failed with the same feedback.")
    }

    func testStaleAndNewRevisionsAreNeverWritten() async throws {
        let sender = FakeVerdictSender([.stale])
        let outbox = store(sender)
        var answered = [String]()
        outbox.onAnswer = { project, _, _ in answered.append(project) }
        let value = try report([item(1), item(2)])

        outbox.record(.approved, on: value.items[0], project: "1", isOnline: true)
        outbox.flush()
        await outbox.waitForSends()
        await eventually { outbox.entries.first?.phase == .stale }
        XCTAssertEqual(answered, ["1"], "Read again")
        XCTAssertEqual(outbox.notice?.text, "#1 changed or already answered. Check it again.")

        // A newer test arrives while a verdict still waits: it is not sent.
        outbox.record(.approved, on: value.items[1], project: "1", isOnline: true)
        outbox.reconcile(try report([item(1), item(2, revision: "r2")]))
        XCTAssertEqual(outbox.entry(project: "1", issue: 2)?.phase, .stale)
        outbox.flush()
        await outbox.waitForSends()
        let sent = await sender.sent
        XCTAssertEqual(sent.map(\.issue), [1])

        // What the server shows as handled, or no longer lists, is dropped.
        outbox.reconcile(try report([item(1, tone: "queued", extra: ["testVerdict": "failed"])]))
        XCTAssertTrue(outbox.entries.isEmpty)
    }

    func testALapsedSessionKeepsTheRequestAndSignOutDropsIt() async throws {
        let gate = ManualSleeper()
        let slow = FakeVerdictSender(gate: gate)
        let storage = FactoryMemoryVerdictStorage()
        let outbox = store(slow, storage: storage)
        let value = try report([item(1)])
        outbox.record(.approved, on: value.items[0], project: "1", isOnline: true)
        outbox.flush()
        await gate.wait(for: 1)
        outbox.disconnect()
        gate.fire()
        for _ in 0..<50 { await Task.yield() }
        XCTAssertEqual(outbox.entries.first?.phase, .sending, "An answer from the old session is not applied")

        // After a restart and sign-in the same request is sent again.
        let replay = FakeVerdictSender()
        let restarted = store(replay, storage: storage)
        await restarted.waitForSends()
        await eventually { restarted.entries.first?.phase == .saved }
        let first = await slow.sent
        let second = await replay.sent
        XCTAssertEqual(first.first?.request, second.first?.request)

        restarted.clear()
        XCTAssertTrue(storage.load().isEmpty)
        let later = FakeVerdictSender()
        let afterSignOut = store(later, storage: storage)
        await afterSignOut.waitForSends()
        let none = await later.sent
        XCTAssertTrue(none.isEmpty)
    }

    /// Every way into the app connects the outbox, also after a restart; none may send into a refusal.
    func testARefusalHoldsAnswersThroughUnlocksAndARestartAndThenSendsThemOnce() async throws {
        let storage = FactoryMemoryVerdictStorage()
        let sender = FakeVerdictSender()
        let outbox = store(sender, storage: storage)
        let value = try report([item(1)])
        outbox.refuse()
        outbox.record(.approved, on: value.items[0], project: "1", isOnline: true)
        outbox.connect(sender)
        outbox.flush()
        await outbox.waitForSends()
        let restarted = store(sender, storage: storage)
        await restarted.waitForSends()
        XCTAssertTrue(restarted.isRefused)
        XCTAssertEqual(restarted.entries.first?.phase, .sending)
        var sent = await sender.sent
        XCTAssertTrue(sent.isEmpty)

        restarted.allow()
        restarted.connect(sender)
        restarted.connect(sender)
        await restarted.waitForSends()
        await eventually { restarted.entries.first?.phase == .saved }
        sent = await sender.sent
        XCTAssertEqual(sent.count, 1)
        XCTAssertFalse(storage.loadRefused())

        restarted.refuse()
        restarted.clear()
        XCTAssertFalse(store(nil, storage: storage).isRefused, "Sign-out leaves no refusal for the next session")
    }

    /// Home or the badge may have read the list since access returned. A refused queue still asks for itself, sends on
    /// that answer only, and an ordinary visit keeps using the copy.
    func testARefusedQueueAsksTheServerDespiteAFreshListAndSendsOnceOnItsAnswer() async throws {
        actor Server {
            private(set) var reads = 0
            private var offline = false
            func setOffline(_ value: Bool) { offline = value }
            func list() throws -> [FactoryProject] {
                reads += 1
                if offline { throw JarvisClientError.networkFailure }
                return []
            }
        }
        final class Clock: @unchecked Sendable {
            private let lock = NSLock()
            private var date = Date(timeIntervalSince1970: 1_800_000_000)
            var now: Date { lock.withLock { date } }
            func advance() { lock.withLock { date += 30 } }
        }
        let server = Server()
        let clock = Clock()
        let cache = JarvisCache(storage: JarvisInMemoryCacheStorage(), now: { clock.now })
        await cache.bind(account: "owner")
        let repository = JarvisRepository<[FactoryProject]>(cache: cache, kind: .factory, scope: "projects") { _ in
            .modified(try await server.list(), validator: nil)
        }
        let sender = FakeVerdictSender()
        let outbox = store(sender)
        func visit(_ sender: FakeVerdictSender?) async {
            clock.advance()
            let required = outbox.listRequirement(since: FactoryReadPolicy.visitSince(clock.now), now: clock.now)
            for await update in repository.updates(newerThan: { _ in required }, onlyIfRequired: true) {
                outbox.listRead(update, sender: sender)
            }
            await outbox.waitForSends()
        }

        outbox.refuse()
        outbox.record(.approved, on: try report([item(1)]).items[0], project: "1", isOnline: true)
        outbox.flush()
        _ = await repository.resolve()

        await server.setOffline(true)
        await visit(sender)
        XCTAssertTrue(outbox.isRefused, "The kept copy releases nothing")
        var sent = await sender.sent
        XCTAssertTrue(sent.isEmpty)

        await server.setOffline(false)
        await visit(nil)
        XCTAssertFalse(outbox.isRefused)
        sent = await sender.sent
        XCTAssertTrue(sent.isEmpty, "The warm-up only reads")

        outbox.refuse()
        await visit(sender)
        await eventually { outbox.entries.first?.phase == .saved }
        await visit(sender)
        sent = await sender.sent
        XCTAssertEqual(sent.count, 1)
        let reads = await server.reads
        XCTAssertEqual(reads, 4, "Home's read and one per refused visit; the ordinary visit reused the copy")
    }

    func testTheOutboxFileRoundTripsAndIsRemovedWhenEmpty() throws {
        let file = FileManager.default.temporaryDirectory
            .appendingPathComponent(UUID().uuidString).appendingPathComponent("verdicts.json")
        defer { try? FileManager.default.removeItem(at: file.deletingLastPathComponent()) }
        let storage = FactoryFileVerdictStorage(file: file)
        let entry = FactoryVerdictEntry(issue: 1, request: request(.failed, FactoryFailureDraft(note: "x")), phase: .sending)
        storage.save([entry])
        XCTAssertEqual(FactoryFileVerdictStorage(file: file).load(), [entry])
        storage.save([])
        XCTAssertFalse(FileManager.default.fileExists(atPath: file.path))
        let settled = FactorySettledVerdict(project: "1", issue: 1, revision: "r1", seenAt: nil)
        storage.save(settled: [settled])
        XCTAssertEqual(FactoryFileVerdictStorage(file: file).loadSettled(), [settled])
        XCTAssertTrue(FactoryFileVerdictStorage(file: file).load().isEmpty)
        storage.save(settled: [])
        XCTAssertTrue(FactoryFileVerdictStorage(file: file).loadSettled().isEmpty)
        storage.save(refused: true)
        XCTAssertTrue(FactoryFileVerdictStorage(file: file).loadRefused())
        storage.save(refused: false)
        XCTAssertFalse(FactoryFileVerdictStorage(file: file).loadRefused())
    }
}

private final class ManualSleeper: @unchecked Sendable {
    private let lock = NSLock()
    private var waiting: [AsyncStream<Void>.Continuation] = []
    private var count = 0

    func sleep(_: Duration = .zero) async throws {
        let (stream, continuation) = AsyncStream<Void>.makeStream()
        lock.withLock {
            waiting.append(continuation)
            count += 1
        }
        for await _ in stream { return }
        throw CancellationError()
    }

    /// Waits in real time: a fixed number of yields can give up on a busy machine and leave the test waiting forever.
    func wait(for sleeps: Int) async {
        for _ in 0..<2_000 where lock.withLock({ count < sleeps }) { try? await Task.sleep(for: .milliseconds(1)) }
    }

    func fire() {
        let resumed = lock.withLock {
            defer { waiting = [] }
            return waiting
        }
        resumed.forEach {
            $0.yield()
            $0.finish()
        }
    }
}

private actor FakeVerdictSender: FactoryVerdictSending {
    private(set) var sent: [(issue: Int, request: FactoryVerdictRequest)] = []
    private var failures: [FactoryVerdictFailure]
    private let gate: ManualSleeper?

    init(_ failures: [FactoryVerdictFailure] = [], gate: ManualSleeper? = nil) {
        self.failures = failures
        self.gate = gate
    }

    func sendVerdict(_ request: FactoryVerdictRequest, issue: Int) async throws -> FactoryVerdictReceipt {
        sent.append((issue, request))
        try? await gate?.sleep()
        if !failures.isEmpty { throw failures.removeFirst() }
        return FactoryVerdictReceipt(
            requestId: request.requestId, verdict: request.verdict, issue: issue, project: request.project)
    }
}

/// Holds every request until the test answers it, so late replies arrive exactly when wanted.
private actor HeldVerdictSender: FactoryVerdictSending {
    private(set) var sent: [FactoryVerdictRequest] = []
    private var replies: [Int: CheckedContinuation<FactoryVerdictFailure?, Never>] = [:]

    func sendVerdict(_ request: FactoryVerdictRequest, issue: Int) async throws -> FactoryVerdictReceipt {
        let index = sent.count
        sent.append(request)
        if let failure = await withCheckedContinuation({ replies[index] = $0 }) { throw failure }
        return FactoryVerdictReceipt(
            requestId: request.requestId, verdict: request.verdict, issue: issue, project: request.project)
    }

    func wait(for requests: Int) async {
        for _ in 0..<2_000 where replies.count + answered < requests {
            try? await Task.sleep(for: .milliseconds(1))
        }
    }

    private var answered = 0

    /// No failure is a receipt.
    func answer(_ index: Int, _ failure: FactoryVerdictFailure? = nil) {
        guard let reply = replies.removeValue(forKey: index) else { return XCTFail("No request \(index)") }
        answered += 1
        reply.resume(returning: failure)
    }
}

private actor VerdictTransport: HTTPTransport {
    enum Stub: Sendable {
        case response(HTTPResponse)
        case failure(HTTPTransportFailure)
    }

    private var stubs: [Stub]
    private let gate: ManualSleeper?
    private(set) var requests: [HTTPRequest] = []

    init(_ stubs: [Stub], gate: ManualSleeper? = nil) {
        self.stubs = stubs
        self.gate = gate
    }

    func send(_ request: HTTPRequest) async throws -> HTTPResponse {
        requests.append(request)
        try? await gate?.sleep()
        guard !stubs.isEmpty else { throw HTTPTransportFailure.network }
        switch stubs.removeFirst() {
        case .response(let response): return response
        case .failure(let failure): throw failure
        }
    }
}

private actor VerdictTokenStore: TokenStore {
    func read() -> String? { nil }
    func write(_ token: String) {}
    func delete() {}
}

private struct VerdictTokenProvider: AccessTokenProvider {
    func currentToken(for request: HTTPRequest) async throws -> String { "fixture" }
    func requestSignIn() async {}
}

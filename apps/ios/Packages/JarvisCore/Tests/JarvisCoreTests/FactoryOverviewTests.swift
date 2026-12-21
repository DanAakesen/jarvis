import XCTest
@testable import JarvisCore

final class FactoryOverviewTests: XCTestCase {
    private func steps(_ states: [String]) -> String {
        let ids = ["queued", "coding", "pull_request", "checks", "review", "merged", "released"]
        return "[" + zip(ids, states).map { "{\"id\":\"\($0)\",\"state\":\"\($1)\",\"detail\":null}" }.joined(separator: ",") + "]"
    }

    private func item(
        _ number: Int, tone: String, action: String? = nil, steps stepList: String? = nil,
        rollout: String = "null", priority: String = "null", area: String = "null"
    ) -> String {
        let actionJSON = action.map { "\"\($0)\"" } ?? "null"
        let stepJSON = stepList ?? steps(Array(repeating: "pending", count: 7))
        return """
        {"issue":{"number":\(number),"url":"https://github.com/example/example/issues/\(number)","title":"Issue \(number)"},\
        "taskId":null,"worker":"CopilotLocal","priority":\(priority),"area":\(area),"milestone":null,"phase":null,\
        "tone":"\(tone)","headline":"Headline \(number)","action":\(actionJSON),"steps":\(stepJSON),"pr":null,\
        "rollout":\(rollout),"updatedAt":"2026-03-10T12:00:00Z","evidenceAt":"2026-03-10T12:00:00Z","stale":false}
        """
    }

    private func overview(items: [String], counts: (Int, Int, Int, Int), total declaredTotal: Int? = nil) -> Data {
        let total = declaredTotal ?? counts.0 + counts.1 + counts.2 + counts.3
        return Data("""
        {"project":{"id":"1","repo":"example/example"},"generatedAt":"2026-03-10T12:00:00Z","reconciledAt":null,\
        "reason":"request","stale":false,"doneWindowHours":72,\
        "counts":{"needsDan":\(counts.0),"working":\(counts.1),"queued":\(counts.2),"done":\(counts.3),"total":\(total)},\
        "items":[\(items.joined(separator: ","))],"truncated":false,"drift":[]}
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
        XCTAssertEqual(JarvisWidgetPhrase.deliveryNeedsYou(data, language: .default), "1 needs you")
        XCTAssertEqual(JarvisWidgetKind.deliveryMedium.topic, .delivery)
        XCTAssertEqual(JarvisWidgetLink.destination(for: JarvisWidgetLink.url(for: .delivery)), .softwareFactory)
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
}

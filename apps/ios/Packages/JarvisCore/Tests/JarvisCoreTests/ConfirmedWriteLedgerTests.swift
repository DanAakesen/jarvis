import XCTest
@testable import JarvisCore

final class ConfirmedWriteLedgerTests: XCTestCase {
    private let start = Date(timeIntervalSince1970: 1_800_000_000)

    private func activity(
        _ tool: String, outcome: String? = "ok", id: String = "00000000-0000-4000-8000-000000000001",
        source: String = "voice", extra: [String: Any] = [:]
    ) throws -> ChatToolActivity {
        var fields: [String: Any] = [
            "type": outcome == nil ? "tool-call-started" : "tool-call-finished", "source": source,
            "activityId": id, "messageId": "42", "toolName": tool,
        ]
        fields["outcome"] = outcome
        fields.merge(extra) { _, new in new }
        return try JSONDecoder().decode(ChatToolActivity.self, from: JSONSerialization.data(withJSONObject: fields))
    }

    private func reply(_ calls: [[String: Any]], at: String = "2027-01-15T08:00:00.000Z") throws -> ChatHistoryMessage {
        try JSONDecoder().decode(ChatHistoryMessage.self, from: JSONSerialization.data(withJSONObject: [
            "id": "43", "sessionId": "12", "channel": "chat", "language": "en", "role": "jarvis", "text": "Done.",
            "at": at, "interrupted": false, "toolCalls": calls, "attachments": [Any](),
        ]))
    }

    func testEachConfirmedVoiceOrChatWriteCountsOnceAndReadsNever() throws {
        var ledger = ConfirmedWriteLedger(since: start)
        XCTAssertNil(ledger.record(try activity("calendar_update_event", outcome: nil)), "still running")
        XCTAssertEqual(ledger.record(try activity("calendar_update_event")), .calendar)
        XCTAssertNil(ledger.record(try activity("calendar_update_event", source: "chat")), "the stream replay is the same call")
        XCTAssertEqual(ledger.record(try activity("mail_label", id: "00000000-0000-4000-8000-000000000002")), .mail)
        for (index, activity) in try [
            activity("calendar_list_events", id: "00000000-0000-4000-8000-000000000003"),
            activity("mail_search", id: "00000000-0000-4000-8000-000000000004"),
            activity("calendar_delete_event", id: "00000000-0000-4000-8000-000000000005"),
            activity("mail_delete_draft", id: "00000000-0000-4000-8000-000000000006"),
            activity("calendar_move_event", outcome: "refused", id: "00000000-0000-4000-8000-000000000007"),
            activity("mail_send", outcome: "error", id: "00000000-0000-4000-8000-000000000008",
                     extra: ["outcomeUnknown": true]),
        ].enumerated() {
            XCTAssertNil(ledger.record(activity), "\(index): a read, a question, a refusal or an unverified write")
        }
        XCTAssertEqual(
            ledger.record(try activity(
                "calendar_create_events", outcome: "error", id: "00000000-0000-4000-8000-000000000009",
                extra: ["status": "partial"])),
            .calendar, "the confirmed part of a batch is on the calendar")
    }

    func testHistoryCoversALostReceiptButNotEarlierWritesOrCallsAlreadyCounted() throws {
        var ledger = ConfirmedWriteLedger(since: start)
        _ = ledger.record(try activity("mail_archive"))
        let before = start.timeIntervalSince1970 * 1000 - 60_000
        let after = start.timeIntervalSince1970 * 1000 + 60_000
        let page = try reply([
            ["id": "1", "tool": "calendar_create_event", "outcome": "ok", "endedAt": before],
            ["id": "2", "tool": "mail_archive", "outcome": "ok", "endedAt": after,
             "activityId": "00000000-0000-4000-8000-000000000001"],
        ])
        XCTAssertEqual(ledger.record([page]), [], "a write before the session, or one already counted")
        let lost = try reply([["id": "3", "tool": "calendar_move_event", "outcome": "ok", "endedAt": after]])
        XCTAssertEqual(ledger.record([lost]), [.calendar])
        XCTAssertEqual(ledger.record([lost]), [], "opening History again asks nothing more")
        let untimed = try reply(
            [["id": "4", "tool": "mail_send", "outcome": "ok"]], at: "2027-01-15T08:00:00.000Z")
        XCTAssertEqual(ledger.record([untimed]), [.mail], "an older call takes its reply's time")
    }

    func testAnApprovedDeleteCountsOnceForWhatItDeletes() {
        var ledger = ConfirmedWriteLedger(since: start)
        XCTAssertEqual(ledger.recordApproval(.calendarChange, id: "a"), [.calendar])
        XCTAssertEqual(ledger.recordApproval(.calendarChange, id: "a"), [])
        XCTAssertEqual(ledger.recordApproval(.delete, id: "b"), [.mail])
        XCTAssertEqual(ledger.recordApproval(.computerUse, id: "c"), [])
        XCTAssertEqual(ledger.recordApproval(nil, id: "d"), [.calendar, .mail], "unknown from a cold Lock Screen tap")
    }

    /// The return to Calendar after a Voice change: the fresh copy is read again, without waiting two minutes.
    func testAReturnToCalendarReadsAgainOnlyAfterAConfirmedChange() async throws {
        let cache = JarvisCache(storage: JarvisInMemoryCacheStorage())
        await cache.bind(account: "owner")
        let reads = ReadCount()
        let repository = JarvisRepository<[String]>(cache: cache, kind: .calendar, scope: "window") { _ in
            let count = await reads.next()
            return .modified(["week \(count)"], validator: nil)
        }
        var ledger = ConfirmedWriteLedger(since: start)
        _ = await repository.resolve()
        if ledger.record(try activity("calendar_list_events")) != nil { await cache.invalidateAll(kind: .calendar) }
        let unchanged = await repository.resolve()
        XCTAssertEqual(unchanged.value, ["week 1"], "a read keeps the fresh copy")

        if ledger.record(try activity("calendar_update_event", id: "00000000-0000-4000-8000-000000000002")) != nil {
            await cache.invalidateAll(kind: .calendar)
        }
        let changed = await repository.resolve()
        XCTAssertEqual(changed.value, ["week 2"])
    }
}

private actor ReadCount {
    private var count = 0
    func next() -> Int {
        count += 1
        return count
    }
}

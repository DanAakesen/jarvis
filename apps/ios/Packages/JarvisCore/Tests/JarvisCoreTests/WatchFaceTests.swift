import Foundation
import XCTest
@testable import JarvisCore

final class WatchFaceTests: XCTestCase {
    private var utc: Calendar {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(secondsFromGMT: 0)!
        calendar.firstWeekday = 2
        return calendar
    }

    private func date(_ value: String) -> Date { ISO8601DateFormatter().date(from: value)! }

    private func ring(_ json: String, at now: String) throws -> WatchTaskRing? {
        let summary = try? JSONDecoder().decode(JarvisTaskTodaySummary.self, from: Data(json.utf8))
        return WatchTaskRing(summary: summary, now: date(now))
    }

    private func payload(_ date: String, due: Int, late: Int, done: Int) -> String {
        #"{"date":"\#(date)","dueToday":\#(due),"overdue":\#(late),"completedToday":\#(done)}"#
    }

    func testSummaryPayloadFollowsCompleteAndReopenOfAnOverdueTask() throws {
        let noon = "2026-03-09T11:00:00Z"
        let before = try XCTUnwrap(ring(payload("2026-03-09", due: 1, late: 1, done: 0), at: noon))
        XCTAssertEqual([before.done, before.late, before.open, before.left, before.total], [0, 1, 1, 2, 2])

        let ticked = try XCTUnwrap(ring(payload("2026-03-09", due: 1, late: 0, done: 1), at: noon))
        XCTAssertEqual([ticked.done, ticked.late, ticked.open, ticked.left, ticked.total], [1, 0, 1, 1, 2])
        XCTAssertFalse(ticked.isAllDone)

        XCTAssertEqual(try ring(payload("2026-03-09", due: 1, late: 1, done: 0), at: noon), before)
    }

    func testSummaryCountsHaveNoProductLimitButNeverOverflow() throws {
        let noon = "2026-03-09T11:00:00Z"
        let many = try XCTUnwrap(ring(payload("2026-03-09", due: 20_000, late: 15_000, done: 30_000), at: noon))
        XCTAssertEqual(many.total, 65_000)
        XCTAssertFalse(many.isSegmented)
        XCTAssertNil(try ring(payload("2026-03-09", due: Int.max, late: 1, done: 0), at: noon))
        XCTAssertNil(try ring(payload("2026-03-09", due: Int.max - 1, late: 0, done: 2), at: noon))
        XCTAssertNil(try ring(payload("2026-03-09", due: -1, late: 0, done: 0), at: noon))
    }

    func testRingShowsOnlyTheCopenhagenDayTheCountsAreFor() throws {
        let march10 = payload("2026-03-10", due: 2, late: 0, done: 1)
        // 00:30 in Copenhagen is still the 9th in UTC and America; the counts are for the 10th.
        XCTAssertNotNil(try ring(march10, at: "2026-03-09T23:30:00Z"))
        XCTAssertNil(try ring(march10, at: "2026-03-09T22:30:00Z"))
        // Yesterday's counts are unknown after Copenhagen midnight, never zero.
        XCTAssertNil(try ring(march10, at: "2026-03-10T23:30:00Z"))
    }

    func testAFailedOrOlderServerReadGivesNoRingRatherThanZeros() throws {
        let noon = "2026-03-09T11:00:00Z"
        XCTAssertNil(try ring(#"{"error":"Notes are unavailable.","reason":"not_connected"}"#, at: noon))
        XCTAssertNil(try ring(#"{"date":"2026-03-09","dueToday":0}"#, at: noon))
        XCTAssertNil(WatchTaskRing(summary: nil, now: date(noon)))
        XCTAssertEqual(try ring(payload("2026-03-09", due: 0, late: 0, done: 0), at: noon)?.total, 0)
    }

    private func entry(_ id: String, _ start: String, _ end: String, allDay: Bool = false) -> JarvisTodayCalendarEntry {
        JarvisTodayCalendarEntry(id: id, title: id, start: date(start), end: date(end), allDay: allDay)
    }

    func testDayRingPlacesTimedEventsBetweenSevenAndTwentyThree() {
        let events = WatchDayEvent.today([
            entry("trip", "2026-03-09T00:00:00Z", "2026-03-19T00:00:00Z", allDay: true),
            entry("early", "2026-03-09T06:00:00Z", "2026-03-09T08:00:00Z"),
            entry("late", "2026-03-09T15:00:00Z", "2026-03-09T16:00:00Z"),
        ], dayStart: date("2026-03-09T00:00:00Z"), calendar: utc)
        XCTAssertEqual(events.count, 2)

        let ring = WatchDayRing(events: events, now: date("2026-03-09T11:00:00Z"), calendar: utc)
        XCTAssertEqual(ring.arcs.map(\.start), [0, 0.5])
        XCTAssertEqual(ring.arcs.map(\.end), [0.0625, 0.5625])
        XCTAssertEqual(ring.arcs.map(\.isNext), [false, true])
        XCTAssertEqual(ring.now, 0.25)
        XCTAssertNil(WatchDayRing(events: events, now: date("2026-03-09T23:30:00Z"), calendar: utc).now)
    }

    func testNextEventPrefersTodaysTimedEventOverAnAllDayOne() {
        let now = date("2026-03-09T11:00:00Z")
        let trip = entry("trip", "2026-03-09T00:00:00Z", "2026-03-19T00:00:00Z", allDay: true)
        let call = entry("call", "2026-03-09T15:00:00Z", "2026-03-09T16:00:00Z")
        let later = entry("later", "2026-03-20T15:00:00Z", "2026-03-20T16:00:00Z")
        XCTAssertEqual(WatchNextEvent(agenda: [trip, call, later], now: now, calendar: utc)?.timing, .upcoming)
        XCTAssertEqual(WatchNextEvent(agenda: [trip, later], now: now, calendar: utc)?.timing, .allDayToday)
        XCTAssertEqual(WatchNextEvent(agenda: [later], now: now, calendar: utc)?.timing, .laterDay)
        XCTAssertNil(WatchNextEvent(agenda: [], now: now, calendar: utc))
    }

    func testStepGoalRisesOnlyWhenTheWeekIsBehind() throws {
        let wednesday = date("2026-03-11T12:00:00Z")
        let behind = try XCTUnwrap(WatchStepGoal(target: 10_000, weekSteps: ["2026-03-09": 1_000, "2026-03-10": 1_000],
                                                 now: wednesday, calendar: utc))
        XCTAssertGreaterThan(behind.today, 10_000)
        XCTAssertEqual(behind.toGo(behind.today), 0)
        XCTAssertLessThan(behind.tick, 1)
        let ahead = try XCTUnwrap(WatchStepGoal(target: 10_000, weekSteps: ["2026-03-09": 30_000, "2026-03-10": 30_000],
                                                now: wednesday, calendar: utc))
        XCTAssertEqual(ahead.today, 10_000)
        XCTAssertNil(WatchStepGoal(target: nil, weekSteps: nil, now: wednesday, calendar: utc))
    }

    func testBatteryReadingIsDroppedWhenUnknownOrOld() throws {
        let measured = date("2026-03-09T11:00:00Z")
        XCTAssertNil(WatchBatteryReading(level: -1, isCharging: false, measuredAt: measured))
        let reading = try XCTUnwrap(WatchBatteryReading(level: 0.19, isCharging: false, measuredAt: measured))
        XCTAssertEqual(reading.percent, 19)
        XCTAssertTrue(reading.isLow)
        XCTAssertTrue(reading.isFresh(at: measured.addingTimeInterval(1_799)))
        XCTAssertFalse(reading.isFresh(at: measured.addingTimeInterval(1_800)))
        let charging = try XCTUnwrap(WatchBatteryReading(level: 0.5, isCharging: true, measuredAt: measured))
        XCTAssertFalse(charging.isFresh(at: measured.addingTimeInterval(300)))
    }

    func testBodyLineDimsThenDisappearsAsTheReadAges() throws {
        let read = date("2026-03-09T11:00:00Z")
        let values = [JarvisWidgetComposition.Point(day: 10, value: 82), .init(day: 0, value: 84)]
        let fresh = try XCTUnwrap(WatchBodySparkline(values, generatedAt: read, now: read))
        XCTAssertEqual(fresh.latest, 82)
        XCTAssertEqual(fresh.points.map(\.x), [0, 1])
        XCTAssertEqual(fresh.points.map(\.y), [1, 0])
        XCTAssertFalse(fresh.isStale)
        XCTAssertEqual(WatchBodySparkline(values, generatedAt: read, now: read.addingTimeInterval(36 * 3600))?.isStale, true)
        XCTAssertNil(WatchBodySparkline(values, generatedAt: read, now: read.addingTimeInterval(7 * 86_400)))
        XCTAssertNil(WatchBodySparkline([], generatedAt: read, now: read))
    }

    func testAgentInstructionFilesAreNotDansNotes() {
        func note(_ path: String) -> VaultNoteSummary {
            VaultNoteSummary(path: path, title: path, folder: "", directory: "", updatedAt: "")
        }
        XCTAssertTrue(WatchNoteFilter.isOwn(note("Personal/Skills to learn.md")))
        for path in ["AGENTS.md", "Work/CLAUDE.md", ".agents/skills/x/SKILL.md", ".obsidian/a.md"] {
            XCTAssertFalse(WatchNoteFilter.isOwn(note(path)), path)
        }
    }

    private func task(_ digit: String, done: Bool = false) -> VaultTask {
        VaultTask(id: String(repeating: digit, count: 64), text: digit, done: done, dueDate: "2026-03-09", dueTime: nil,
                  dueAt: nil, priority: .normal, path: "Personal/Personal tasks.md", line: 1, heading: nil,
                  version: String(repeating: "f", count: 64))
    }

    /// The server's 200 body. A repeating task's completed line also carries its text and the next occurrence.
    private func saved(id: String, line: Int, done: Bool = true, path: String = "Personal/Personal tasks.md",
                       text: String = "a", next: (id: String, line: Int)? = nil) -> String {
        let nextTask = next.map {
            #","nextTask":{"id":"\#($0.id)","path":"\#(path)","line":\#($0.line),"text":"\#(text)","done":false}"#
        } ?? ""
        return #"{"id":"\#(id)","path":"\#(path)","line":\#(line),"done":\#(done),"text":"\#(text)","commit":null,"#
            + #""version":"\#(String(repeating: "e", count: 64))"\#(nextTask)}"#
    }

    /// The iPhone's side of one completion: the real notes client against a server answer, then the bridge's reply,
    /// which the Watch's connection throws when it names a task failure.
    @MainActor
    private func phone(_ request: WatchRequest, status: Int, body: String) async throws -> WatchReply {
        let client = try JarvisClient(
            configuration: JarvisClientConfiguration(baseURL: URL(string: "https://api.example.invalid/api")!),
            transport: TaskDoneTransport(response: HTTPResponse(statusCode: status, body: Data(body.utf8))),
            tokenStore: TaskDoneTokenStore(), accessTokenProvider: TaskDoneTokenProvider())
        do {
            let write = try await JarvisNotesClient(client: client)
                .setTaskDone(try XCTUnwrap(request.completionWatchTask), done: true)
            return WatchReply(id: request.id, data: try WatchCodec.encode(write))
        } catch {
            throw WatchTaskMutationFailure.completion(error)
        }
    }

    /// The Watch app's pass over the queue.
    @MainActor
    private func flush(
        _ queue: WatchTaskDoneQueue,
        send: @MainActor (WatchRequest, _ leaving: @escaping @MainActor () throws -> Void) async throws -> WatchReply
    ) async throws {
        for entry in queue.entries() where entry.isPending {
            if let next = await queue.deliver(entry, send: send) { try queue.save(next) } else { queue.remove(entry.id) }
        }
    }

    private func temporaryQueue() -> WatchTaskDoneQueue {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        addTeardownBlock { try? FileManager.default.removeItem(at: directory) }
        return WatchTaskDoneQueue(directory: directory)
    }

    @MainActor
    func testATapWaitsWhileTheWatchIsOfflineAndThenLeavesOnce() async throws {
        let queue = temporaryQueue()
        let first = try queue.enqueue(task("a"))
        XCTAssertEqual(try queue.enqueue(task("a")).requestID, first.requestID)
        XCTAssertTrue(try first.request().isValid)

        try await flush(queue) { _, _ in throw WatchFailure.unavailable }
        XCTAssertEqual(queue.entry(first.id), first)
        let card = WatchNextTaskCard(tasks: [task("a"), task("b")], queue: queue.entries())
        XCTAssertEqual(card.task?.id, task("b").id)
        XCTAssertEqual(card.pending, 1)
        XCTAssertEqual(WatchNextTaskCard(tasks: [task("a")], queue: queue.entries()).status, .waiting(.queued))
        XCTAssertEqual(WatchNextTaskCard(tasks: nil, queue: []).status, .unknown)
        XCTAssertEqual(WatchNextTaskCard(tasks: [], queue: []).status, .nothing)

        var sent: [UUID] = []
        try await flush(queue) { request, leaving in
            try leaving()
            XCTAssertEqual(queue.entry(first.id)?.state, .uncertain, "Recorded as sent before it leaves")
            sent.append(request.id)
            return try await self.phone(request, status: 200, body: self.saved(id: first.id, line: 1))
        }
        XCTAssertEqual(sent, [first.requestID])
        XCTAssertEqual(queue.entries(), [])
    }

    /// The server applies the tick, the reply is lost, and an identical line moves into its place: the same request
    /// would tick that one too, so it never leaves again.
    @MainActor
    func testALostReplyIsUnconfirmedAndNeverSentAgain() async throws {
        let queue = temporaryQueue()
        let tapped = try queue.enqueue(task("a"))
        var sends = 0
        let lost: @MainActor (WatchRequest, @escaping @MainActor () throws -> Void) async throws -> WatchReply = { _, leaving in
            try leaving()
            sends += 1
            throw WatchFailure.unavailable
        }
        try await flush(queue, send: lost)
        try await flush(queue, send: lost)
        XCTAssertEqual(queue.entry(tapped.id)?.state, .unconfirmed)
        // A card drawn before the answer cannot start it again.
        XCTAssertEqual(try queue.enqueue(task("a")).requestID, tapped.requestID)
        try await flush(queue, send: lost)
        XCTAssertEqual(sends, 1)

        let card = WatchNextTaskCard(tasks: [task("b")], queue: queue.entries())
        XCTAssertEqual(card.status, .unconfirmed)
        XCTAssertEqual(card.task?.id, tapped.id)
        XCTAssertEqual(card.pending, 0)
        queue.remove(tapped.id)
        XCTAssertNotEqual(try queue.enqueue(task("a")).requestID, tapped.requestID)

        // The app was closed between the send and its answer.
        var cut = tapped
        cut.state = .uncertain
        try queue.save(cut)
        try await flush(queue, send: lost)
        XCTAssertEqual(queue.entry(tapped.id)?.state, .unconfirmed)
        XCTAssertEqual(sends, 1)
    }

    @MainActor
    func testAServerRefusalIsFinalAndAnyOtherFailureIsUnconfirmed() async throws {
        let cases: [(Int, String, WatchTaskDoneEntry.State)] = [
            (400, #"{"error":"Unsupported repeat pattern. Nothing was changed."}"#, .failed),
            (403, #"{"error":"Owner only."}"#, .failed),
            // Refused, but the task may have been ticked elsewhere, so it is not called undone.
            (409, #"{"error":"This task changed in the vault. Refresh the list."}"#, .unconfirmed),
            (500, "{}", .unconfirmed),
            (503, #"{"error":"The task save outcome is unknown."}"#, .unconfirmed),
        ]
        for (status, body, expected) in cases {
            let queue = temporaryQueue()
            let tapped = try queue.enqueue(task("a"))
            var sends = 0
            for _ in 0..<2 {
                try await flush(queue) { request, leaving in
                    try leaving()
                    sends += 1
                    return try await self.phone(request, status: status, body: body)
                }
            }
            XCTAssertEqual(queue.entry(tapped.id)?.state, expected, "HTTP \(status)")
            XCTAssertEqual(sends, 1, "HTTP \(status)")
        }
        // A request the Watch cannot build or send at all is not retried either.
        let queued = WatchTaskDoneEntry(task: task("a"), tappedAt: Date())
        let outcome = WatchTaskDoneResult.classify(.failure(WatchFailure.invalidRequest), task: queued.task)
        XCTAssertEqual(queued.after(outcome)?.state, .failed)
    }

    /// The server writes a repeating task's completed line one below the tapped one, under its next occurrence, which
    /// takes the tapped id. Nothing else one line below confirms the tick.
    @MainActor
    func testOnlyTheRepeatingTasksOwnCompletedLineConfirmsTheTick() async throws {
        let tapped = task("a"), other = task("b").id
        let request = try WatchTaskDoneEntry(task: tapped, tappedAt: Date()).request()
        func result(_ body: String) async throws -> WatchTaskDoneResult {
            WatchTaskDoneResult.classify(.success(try await phone(request, status: 200, body: body)), task: tapped)
        }
        let repeated = try await result(saved(id: other, line: 2, next: (tapped.id, 1)))
        XCTAssertEqual(repeated, .confirmed)
        for wrong in [saved(id: other, line: 2), saved(id: other, line: 2, text: "b", next: (tapped.id, 1)),
                      saved(id: other, line: 2, next: (task("c").id, 1)), saved(id: other, line: 1),
                      saved(id: other, line: 3, next: (tapped.id, 1)),
                      saved(id: other, line: 2, done: false, next: (tapped.id, 1)),
                      saved(id: other, line: 2, path: "Work/Work tasks.md", next: (tapped.id, 1))] {
            let outcome = try await result(wrong)
            XCTAssertEqual(outcome, .uncertain, wrong)
        }
    }

    private func briefing(_ ids: [String], read: Date) -> JarvisWidgetSnapshot.Section<JarvisHomeBriefingWidgetData> {
        .init(status: .ok, value: .init(generatedAt: read, state: .ready, entries: ids.map {
            .init(id: $0, revision: "1", headline: $0, highlights: [], expiresAt: read.addingTimeInterval(86_400))
        }, account: "owner"))
    }

    func testRotationStartsAgainOnANewOrderAndNextFollowsTheShownMessage() throws {
        let now = date("2026-03-09T11:00:00Z")
        let started = try XCTUnwrap(JarvisBriefingRotation.current(nil, liveIDs: ["a", "b", "c"], now: now))
        XCTAssertEqual(started.shownID(at: now.addingTimeInterval(900), liveIDs: ["a", "b", "c"]), "b")
        XCTAssertEqual(JarvisBriefingRotation.current(started, liveIDs: ["a", "c"], now: now), started)
        XCTAssertEqual(JarvisBriefingRotation.current(started, liveIDs: ["c", "a", "b"], now: now)?.anchorID, "c")
        XCTAssertEqual(JarvisBriefingRotation.next(after: "c", liveIDs: ["a", "b", "c"], now: now)?.anchorID, "a")
        XCTAssertEqual(JarvisBriefingRotation.next(after: "gone", liveIDs: ["a", "b"], now: now)?.anchorID, "a")
    }

    func testRotationSlidesExpireAndTurnUnavailableWithTheCopy() {
        let read = date("2026-03-09T11:00:00Z")
        var rotation: JarvisBriefingRotation?
        let slides = JarvisBriefingSlide.timeline(section: briefing(["a", "b"], read: read), rotation: &rotation, now: read)
        XCTAssertEqual(rotation?.anchorID, "a")
        guard case .message(let shown, let position, let count) = slides[1].content else { return XCTFail("no message") }
        XCTAssertEqual([shown.id, "\(position)", "\(count)"], ["b", "2", "2"])
        let old = read.addingTimeInterval(JarvisBriefingSlide.maximumAge)
        XCTAssertEqual(JarvisBriefingSlide.at(old, section: briefing(["a"], read: read), rotation: nil).content, .unavailable)
    }

    func testSessionCardListsLiveMessagesInServerOrder() {
        let read = date("2026-03-09T11:00:00Z")
        let copy = WatchHomeBriefing(section: briefing(["b", "a"], read: read), sentAt: read)
        XCTAssertEqual(copy.messages(at: read).map(\.ref.id), ["b", "a"])
        XCTAssertTrue(copy.messages(at: read.addingTimeInterval(86_400)).isEmpty)
    }

    func testTheEyeFollowsExactlyTheRevisionDrawn() {
        let read = date("2026-03-09T11:00:00Z")
        var copy = WatchHomeBriefing(section: briefing(["a", "b"], read: read), sentAt: read)
        let a = copy.messages(at: read)[0], b = copy.messages(at: read)[1]
        XCTAssertEqual(b.seenState(sent: []), .unmarked)
        XCTAssertEqual(b.seenState(sent: [b.ref]), .waiting)
        XCTAssertEqual(a.seenState(sent: [b.ref]), .unmarked)
        // A mark on an older revision does not carry over to the one now drawn.
        XCTAssertEqual(b.seenState(sent: [.init(id: "b", revision: "0")]), .unmarked)
        copy.bodies = [.init(id: "b", revision: "1", text: "B", seen: true)]
        XCTAssertEqual(copy.messages(at: read)[1].seenState(sent: []), .seen)
        XCTAssertEqual(copy.messages(at: read)[0].seenState(sent: []), .unmarked)
    }

    func testFaceLinksRoundTrip() {
        for link in WatchAppLink.allCases {
            XCTAssertEqual(WatchAppLink(url: link.url), link)
        }
        XCTAssertEqual(WatchAppLink(url: URL(string: "jarvis-watch://today")!), .today)
        XCTAssertNil(WatchAppLink(url: URL(string: "jarvis-watch://today?x=1")!))
        let ref = JarvisHomeBriefingRef(id: "a", revision: "2")
        XCTAssertEqual(WatchAppLink.messageRef(WatchAppLink.messageURL(ref)), ref)
    }
}

private struct TaskDoneTransport: HTTPTransport {
    let response: HTTPResponse

    func send(_ request: HTTPRequest) async throws -> HTTPResponse { response }
}

private struct TaskDoneTokenStore: TokenStore {
    func read() async throws -> String? { "session.fixture.token" }
    func write(_ token: String) async throws {}
    func delete() async throws {}
}

private struct TaskDoneTokenProvider: AccessTokenProvider {
    func currentToken(for request: HTTPRequest) async throws -> String { "entra.fixture.token" }
    func requestSignIn() async {}
}

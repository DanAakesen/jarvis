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

    private func task(_ digit: String, done: Bool = false, line: Int = 1, text: String? = nil) -> VaultTask {
        VaultTask(id: String(repeating: digit, count: 64), text: text ?? digit, done: done, dueDate: "2026-03-09",
                  dueTime: nil, dueAt: nil, priority: .normal, path: "Personal/Personal tasks.md", line: line,
                  heading: nil, version: String(repeating: "f", count: 64))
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

    /// The iPhone's side of one completion, as its bridge runs it, against one server answer.
    @MainActor
    private func phone(_ request: WatchRequest, status: Int = 200, body: String = "{}", online: Bool = true,
                       server: TaskDoneServer? = nil) async throws -> WatchReply {
        let transport = server ?? TaskDoneServer()
        await transport.answer(HTTPResponse(statusCode: status, body: Data(body.utf8)))
        let client = try JarvisClient(
            configuration: JarvisClientConfiguration(baseURL: URL(string: "https://api.example.invalid/api")!),
            transport: transport, tokenStore: TaskDoneTokenStore(), accessTokenProvider: TaskDoneTokenProvider())
        let write = try await JarvisWatchTasksClient(client: client)
            .complete(try XCTUnwrap(request.completionWatchTask), done: true, online: online)
        return WatchReply(id: request.id, data: try WatchCodec.encode(write))
    }

    private func temporaryQueue() -> WatchTaskDoneQueue {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        addTeardownBlock { try? FileManager.default.removeItem(at: directory) }
        return WatchTaskDoneQueue(directory: directory)
    }

    @MainActor
    func testATapWaitsWhileTheWatchOrTheIPhoneIsOfflineAndThenLeavesOnce() async throws {
        let queue = temporaryQueue()
        let first = try XCTUnwrap(queue.enqueue(task("a"), readAt: 0))
        XCTAssertEqual(try queue.enqueue(task("a"), readAt: 0)?.requestID, first.requestID)
        XCTAssertTrue(try first.request().isValid)

        await queue.flush { _, _ in throw WatchFailure.unavailable }
        XCTAssertEqual(queue.entry(first.id), first)
        let card = queue.card(preview: [task("a"), task("b")])
        XCTAssertEqual(card.task?.id, task("b").id)
        XCTAssertEqual(card.pending, 1)
        XCTAssertEqual(queue.card(preview: [task("a")]).status, .waiting(.queued))
        XCTAssertEqual(WatchNextTaskCard(tasks: nil, queue: []).status, .unknown)
        XCTAssertEqual(WatchNextTaskCard(tasks: [], queue: []).status, .nothing)

        let second = try XCTUnwrap(queue.enqueue(task("b", line: 2), readAt: 0))
        let server = TaskDoneServer()
        var handed: [UUID] = []
        await queue.flush { request, leaving in
            try leaving()
            handed.append(request.id)
            return try await self.phone(request, online: false, server: server)
        }
        let received = await server.received
        XCTAssertEqual(received, 0, "An offline iPhone sends nothing")
        XCTAssertEqual(handed, [first.requestID], "The next one waits for the iPhone too")
        XCTAssertEqual(queue.entry(first.id), first)
        XCTAssertEqual(queue.revision, 0)

        handed = []
        let resumed: WatchTaskDoneQueue.Send = { request, leaving in
            try leaving()
            let id = try XCTUnwrap(request.itemID)
            XCTAssertEqual(queue.entry(id)?.state, .uncertain, "Recorded as sent before it leaves")
            handed.append(request.id)
            let line = try XCTUnwrap(request.completionWatchTask).line
            return try await self.phone(request, body: self.saved(id: id, line: line), server: server)
        }
        await queue.flush(send: resumed)
        await queue.flush(send: resumed)
        XCTAssertEqual(handed, [first.requestID, second.requestID])
        XCTAssertEqual(queue.entries(), [])
        XCTAssertNil(try queue.enqueue(task("a"), readAt: 0), "The row was read before the send")
    }

    /// The server applies the tick, the reply is lost, and an identical line moves into its place: a replay, or another
    /// tap on a row read before, would tick that one too.
    @MainActor
    func testALostReplyIsUnconfirmedAndNoRowReadBeforeItIsSent() async throws {
        let queue = temporaryQueue()
        let twin = task("c", line: 2, text: "a")
        let tapped = try XCTUnwrap(queue.enqueue(task("a"), readAt: 0))
        var sends = 0
        let lost: WatchTaskDoneQueue.Send = { _, leaving in
            try leaving()
            sends += 1
            throw WatchFailure.unavailable
        }
        await queue.flush(send: lost)
        XCTAssertEqual(queue.entry(tapped.id)?.state, .unconfirmed)
        XCTAssertNil(try queue.enqueue(task("a"), readAt: 0))
        XCTAssertNil(try queue.enqueue(twin, readAt: 0))
        await queue.flush(send: lost)
        XCTAssertEqual(sends, 1)

        XCTAssertEqual(queue.card(preview: [twin]).status, .unconfirmed)
        queue.dismiss(tapped.id)
        // The preview on the Watch still shows the list from before: nothing is offered from it.
        XCTAssertEqual(queue.card(preview: [task("a"), twin]).status, .unknown)
        // A read asked for before the send was settled arrives late.
        queue.previewRead(at: 0)
        XCTAssertTrue(queue.previewIsStale)
        queue.previewRead(at: queue.revision)
        let fresh = queue.card(preview: [task("a")])
        XCTAssertEqual(fresh.status, .ready)
        let again = try XCTUnwrap(queue.enqueue(task("a"), readAt: fresh.revision))
        XCTAssertNotEqual(again.requestID, tapped.requestID)

        // The app was closed between the send and its answer.
        var cut = again
        cut.state = .uncertain
        try queue.save(cut)
        await queue.flush(send: lost)
        XCTAssertEqual(queue.entry(tapped.id)?.state, .unconfirmed)
        XCTAssertEqual(sends, 1)
        // Seen nowhere yet, a new tap on a fresh row still replaces it.
        XCTAssertNotEqual(try queue.enqueue(task("a"), readAt: queue.revision)?.requestID, again.requestID)
        queue.dismiss(tapped.id)
        XCTAssertEqual(queue.entry(tapped.id)?.state, .queued, "A waiting tap is never dismissed")
    }

    @MainActor
    func testServerAnswersSayWhatHappenedAndNothingIsSentTwice() async throws {
        let cases: [(Int, String, WatchTaskDoneEntry.State, WatchNextTaskCard.Status)] = [
            (400, #"{"error":"Unsupported repeat pattern. Nothing was changed."}"#, .failed, .failed),
            (403, #"{"error":"Owner only."}"#, .failed, .failed),
            (429, "{}", .failed, .failed),
            (409, #"{"error":"This task changed in the vault. Refresh the list."}"#, .changed, .changed),
            (500, "{}", .unconfirmed, .unconfirmed),
            (503, #"{"error":"The task save outcome is unknown."}"#, .unconfirmed, .unconfirmed),
        ]
        for (status, body, state, shown) in cases {
            let queue = temporaryQueue()
            let server = TaskDoneServer()
            let tapped = try XCTUnwrap(queue.enqueue(task("a"), readAt: 0))
            for _ in 0..<2 {
                await queue.flush { request, leaving in
                    try leaving()
                    return try await self.phone(request, status: status, body: body, server: server)
                }
            }
            let received = await server.received
            XCTAssertEqual(received, 1, "HTTP \(status)")
            XCTAssertEqual(queue.entry(tapped.id)?.state, state, "HTTP \(status)")
            XCTAssertEqual(queue.card(preview: nil).status, shown, "HTTP \(status)")
            XCTAssertEqual(queue.revision, 1, "HTTP \(status)")
        }
        // A request the Watch cannot build or send at all is not retried either.
        let queued = WatchTaskDoneEntry(task: task("a"), tappedAt: Date())
        let outcome = WatchTaskDoneResult.classify(.failure(WatchFailure.invalidRequest), task: queued.task)
        XCTAssertEqual(queued.after(outcome).state, .failed)
    }

    @MainActor
    func testATapMadeDuringASendGoesOutOnceAndASignOutWritesNothingBack() async throws {
        let queue = temporaryQueue()
        _ = try queue.enqueue(task("a"), readAt: 0)
        var sent: [String] = []
        await queue.flush { request, leaving in
            try leaving()
            let id = try XCTUnwrap(request.itemID)
            sent.append(id)
            if sent.count == 1 { _ = try queue.enqueue(self.task("b", line: 2), readAt: 0) }
            return try await self.phone(request, body: self.saved(id: id, line: sent.count))
        }
        XCTAssertEqual(sent, [task("a").id, task("b").id])
        XCTAssertEqual(queue.entries(), [])

        _ = try queue.enqueue(task("a"), readAt: queue.revision)
        var signedIn = true
        var settled = 0
        await queue.flush(isCurrent: { signedIn }, send: { request, leaving in
            try leaving()
            signedIn = false
            queue.clear()
            throw WatchFailure.signInRequired
        }, settled: { _ in settled += 1 })
        XCTAssertEqual(queue.entries(), [])
        XCTAssertEqual(queue.revision, 0)
        XCTAssertEqual(settled, 0)
    }

    /// The server writes a repeating task's completed line one below the tapped one, under its next occurrence, which
    /// takes the tapped id. Nothing else one line below confirms the tick, and the old row never ticks that occurrence.
    @MainActor
    func testOnlyTheRepeatingTasksOwnCompletedLineConfirmsTheTick() async throws {
        let tapped = task("a"), other = task("b").id
        let queue = temporaryQueue()
        _ = try queue.enqueue(tapped, readAt: 0)
        var states: [WatchTaskDoneEntry.State] = []
        await queue.flush(send: { request, leaving in
            try leaving()
            return try await self.phone(request, body: self.saved(id: other, line: 2, next: (tapped.id, 1)))
        }, settled: { states.append($0.state) })
        XCTAssertEqual(states, [.confirmed])
        XCTAssertNil(try queue.enqueue(tapped, readAt: 0))
        XCTAssertNotNil(try queue.enqueue(tapped, readAt: queue.revision))

        let request = try WatchTaskDoneEntry(task: tapped, tappedAt: Date()).request()
        for wrong in [saved(id: other, line: 2), saved(id: other, line: 2, text: "b", next: (tapped.id, 1)),
                      saved(id: other, line: 2, next: (task("c").id, 1)), saved(id: other, line: 1),
                      saved(id: other, line: 3, next: (tapped.id, 1)),
                      saved(id: other, line: 2, done: false, next: (tapped.id, 1)),
                      saved(id: other, line: 2, path: "Work/Work tasks.md", next: (tapped.id, 1))] {
            let reply = try await phone(request, body: wrong)
            XCTAssertEqual(WatchTaskDoneResult.classify(.success(reply), task: tapped), .uncertain, wrong)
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

    func testTheEyeFollowsExactlyTheSignInAndRevisionDrawn() {
        let read = date("2026-03-09T11:00:00Z")
        var copy = WatchHomeBriefing(section: briefing(["a", "b"], read: read), sentAt: read)
        let a = copy.messages(at: read)[0], b = copy.messages(at: read)[1]
        let press = JarvisHomeSeenReceipt(account: "one", ref: b.ref)
        var marks = WatchSeenMarks()
        XCTAssertEqual(marks.state(of: b, receipt: press), .unmarked)
        marks.press(press)
        XCTAssertEqual(marks.state(of: b, receipt: press), .waiting)
        XCTAssertEqual(marks.state(of: a, receipt: .init(account: "one", ref: a.ref)), .unmarked)
        // A mark on an older revision or another sign-in does not carry over to the one now drawn.
        XCTAssertEqual(marks.state(of: b, receipt: .init(account: "one", ref: .init(id: "b", revision: "0"))), .unmarked)
        XCTAssertEqual(marks.state(of: b, receipt: .init(account: "two", ref: b.ref)), .unmarked)

        // Given up: offered again, also on a Watch that was closed since the press, and a new press waits again.
        marks.notRecorded(press)
        XCTAssertEqual(marks.state(of: b, receipt: press), .failed)
        var reopened = WatchSeenMarks()
        reopened.notRecorded(press)
        XCTAssertEqual(reopened.state(of: b, receipt: press), .failed)
        marks.press(press)
        XCTAssertEqual(marks.state(of: b, receipt: press), .waiting)

        marks.notRecorded(press)
        copy.bodies = [.init(id: "b", revision: "1", text: "B", seen: true)]
        XCTAssertEqual(marks.state(of: copy.messages(at: read)[1], receipt: press), .seen, "confirmed wins")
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

private actor TaskDoneServer: HTTPTransport {
    private(set) var received = 0
    private var response = HTTPResponse(statusCode: 500)

    func answer(_ response: HTTPResponse) { self.response = response }

    func send(_ request: HTTPRequest) async throws -> HTTPResponse {
        received += 1
        return response
    }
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

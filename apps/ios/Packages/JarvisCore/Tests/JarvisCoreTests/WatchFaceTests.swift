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
                  dueAt: nil, priority: .normal, path: "Personal/Personal tasks.md", line: 1, heading: nil, version: "1")
    }

    /// The reply the iPhone sends on for a tick the server answered with 200.
    private func written(id: String, line: Int, done: Bool = true, path: String = "Personal/Personal tasks.md") -> WatchReply {
        let json = #"{"id":"\#(id)","path":"\#(path)","line":\#(line),"done":\#(done),"version":"2"}"#
        return WatchReply(id: UUID(), data: Data(json.utf8))
    }

    /// The reply the iPhone sends on when the server answers 409: the tapped line is not what Dan saw.
    private var conflict: WatchReply {
        WatchReply(id: UUID(), taskError: .init(code: "task_conflict", message: "This task changed.",
                                                retryable: false, outcomeUnknown: false))
    }

    func testSmartStackDoneKeepsOneRequestAndIsNeverShownDoneUnconfirmed() throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let queue = WatchTaskDoneQueue(directory: directory)
        let first = try queue.enqueue(task("a"))
        XCTAssertEqual(try queue.enqueue(task("a")).requestID, first.requestID)
        XCTAssertEqual(try first.request().id, first.requestID)

        let uncertain = try XCTUnwrap(first.after(WatchTaskDoneResult.classify(.failure(WatchFailure.unavailable), task: task("a"))))
        XCTAssertEqual(uncertain.state, .uncertain)
        XCTAssertTrue(uncertain.isPending)
        XCTAssertNil(first.after(.confirmed))

        let card = WatchNextTaskCard(tasks: [task("a"), task("b")], queue: [uncertain])
        XCTAssertEqual(card.task?.id, task("b").id)
        XCTAssertEqual(card.pending, 1)
        XCTAssertEqual(WatchNextTaskCard(tasks: [task("a")], queue: [uncertain]).status, .waiting(.uncertain))
        XCTAssertEqual(WatchNextTaskCard(tasks: nil, queue: []).status, .unknown)
        XCTAssertEqual(WatchNextTaskCard(tasks: [], queue: []).status, .nothing)
    }

    /// A lost reply, then the line has moved: the server answers 409 and the tapped id is gone from the open list,
    /// whether or not the first send completed the task. Nothing may read as done, and nothing more is sent.
    func testAConflictAfterALostReplyIsNeitherDoneNorSentAgain() throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let queue = WatchTaskDoneQueue(directory: directory)
        var sent = try queue.enqueue(task("a"))
        sent.state = .uncertain
        let outcome = WatchTaskDoneResult.classify(.success(conflict), task: sent.task)
        let stopped = try XCTUnwrap(sent.after(outcome))
        XCTAssertEqual(stopped.state, .unconfirmed)
        XCTAssertFalse(stopped.isPending)
        try queue.save(stopped)

        // The same task, moved down a line, has another id and is still open in the list.
        let card = WatchNextTaskCard(tasks: [task("b")], queue: queue.entries())
        XCTAssertEqual(card.status, .unconfirmed)
        XCTAssertEqual(card.task?.id, sent.id)
        XCTAssertEqual(card.pending, 0)
        // Only a new tap, on what Dan then sees, sends again.
        XCTAssertNotEqual(try queue.enqueue(task("a")).requestID, sent.requestID)
    }

    func testOnlyARequestThatNeverLeftTheIPhoneIsNotDone() throws {
        let queued = WatchTaskDoneEntry(task: task("a"), tappedAt: Date())
        let refused = WatchTaskDoneResult.classify(.failure(WatchFailure.invalidRequest), task: queued.task)
        XCTAssertEqual(queued.after(refused)?.state, .failed)
        var sent = queued
        sent.state = .uncertain
        XCTAssertEqual(sent.after(refused)?.state, .unconfirmed)
        // A first conflict may be a task already done elsewhere, so it is not called undone either.
        XCTAssertEqual(queued.after(.changed)?.state, .unconfirmed)
    }

    /// The server writes a repeating task's completed line one below the tapped one, under its next occurrence.
    func testARepeatingTasksCompletedLineConfirmsTheTick() {
        let tapped = task("a")
        func result(_ reply: WatchReply) -> WatchTaskDoneResult {
            WatchTaskDoneResult.classify(.success(reply), task: tapped)
        }
        XCTAssertEqual(result(written(id: tapped.id, line: 1)), .confirmed)
        XCTAssertEqual(result(written(id: task("b").id, line: 2)), .confirmed)
        for wrong in [written(id: task("b").id, line: 1), written(id: task("b").id, line: 3),
                      written(id: task("b").id, line: 2, done: false),
                      written(id: task("b").id, line: 2, path: "Work/Work tasks.md")] {
            XCTAssertEqual(result(wrong), .uncertain)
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

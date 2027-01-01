import XCTest
@testable import JarvisCore

@MainActor
final class JarvisBadgeTests: XCTestCase {
    private final class Icon {
        var totals: [Int] = []
    }

    private func store(_ defaults: UserDefaults, account: String = "one") -> (JarvisBadgeStore, Icon) {
        let icon = Icon()
        return (JarvisBadgeStore(account: account, defaults: defaults) { icon.totals.append($0) }, icon)
    }

    private func emptyDefaults() -> UserDefaults { UserDefaults(suiteName: "badges-\(UUID().uuidString)")! }

    /// 23:30 on 31 December in Copenhagen.
    private let lateEvening = Date(timeIntervalSince1970: 1_798_756_200)

    private func task(_ id: String, _ due: String?, done: Bool = false, scope: VaultTaskScope = .personal) -> VaultTask {
        VaultTask(id: id, text: id, done: done, dueDate: due, dueTime: nil, dueAt: nil, priority: .normal,
                  path: "Tasks.md", line: 1, heading: nil, version: "v", scope: scope)
    }

    private func list(_ tasks: [VaultTask], truncated: Bool = false) -> VaultTaskList {
        VaultTaskList(items: tasks, readAt: "2026-12-31T22:00:00Z", today: "2026-12-31",
                      total: tasks.count + (truncated ? 1 : 0), truncated: truncated)
    }

    /// Overdue work, due-today personal (listed twice), then tomorrow, done and undated work that never count.
    private var tasks: [VaultTask] {
        [task("late", "2026-12-30", scope: .work), task("today", "2026-12-31"), task("today", "2026-12-31"),
         task("tomorrow", "2027-01-01"), task("done", "2026-12-30", done: true), task("undated", nil, scope: .work)]
    }

    private func report(
        _ project: String, repo: String, needsDan: Int, awaitingTest: Int, testIssue: Int? = nil
    ) throws -> FactoryOverview {
        let item = testIssue.map { number in
            """
            {"issue":{"number":\(number),"url":"https://github.com/example/example/issues/\(number)","title":"T"},\
            "taskId":null,"worker":"CopilotLocal","priority":null,"area":null,"milestone":null,"phase":null,\
            "tone":"needs_dan","headline":"H","action":"Try it","steps":[],"pr":null,"rollout":null,\
            "updatedAt":"2026-12-31T12:00:00Z","evidenceAt":"2026-12-31T12:00:00Z","stale":false,"awaitingTest":true,\
            "test":{"revision":"r1","try":"Open it.","expect":"It works.","build":null}}
            """
        } ?? ""
        return try JSONDecoder().decode(FactoryOverview.self, from: Data("""
        {"project":{"id":"\(project)","repo":"\(repo)"},"generatedAt":"2026-12-31T12:00:00Z","reconciledAt":null,\
        "reason":"request","stale":false,"doneWindowHours":72,"counts":{"needsDan":\(needsDan),"working":0,"queued":0,\
        "done":0,"total":\(needsDan),"awaitingTest":\(awaitingTest)},"items":[\(item)],"truncated":true,"drift":[]}
        """.utf8))
    }

    private func project(_ id: String) throws -> FactoryProject {
        try JSONDecoder().decode(FactoryProject.self, from: Data("""
        {"id":"\(id)","name":"P\(id)","repo":"example/\(id)","default_branch":"main","default_agent":"codex",\
        "policy":"deliver_pr"}
        """.utf8))
    }

    private func read<Value>(_ value: Value?) -> JarvisResolved<Value> { JarvisResolved(value: value, error: nil) }

    private typealias Row = (id: Int, role: String, channel: String, text: String, interrupted: Bool)

    private func page(_ messages: [Row], older: Int? = nil) throws -> ChatHistoryPage {
        let rows = messages.map {
            """
            {"id":"\($0.id)","sessionId":"1","channel":"\($0.channel)","language":"en","role":"\($0.role)",\
            "text":"\($0.text)","model":null,"interrupted":\($0.interrupted),"at":"2027-01-01T07:00:00Z",\
            "toolCalls":[],"attachments":[]}
            """
        }.joined(separator: ",")
        let cursor = older.map { "\"\($0)\"" } ?? "null"
        return try JSONDecoder().decode(
            ChatHistoryPage.self, from: Data("{\"messages\":[\(rows)],\"nextCursor\":\(cursor)}".utf8))
    }

    private func reply(_ id: Int, _ text: String = "Done", channel: String = "chat", interrupted: Bool = false) -> Row {
        (id, "jarvis", channel, text, interrupted)
    }

    private func dan(_ id: Int, channel: String = "chat") -> Row { (id, "dan", channel, "Hi", false) }

    /// History as the phone reads it: the latest page, older ones by cursor, one message by ID, and the alerts still
    /// waiting. A missing older page is a failed read; a message it does not hold is not found.
    @MainActor
    private final class History {
        var latest: ChatHistoryPage?
        var older: [String: ChatHistoryPage] = [:]
        var stored: [String: ChatHistoryPage] = [:]
        var unreachable: Set<String> = []
        var waiting: [JarvisWaitingReply] = []
        var held: Gate?
        private(set) var asked: [String] = []

        init(_ latest: ChatHistoryPage? = nil) { self.latest = latest }

        var source: JarvisChatHistorySource {
            JarvisChatHistorySource(
                page: { _, before, sessionID in
                    let key = (sessionID == nil ? "" : "id:") + (before ?? "latest")
                    self.asked.append(key)
                    if let gate = self.held {
                        self.held = nil
                        await gate.wait()
                    }
                    if self.unreachable.contains(key) { return nil }
                    guard let before else { return self.latest }
                    if sessionID == nil { return self.older[before] }
                    return self.stored[before] ?? ChatHistoryPage(messages: [])
                },
                waitingAlerts: { self.waiting })
        }
    }

    private func target(_ id: Int) -> JarvisReplyNotificationTarget {
        JarvisReplyNotificationTarget(sessionID: "1", messageID: "\(id)")!
    }

    private func alert(_ id: Int, daysAgo: Double = 0) -> JarvisWaitingReply {
        JarvisWaitingReply(target(id), deliveredAt: Date(timeIntervalSinceNow: -daysAgo * 86_400))
    }

    private func observe(
        _ page: ChatHistoryPage, _ badges: JarvisBadgeStore, account: String = "one", history: History = History()
    ) async {
        await badges.observeChat(page, for: account, from: history.source)
    }

    /// Only a row Chat showed clears a reply. What Dan writes, from Home or another device, clears nothing, and the
    /// first read never counts years of History.
    func testAReplyStaysUnreadUntilItsRowWasOnScreenWhateverDanWritesMeanwhile() async throws {
        let defaults = emptyDefaults()
        let (badges, icon) = store(defaults)
        badges.set(\.mail, to: 1, for: "one")
        badges.set(\.messages, to: 2, for: "one")
        await observe(try page([dan(1), reply(2), reply(3)]), badges)
        XCTAssertEqual(badges.counts.chat, 0)

        // A reply, a heard Voice reply, a stopped one and an empty one; then Dan asks on Home and on another device.
        let later = try page([reply(4), reply(5, channel: "voice"), reply(6, interrupted: true), reply(7, " ")])
        await observe(later, badges)
        await observe(try page([reply(4), dan(8), reply(9), dan(10)]), badges)
        XCTAssertEqual(badges.counts.chat, 2)
        XCTAssertEqual(icon.totals.last, 5, "Chat beside Home messages and Mail")

        // Chat showed the newer one only; the one above the fold stays, also after a relaunch.
        badges.readChat(["9", "10"], for: "one")
        XCTAssertEqual(badges.counts.chat, 1)
        let (relaunched, _) = store(defaults)
        XCTAssertEqual(relaunched.counts.chat, 1)

        // The same count with another reply in it, then nothing new but a shown row: both survive a relaunch.
        relaunched.readChat(["4"], for: "one")
        await observe(try page([reply(11)]), relaunched)
        XCTAssertEqual(relaunched.counts.chat, 1)
        let (again, _) = store(defaults)
        again.readChat(["11", "12"], for: "one")
        let (last, _) = store(defaults)
        await observe(try page([reply(4), reply(9), reply(11), reply(12)]), last)
        XCTAssertEqual(last.counts.chat, 0, "a row shown before History listed it never counts")
        await observe(try page([dan(20)]), last)
        let (final, _) = store(defaults)
        await observe(try page([reply(19), reply(21)]), final)
        XCTAssertEqual(final.counts.chat, 1, "how far History was counted survives without a changed figure")
    }

    /// An alert names its reply before History is asked, so neither order of the warm-up and the push loses it. At the
    /// first read, alerts still waiting count too and older History does not.
    func testAPushRacingTheFirstReadIsNeverSwallowed() async throws {
        let history = try page([reply(40), reply(41), reply(42)])

        // The warm-up's read lands while the push's own read is still on its way.
        let (racing, _) = store(emptyDefaults())
        let push = History(history)
        let gate = Gate()
        push.held = gate
        let arrival = Task { await racing.chatArrived(target(42), from: push.source) }
        await gate.entered()
        await observe(history, racing)
        XCTAssertEqual(racing.counts.chat, 1)
        gate.open()
        await arrival.value
        XCTAssertEqual(racing.counts.chat, 1)

        // The warm-up finished before the push was handled.
        let (late, _) = store(emptyDefaults())
        await observe(history, late)
        XCTAssertEqual(late.counts.chat, 0)
        await late.chatArrived(target(42), from: History(history).source)
        XCTAssertEqual(late.counts.chat, 1)

        // Alerts that came while Jarvis was closed, none of them handled. An unknown ID counts nothing.
        let (cold, _) = store(emptyDefaults())
        let waiting = History()
        waiting.waiting = [alert(41), alert(42), alert(999)]
        await observe(history, cold, history: waiting)
        XCTAssertEqual(cold.counts.chat, 2)

        // The push's read failed and Jarvis was closed: the name is kept for the next first read.
        let defaults = emptyDefaults()
        let (offline, _) = store(defaults)
        await offline.chatArrived(target(42), from: History().source)
        XCTAssertNil(offline.counts.chat)
        let (next, _) = store(defaults)
        await observe(history, next)
        XCTAssertEqual(next.counts.chat, 1)
    }

    /// The background wake, the foreground alert, the tap and History name one reply: it counts once and is read once.
    func testOnePushedReplyCountsOnceHoweverItArrives() async throws {
        let (badges, _) = store(emptyDefaults())
        await observe(try page([reply(39)]), badges)
        let history = History(try page([reply(40), reply(41), reply(42)]))
        let gate = Gate()
        history.held = gate
        let wake = Task { await badges.chatArrived(target(42), from: history.source) }
        await gate.entered()
        let banner = Task { await badges.chatArrived(target(42), from: history.source) }
        await Task.yield()
        gate.open()
        await wake.value
        await banner.value
        await badges.chatArrived(target(42), from: history.source)
        await observe(history.latest!, badges)
        XCTAssertEqual(history.asked, ["latest"])
        XCTAssertEqual(badges.counts.chat, 3)

        badges.readChat(["40", "41", "42"], for: "one")
        await badges.chatArrived(target(42), from: history.source)
        await observe(history.latest!, badges)
        XCTAssertEqual(history.asked, ["latest"], "a reply already shown asks for nothing")
        XCTAssertEqual(badges.counts.chat, 0)
    }

    /// A gap longer than one read's bound is resumed where it stopped, also after a relaunch, and no page is read
    /// twice. A reply shown before the gap reached it is not counted by it.
    func testAGapLongerThanOneReadIsResumedWhereItStopped() async throws {
        let defaults = emptyDefaults()
        let (badges, _) = store(defaults)
        await observe(try page([reply(10)]), badges)
        let history = History()
        for cursor in stride(from: 1_000, through: 300, by: -100) {
            history.older["\(cursor)"] = try page([reply(cursor - 100)], older: cursor - 100)
        }
        history.older["200"] = try page([reply(10), reply(20)], older: 10)
        let latest = try page([reply(1_000)], older: 1_000)

        await observe(latest, badges, history: history)
        XCTAssertEqual(history.asked, ["1000", "900", "800", "700"])
        XCTAssertEqual(badges.counts.chat, 5)
        badges.readChat(["1000", "500"], for: "one")

        let (relaunched, _) = store(defaults)
        await observe(latest, relaunched, history: history)
        XCTAssertEqual(Array(history.asked.dropFirst(4)), ["600", "500", "400", "300"])
        await observe(latest, relaunched, history: history)
        await observe(latest, relaunched, history: history)
        XCTAssertEqual(history.asked.count, 9, "the gap closed and nothing is read again")
        XCTAssertEqual(relaunched.counts.chat, 8)
    }

    /// A failed page is asked again, replies that arrive meanwhile open a gap of their own, a late older answer
    /// changes nothing, and a reply shown on screen never returns.
    func testAnInterruptedGapResumesBesideNewArrivals() async throws {
        let (badges, _) = store(emptyDefaults())
        await observe(try page([reply(10)]), badges)
        let history = History()
        let first = try page([reply(300)], older: 300)
        await observe(first, badges, history: history)
        XCTAssertEqual(badges.counts.chat, 1)

        history.older["500"] = try page([reply(300), reply(400)], older: 300)
        history.older["300"] = try page([reply(200)], older: 200)
        history.older["200"] = try page([reply(10), reply(150)], older: 10)
        let second = try page([reply(500)], older: 500)
        await observe(second, badges, history: history)
        XCTAssertEqual(history.asked, ["300", "500", "300", "200"])
        XCTAssertEqual(badges.counts.chat, 5)

        badges.readChat(["150", "300", "500"], for: "one")
        await observe(first, badges, history: history)
        await observe(second, badges, history: history)
        XCTAssertEqual(history.asked.count, 4)
        XCTAssertEqual(badges.counts.chat, 2)
    }

    /// Alerts still waiting count however old and also beyond the first page, a few lookups per read, and bring no
    /// other old History. A lookup that cannot be read is tried again without holding up the others.
    func testOldWaitingAlertsAreConfirmedAFewPerReadAndNothingElseIsCounted() async throws {
        let defaults = emptyDefaults()
        let (badges, _) = store(defaults)
        let history = History()
        history.waiting = (1...12).map { alert($0, daysAgo: 30) } + [alert(99), alert(9_999, daysAgo: 400)]
        for id in 1...12 { history.stored["\(id + 1)"] = try page([reply(id)]) }
        history.unreachable = ["id:13"]
        let latest = try page([reply(50), reply(99), reply(100)], older: 50)

        await observe(latest, badges, history: history)
        XCTAssertEqual(history.asked.count, JarvisBadgeStore.chatLookups)
        XCTAssertEqual(badges.counts.chat, 9)

        let (relaunched, _) = store(defaults)
        await observe(latest, relaunched, history: history)
        XCTAssertEqual(relaunched.counts.chat, 12)
        history.unreachable = []
        await observe(latest, relaunched, history: history)
        XCTAssertEqual(relaunched.counts.chat, 13)
        await observe(latest, relaunched, history: history)
        XCTAssertEqual(history.asked.count, JarvisBadgeStore.chatLookups + 5)
    }

    /// An alert delivered before this sign-in counts nothing.
    func testOnlyAlertsFromThisSignInCount() async throws {
        let (badges, _) = store(emptyDefaults())
        badges.use(account: "two")
        let history = History()
        history.waiting = [alert(5, daysAgo: 0.001), alert(6, daysAgo: -0.001)]
        for id in [5, 6] { history.stored["\(id + 1)"] = try page([reply(id)]) }
        await observe(try page([reply(40)]), badges, account: "two", history: history)
        XCTAssertEqual(badges.counts.chat, 1)
        XCTAssertEqual(history.asked, ["id:7"])
    }

    /// An alert for a reply still inside a gap is confirmed by itself; a second alert, the gap and later alerts add
    /// nothing, and once the reply was shown none of them brings it back.
    func testADuplicateAlertForAReplyInAGapCountsOnceAndStaysShown() async throws {
        let (badges, _) = store(emptyDefaults())
        await observe(try page([reply(10)]), badges)
        let history = History(try page([reply(900)], older: 900))
        for cursor in stride(from: 900, through: 600, by: -100) {
            history.older["\(cursor)"] = try page([reply(cursor - 100)], older: cursor - 100)
        }
        history.older["500"] = try page([reply(10), reply(200)], older: 10)
        history.stored["201"] = try page([reply(200)])

        await badges.chatArrived(target(200), from: history.source)
        XCTAssertEqual(history.asked, ["latest", "900", "800", "700", "600", "id:201"])
        XCTAssertEqual(badges.counts.chat, 6)
        await badges.chatArrived(target(200), from: history.source)
        badges.readChat(["200"], for: "one")
        await badges.chatArrived(target(200), from: history.source)
        XCTAssertEqual(history.asked.count, 6)

        await observe(history.latest!, badges, history: history)
        await badges.chatArrived(target(200), from: history.source)
        await badges.chatArrived(target(800), from: history.source)
        XCTAssertEqual(history.asked.count, 7)
        XCTAssertEqual(badges.counts.chat, 5)
    }

    /// Only History read with this sign-in counts a pushed reply, and nothing crosses a sign-out.
    func testAnUnconfirmedOrStaleReplyIsNotCountedAndSignOutClearsChat() async throws {
        let (badges, icon) = store(emptyDefaults())
        await observe(try page([reply(1)]), badges)

        // Signed out or offline: no History. Another account's ID: not in this History.
        await badges.chatArrived(target(5), from: History().source)
        await badges.chatArrived(target(6), from: History(try page([reply(1)])).source)
        XCTAssertEqual(badges.counts.chat, 0)

        // The History answers after Dan signed out.
        let history = History(try page([reply(1), reply(7)]))
        let gate = Gate()
        history.held = gate
        let arrival = Task { await badges.chatArrived(target(7), from: history.source) }
        await gate.entered()
        badges.use(account: "two")
        gate.open()
        await arrival.value
        XCTAssertNil(badges.counts.chat)
        XCTAssertEqual(icon.totals.last, 0)
        badges.readChat(["7"], for: "one")
        await observe(history.latest!, badges)
        XCTAssertNil(badges.counts.chat)

        await observe(history.latest!, badges, account: "two")
        await observe(try page([reply(7), reply(8)]), badges, account: "two")
        XCTAssertEqual(badges.counts.chat, 1)
        badges.use(account: "three")
        XCTAssertNil(badges.counts.chat)
        XCTAssertEqual(icon.totals.last, 0)
        await observe(try page([reply(8)]), badges, account: "three")
        XCTAssertEqual(badges.counts.chat, 0, "the sign-in before named and saw nothing here")
    }

    /// Replies that cannot be read now never hold up the ones behind them: each read goes on from the last one asked,
    /// also after a relaunch, within its limits, and only an answer drops one.
    func testRepliesThatCannotBeReadDoNotHoldUpTheRest() async throws {
        let defaults = emptyDefaults()
        let (badges, _) = store(defaults)
        badges.set(\.mail, to: 2, for: "one")
        let history = History()
        history.waiting = (1...25).map { alert($0) }
        for id in 1...25 { history.stored["\(id + 1)"] = try page([reply(id)]) }
        // 12 is gone: its page holds an older reply only. The three newest cannot be read for now.
        history.stored["13"] = try page([reply(11)])
        history.unreachable = ["id:26", "id:25", "id:24"]
        let latest = try page([reply(50)], older: 50)

        await observe(latest, badges, history: history)
        XCTAssertEqual(history.asked, ["id:26", "id:25", "id:24"])
        XCTAssertEqual(badges.counts.chat, 0)

        let (second, _) = store(defaults)
        await observe(latest, second, history: history)
        XCTAssertEqual(history.asked.count, 3 + JarvisBadgeStore.chatLookups)
        XCTAssertEqual(second.counts.chat, 10)
        second.readChat(["22"], for: "one")
        await second.chatArrived(target(22), from: history.source)

        let (third, _) = store(defaults)
        await observe(latest, third, history: history)
        XCTAssertEqual(history.asked.count, 3 + 2 * JarvisBadgeStore.chatLookups)
        XCTAssertEqual(third.counts.chat, 18, "12 is not there, and the shown 22 stays shown")
        await observe(latest, third, history: history)
        XCTAssertEqual(history.asked.count, 28)
        XCTAssertEqual(third.counts.chat, 20)

        history.unreachable = []
        await observe(latest, third, history: history)
        await observe(latest, third, history: history)
        XCTAssertEqual(history.asked.count, 31, "each was asked again once it could be, and no answered one")
        XCTAssertEqual(third.counts, JarvisBadgeCounts(mail: 2, chat: 23))

        third.use(account: "two")
        await observe(latest, third, account: "two", history: history)
        XCTAssertEqual(history.asked.count, 31)
        XCTAssertEqual(third.counts.chat, 0)
    }

    /// A gap page that cannot be read waits behind the other gaps, which go on within the same page limit.
    func testAGapPageThatCannotBeReadDoesNotHoldUpOlderGaps() async throws {
        let defaults = emptyDefaults()
        let (badges, _) = store(defaults)
        await observe(try page([reply(10)]), badges)
        let history = History()
        history.unreachable = ["100", "200", "300", "400", "500"]
        for newest in [100, 200, 300, 400] {
            await observe(try page([reply(newest)], older: newest), badges, history: history)
        }
        let latest = try page([reply(500)], older: 500)
        var before = history.asked.count
        await observe(latest, badges, history: history)
        XCTAssertEqual(history.asked.count - before, JarvisBadgeStore.chatCatchUpPages)

        // Only the oldest gap's page can be read again.
        history.unreachable.remove("100")
        history.older["100"] = try page([reply(10), reply(50)], older: 10)
        before = history.asked.count
        let (relaunched, _) = store(defaults)
        await observe(latest, relaunched, history: history)
        XCTAssertEqual(history.asked.count - before, JarvisBadgeStore.chatCatchUpPages)
        XCTAssertEqual(relaunched.counts.chat, 6)
    }

    private static let savedAccount = "6B1F0F7C-7D55-4C57-9C43-0E2C1B1A5A01"

    /// Build 459's own saved bytes (68f006f6e): reply 101 unread, 102 shown, 80 named by an alert that History has
    /// not answered, beside the other figures. The update keeps all of it, across a restart, for this sign-in only.
    func testTheUpdateFromBuild459KeepsWhatItKnew() async throws {
        let saved = Data("""
        {"counts":{"factory":5,"mail":3,"chat":1,"tasks":4,"messages":2},\
        "chat":{"countedThrough":102,"named":[80],"seen":[102],"unread":[101]},\
        "account":"\(Self.savedAccount)","mailbox":"owner@example.com"}
        """.utf8)
        let defaults = emptyDefaults()
        defaults.set(saved, forKey: JarvisBadgeStore.key)
        let history = History()
        history.older["81"] = try page([reply(80)])
        // 459 dropped alerts older than a day; 70 still waits, and so does the shown 102.
        history.waiting = [alert(70, daysAgo: 3), alert(102)]
        history.stored["71"] = try page([reply(70)])
        let latest = try page([reply(101), reply(102), reply(103)], older: 101)

        let (other, _) = store(defaults, account: "other")
        XCTAssertEqual(other.counts, JarvisBadgeCounts())
        await observe(latest, other, account: "other")
        XCTAssertEqual(other.counts.chat, 0, "another sign-in gets nothing of it")

        defaults.set(saved, forKey: JarvisBadgeStore.key)
        let (badges, icon) = store(defaults, account: Self.savedAccount)
        XCTAssertEqual(badges.counts, JarvisBadgeCounts(messages: 2, mail: 3, tasks: 4, factory: 5, chat: 1))
        XCTAssertEqual(badges.mailbox, "owner@example.com")
        XCTAssertEqual(icon.totals, [15])
        await observe(latest, badges, account: Self.savedAccount, history: history)
        XCTAssertEqual(badges.counts.chat, 4, "101 without its alert, 103, the pending 80 and the waiting 70")
        XCTAssertEqual(icon.totals.last, 18)

        let (restarted, _) = store(defaults, account: Self.savedAccount)
        XCTAssertEqual(restarted.counts.chat, 4)
        restarted.readChat(["70", "80", "101", "103"], for: Self.savedAccount)
        await restarted.chatArrived(target(102), from: history.source)
        await observe(latest, restarted, account: Self.savedAccount, history: history)
        XCTAssertEqual(restarted.counts.chat, 0, "a shown reply never returns, and old alerts are asked once")
        XCTAssertEqual(history.asked, ["81", "id:71"])
    }

    /// Build 457's own saved bytes hold no Chat state at all: the other figures stay, and nothing is claimed as read
    /// or unread beyond the alerts still waiting.
    func testTheColdUpdateFromBuild457KeepsTheOtherFigures() async throws {
        let defaults = emptyDefaults()
        defaults.set(Data("""
        {"account":"\(Self.savedAccount)","counts":{"factory":5,"tasks":4,"mail":3,"messages":2},\
        "mailbox":"owner@example.com"}
        """.utf8), forKey: JarvisBadgeStore.key)
        let (badges, icon) = store(defaults, account: Self.savedAccount)
        XCTAssertEqual(badges.counts, JarvisBadgeCounts(messages: 2, mail: 3, tasks: 4, factory: 5))
        XCTAssertEqual(icon.totals, [14])
        let history = History()
        history.waiting = [alert(80, daysAgo: 9)]
        history.stored["81"] = try page([reply(80)])
        await observe(try page([reply(101), reply(102)]), badges, account: Self.savedAccount, history: history)
        XCTAssertEqual(icon.totals.last, 15)
        let (restarted, _) = store(defaults, account: Self.savedAccount)
        XCTAssertEqual(restarted.counts, JarvisBadgeCounts(messages: 2, mail: 3, tasks: 4, factory: 5, chat: 1))
        XCTAssertEqual(restarted.mailbox, "owner@example.com")
    }

    /// Only a row far enough into the room between header and composer is one Dan can see.
    func testAReplyCountsAsShownOnlyWhenEnoughOfItIsInTheRoom() {
        let rows = ChatShownRows()
        for id in ["tall", "short", "below"] { rows.appeared(id) }
        rows.placed("tall", -500...100)
        rows.placed("short", 770...830)
        rows.placed("below", 900...960)
        XCTAssertEqual(rows.ids, [], "nothing shows before the room is known")

        rows.scrolled(top: 0, bottom: 800)
        XCTAssertEqual(rows.ids, [], "the last 100 points of a long reply and half a short one are not enough")
        rows.scrolled(top: -90, bottom: 815)
        XCTAssertEqual(rows.ids, ["tall", "short"])
        rows.disappeared("short")
        XCTAssertEqual(rows.ids, ["tall"])
        rows.scrolled(top: 200, bottom: 1_000)
        XCTAssertEqual(rows.ids, ["below"])
        rows.disappeared("below")
        XCTAssertEqual(rows.ids, [])
        rows.appeared("below")
        XCTAssertEqual(rows.ids, ["below"], "a row that returns unmoved keeps its place")
        rows.appeared("empty")
        rows.placed("empty", 400...400)
        XCTAssertEqual(rows.ids, ["below", "empty"], "a reply with nothing to draw never stays counted")
    }

    /// Writes never overtake each other, and one iPhone refused is written again once it allows the badge.
    func testTheIconWriterKeepsTheNewestFigureAndWritesARefusedOneAgain() async {
        let phone = Phone()
        let gate = Gate()
        let icon = JarvisBadgeIcon { total in
            if phone.holds == total {
                phone.holds = nil
                await gate.wait()
            }
            guard phone.allowsBadges else { return false }
            phone.written.append(total)
            return true
        }
        let badges = JarvisBadgeStore(account: "one", defaults: emptyDefaults()) { icon.show($0) }
        badges.set(\.mail, to: 1, for: "one")
        await icon.settle()
        XCTAssertTrue(icon.failed)

        phone.allowsBadges = true
        phone.holds = 3
        badges.set(\.mail, to: 3, for: "one")
        await gate.entered()
        badges.set(\.mail, to: 5, for: "one")
        badges.set(\.tasks, to: 1, for: "one")
        gate.open()
        await icon.settle()
        XCTAssertEqual(phone.written, [3, 6], "the middle figure is skipped, never written after a newer one")

        phone.allowsBadges = false
        badges.set(\.mail, to: 2, for: "one")
        await icon.settle()
        XCTAssertTrue(icon.failed)
        phone.allowsBadges = true
        badges.reapply()
        await icon.settle()
        XCTAssertEqual(phone.written.last, 3)
        XCTAssertFalse(icon.failed)
    }

    @MainActor
    private final class Phone {
        var allowsBadges = false
        var holds: Int?
        var written: [Int] = []
    }

    func testTheIconAddsMessagesMailTasksAndTheFactoryAndEachDecrementReachesIt() async throws {
        let (badges, icon) = store(emptyDefaults())
        badges.set(\.messages, to: 2, for: "one")
        badges.set(\.mail, to: 12, for: "one")
        await badges.countTasks(calendar: JarvisHealthSyncWindow.calendar, now: lateEvening) { self.read(self.list(self.tasks)) }
        // Project 1: three need him, two of them tests, one already answered on this phone. Project 2: one decision.
        let first = try report("1", repo: "example/one", needsDan: 3, awaitingTest: 2, testIssue: 7)
        let second = try report("2", repo: "example/two", needsDan: 1, awaitingTest: 0)
        let listed = [try project("1"), try project("2")]
        let request = FactoryVerdictRequest(project: "1", revision: "r1", requestID: UUID(), verdict: .approved)
        let answered = [FactoryVerdictEntry(issue: 7, request: request, phase: .saved)]
        await badges.countFactory(
            projects: { self.read(listed) }, report: { self.read($0 == "1" ? first : second) },
            answering: { $0.answering(answered) })

        XCTAssertEqual(badges.counts, JarvisBadgeCounts(messages: 2, mail: 12, tasks: 2, factory: 3))
        XCTAssertEqual(icon.totals.last, 19)

        await badges.countTasks(calendar: JarvisHealthSyncWindow.calendar, now: lateEvening) {
            self.read(self.list([self.task("late", "2026-12-30", done: true)]))
        }
        XCTAssertEqual(icon.totals.last, 17)
        badges.set(\.mail, to: 0, for: "one")
        badges.set(\.messages, to: 0, for: "one")
        badges.set(\.factory, to: 0, for: "one")
        XCTAssertEqual(icon.totals.last, 0)
    }

    /// The icon said 29 while only Mail's 1 could be seen: every part now sits on a page, on the bar or in More.
    func testTheBarsFiguresAndMoresAddUpToTheIconWhereverPagesArePinned() {
        let counts = JarvisBadgeCounts(messages: 1, mail: 1, tasks: 3, factory: 27, chat: 2)
        let order: [JarvisDestination] = [
            .status, .proactive, .calendar, .notes, .health, .mail, .softwareFactory, .usage, .banking, .settings,
        ]
        for raw in ["", "mail", "softwareFactory,mail", "notes,softwareFactory", "health,calendar"] {
            let bar = JarvisNavigationBar(raw, pinnable: order)
            let shown = bar.slots.compactMap { slot in
                if case .page(let destination) = slot { destination } else { nil }
            }
            XCTAssertEqual(
                counts.count(on: shown) + counts.count(on: bar.morePages(in: order)), counts.total, raw)
        }
        XCTAssertEqual(counts.count(on: JarvisNavigationBar("mail", pinnable: order).morePages(in: order)), 30)
        XCTAssertEqual(counts.spoken(on: .softwareFactory), "27 need you")
        XCTAssertEqual(counts.spoken(on: .today), "1 new message")
        XCTAssertEqual(counts.spoken(on: .notes), "3 tasks due or overdue")
        XCTAssertNil(counts.spoken(on: .calendar))
        XCTAssertNil(JarvisBadgeCounts(mail: 0).spoken(on: .mail), "Zero is no mark")
    }

    /// The same list at half past midnight: tomorrow's task is due and nothing was read again to know it.
    func testANewDayInCopenhagenMakesTheNextTasksDue() {
        let calendar = JarvisHealthSyncWindow.calendar
        XCTAssertEqual(JarvisBadgeCounts.tasksDue(list(tasks), at: lateEvening, calendar: calendar), 2)
        XCTAssertEqual(
            JarvisBadgeCounts.tasksDue(list(tasks), at: lateEvening.addingTimeInterval(3_600), calendar: calendar), 3)
    }

    func testAFailedDroppedOrCutShortReadKeepsTheLastFigure() async throws {
        let (badges, icon) = store(emptyDefaults())
        badges.set(\.tasks, to: 4, for: "one")
        badges.set(\.factory, to: 5, for: "one")
        let calendar = JarvisHealthSyncWindow.calendar
        await badges.countTasks(calendar: calendar, now: lateEvening) { self.read(nil) }
        await badges.countTasks(calendar: calendar, now: lateEvening) {
            JarvisResolved(value: self.list([]), error: nil, superseded: true)
        }
        await badges.countTasks(calendar: calendar, now: lateEvening) { self.read(self.list([], truncated: true)) }
        badges.set(\.mail, to: nil, for: "one")

        let listed = [try project("1"), try project("2")]
        let first = try report("1", repo: "example/one", needsDan: 1, awaitingTest: 0)
        await badges.countFactory(
            projects: { self.read(listed) }, report: { self.read($0 == "1" ? first : nil) }, answering: { $0 })

        XCTAssertEqual(badges.counts, JarvisBadgeCounts(tasks: 4, factory: 5))
        XCTAssertEqual(icon.totals.last, 9)
    }

    func testFiguresStayAcrossLaunchesAndNeverCrossSignIns() async throws {
        let defaults = emptyDefaults()
        let (badges, _) = store(defaults)
        badges.set(\.mail, to: 1_204, for: "one")

        let (relaunched, icon) = store(defaults)
        XCTAssertEqual(relaunched.counts.mail, 1_204)
        XCTAssertEqual(icon.totals, [1_204])
        XCTAssertEqual(JarvisBadgeCounts.compact(1_204), "99+")
        XCTAssertEqual(JarvisBadgeCounts.compact(99), "99")

        // A read asked before the other sign-in answers after it.
        await relaunched.countTasks(calendar: JarvisHealthSyncWindow.calendar, now: lateEvening) {
            relaunched.use(account: "two")
            return self.read(self.list(self.tasks))
        }
        XCTAssertEqual(relaunched.counts, JarvisBadgeCounts())
        XCTAssertEqual(icon.totals.last, 0)
        relaunched.set(\.mail, to: 3, for: "one")
        XCTAssertEqual(relaunched.counts, JarvisBadgeCounts())

        let (other, otherIcon) = store(defaults, account: "three")
        XCTAssertEqual(other.counts, JarvisBadgeCounts())
        XCTAssertEqual(otherIcon.totals, [0])
    }

    /// What a write drops is read once; what a read saved is counted without asking, so counting causes no read.
    func testAChangeIsCountedFromTheCopyAndOnlyADroppedOneIsRead() async {
        actor Reads {
            private(set) var count = 0
            func next() -> Int {
                count += 1
                return count
            }
        }
        let cache = JarvisCache(storage: JarvisInMemoryCacheStorage())
        await cache.bind(account: "owner")
        let announced = Changes()
        await cache.observe([.tasks, .notes]) { announced.add($0) }
        let reads = Reads()
        let repository = JarvisRepository<Int>(cache: cache, kind: .tasks, scope: "open") { _ in
            .modified(await reads.next(), validator: nil)
        }

        let first = await repository.cachedOrResolved()
        let again = await repository.cachedOrResolved()
        XCTAssertEqual(first.value, 1)
        XCTAssertEqual(again.value, 1)
        XCTAssertEqual(announced.all, [.stored(.tasks)])

        // A saved note can move task lines, so the open tasks are dropped and read again.
        await cache.invalidateAll(kind: .notes)
        XCTAssertEqual(announced.all, [.stored(.tasks), .dropped(.notes), .dropped(.tasks)])
        let after = await repository.cachedOrResolved()
        XCTAssertEqual(after.value, 2)
        let count = await reads.count
        XCTAssertEqual(count, 2)
    }

    /// A save the disk refuses is not announced: a count of the old copy, or a read for the missing one, would follow.
    func testAFailedSaveAnnouncesNothing() async {
        struct FullDisk: JarvisCacheStorage {
            func read(account: String, key: String) async -> JarvisCacheEntry? { nil }
            func write(_ entry: JarvisCacheEntry, account: String, key: String) async {}
            func remove(account: String, key: String) async {}
            func remove(account: String, keyPrefix: String) async {}
            func removeAll() async {}
        }
        let cache = JarvisCache(storage: FullDisk())
        await cache.bind(account: "owner")
        let announced = Changes()
        await cache.observe([.factory]) { announced.add($0) }
        let repository = JarvisRepository<Int>(cache: cache, kind: .factory, scope: "projects") { _ in
            .modified(7, validator: nil)
        }
        let read = await repository.resolve()
        XCTAssertEqual(read.value, 7)
        XCTAssertEqual(announced.all, [])
    }

    private final class Changes: @unchecked Sendable {
        private let lock = NSLock()
        private var changes: [JarvisCacheChange] = []
        func add(_ change: JarvisCacheChange) { lock.withLock { changes.append(change) } }
        var all: [JarvisCacheChange] { lock.withLock { changes } }
    }

    /// Background Mail and Home answers that set out before the app came back, or before a newer read, are dropped
    /// even when the newer one said the same number.
    func testAnOlderAnswerNeverReplacesWhatCameAfterIt() async throws {
        let (badges, _) = store(emptyDefaults())
        badges.set(\.mail, to: 0, for: "one")
        let background = badges.begin(\.mail)
        badges.set(\.mail, to: 0, for: "one")
        badges.finish(background, with: 5)
        XCTAssertEqual(badges.counts.mail, 0)

        let away = badges.begin(\.messages)
        badges.outdate()
        badges.finish(away, with: 3)
        XCTAssertNil(badges.counts.messages)

        // An older task read still waiting while a newer one, and then a count of the copy, land.
        let calendar = JarvisHealthSyncWindow.calendar
        let gate = Gate()
        let older = Task {
            await badges.countTasks(calendar: calendar, now: self.lateEvening) {
                await gate.wait()
                return self.read(self.list(self.tasks))
            }
        }
        await gate.entered()
        await badges.countTasks(calendar: calendar, now: lateEvening) { self.read(self.list([])) }
        gate.open()
        await older.value
        XCTAssertEqual(badges.counts.tasks, 0)

        // A count of the phone's copy made meanwhile does not outdate a read from the server.
        let server = badges.begin(\.tasks)
        let copy = badges.begin(\.tasks, fetching: false)
        badges.finish(copy, with: 4)
        badges.finish(server, with: 2)
        XCTAssertEqual(badges.counts.tasks, 2)
    }

    /// The list is refused, not merely unread: the Factory figure goes, and no count begun before puts it back.
    func testARefusedProjectListDropsTheFactoryFigureAndAnOlderCountCannotRestoreIt() async throws {
        let (badges, icon) = store(emptyDefaults())
        badges.set(\.tasks, to: 1, for: "one")
        badges.set(\.factory, to: 3, for: "one")
        let listed = [try project("1")]
        let overview = try report("1", repo: "example/one", needsDan: 3, awaitingTest: 0)
        func count(failing error: any Error) async {
            await badges.countFactory(
                projects: { JarvisResolved(value: nil, error: error) }, report: { _ in self.read(overview) },
                answering: { $0 })
        }
        for error in [JarvisClientError.networkFailure, .tokenStoreFailure, .signInRequired] {
            await count(failing: error)
            XCTAssertEqual(badges.counts.factory, 3, "\(error)")
        }
        await count(failing: JarvisClientError.notOwner)
        XCTAssertNil(badges.counts.factory)
        XCTAssertEqual(icon.totals.last, 1)

        // A page learns of the refusal while a count is still loading.
        badges.set(\.factory, to: 3, for: "one")
        let gate = Gate()
        let older = Task {
            await badges.countFactory(
                projects: { self.read(listed) },
                report: { _ in
                    await gate.wait()
                    return self.read(overview)
                },
                answering: { $0 })
        }
        await gate.entered()
        badges.withdraw(\.factory, for: "one")
        gate.open()
        await older.value
        XCTAssertNil(badges.counts.factory)
        XCTAssertEqual(icon.totals.last, 1)

        await badges.countFactory(projects: { self.read(listed) }, report: { _ in self.read(overview) }, answering: { $0 })
        XCTAssertEqual(badges.counts.factory, 3, "A new authorized read counts again")
    }

    /// Project 1's test is approved while project 2 is still loading.
    func testAVerdictSavedWhileTheFactoryLoadsIsCounted() async throws {
        let (badges, _) = store(emptyDefaults())
        let first = try report("1", repo: "example/one", needsDan: 2, awaitingTest: 1, testIssue: 7)
        let second = try report("2", repo: "example/two", needsDan: 1, awaitingTest: 0)
        let listed = [try project("1"), try project("2")]
        let request = FactoryVerdictRequest(project: "1", revision: "r1", requestID: UUID(), verdict: .approved)
        var saved: [FactoryVerdictEntry] = []
        await badges.countFactory(
            projects: { self.read(listed) },
            report: { id in
                if id == "2" { saved = [FactoryVerdictEntry(issue: 7, request: request, phase: .saved)] }
                return self.read(id == "1" ? first : second)
            },
            answering: { $0.answering(saved) })
        XCTAssertEqual(badges.counts.factory, 2)
    }

    func testAnotherOrNoGmailAccountDropsTheOldUnreadAlsoAcrossLaunches() {
        let defaults = emptyDefaults()
        let (badges, icon) = store(defaults)
        badges.use(mailbox: "a@example.com", for: "one")
        badges.set(\.mail, to: 9, for: "one")

        let (relaunched, _) = store(defaults)
        XCTAssertEqual(relaunched.mailbox, "a@example.com")
        XCTAssertEqual(relaunched.counts.mail, 9)
        // The new account's counts could not be read.
        relaunched.finishMail(relaunched.begin(\.mail), mailbox: "b@example.com", unread: nil)
        XCTAssertNil(relaunched.counts.mail)
        relaunched.finishMail(relaunched.begin(\.mail), mailbox: "b@example.com", unread: 3)
        relaunched.finishMail(relaunched.begin(\.mail), mailbox: "b@example.com", unread: nil)
        XCTAssertEqual(relaunched.counts.mail, 3, "a failed read of the same account keeps it")

        badges.use(mailbox: nil, for: "one")
        XCTAssertNil(badges.counts.mail)
        XCTAssertEqual(icon.totals.last, 0)
    }

    /// iOS ignores a badge set before notifications were allowed, so the same figure is written again on request only.
    func testTheIconIsWrittenWhenTheTotalChangesAndAgainOnlyWhenAsked() {
        let (badges, icon) = store(emptyDefaults())
        badges.set(\.mail, to: 2, for: "one")
        badges.set(\.mail, to: 2, for: "one")
        badges.set(\.mail, to: 1, for: "one")
        badges.set(\.tasks, to: 1, for: "one")
        XCTAssertEqual(icon.totals, [2, 1, 2])
        badges.reapply()
        XCTAssertEqual(icon.totals, [2, 1, 2, 2])
    }

    @MainActor
    private final class Gate {
        private var waiting: CheckedContinuation<Void, Never>?
        private var arrival: CheckedContinuation<Void, Never>?

        func wait() async {
            await withCheckedContinuation { continuation in
                waiting = continuation
                arrival?.resume()
                arrival = nil
            }
        }

        func entered() async {
            if waiting == nil { await withCheckedContinuation { arrival = $0 } }
        }

        func open() {
            waiting?.resume()
            waiting = nil
        }
    }
}

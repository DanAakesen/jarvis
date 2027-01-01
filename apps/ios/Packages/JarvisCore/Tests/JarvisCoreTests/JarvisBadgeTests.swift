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

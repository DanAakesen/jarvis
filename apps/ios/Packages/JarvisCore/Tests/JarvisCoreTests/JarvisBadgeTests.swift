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

    /// What a write drops is read once; what a read already stored is counted without asking.
    func testAChangeIsCountedFromTheCopyAndOnlyADroppedOneIsRead() async {
        actor Reads {
            private(set) var count = 0
            func next() -> Int {
                count += 1
                return count
            }
        }
        final class Kinds: @unchecked Sendable {
            private let lock = NSLock()
            private var kinds: [JarvisRepositoryKind] = []
            func add(_ kind: JarvisRepositoryKind) { lock.withLock { kinds.append(kind) } }
            var all: [JarvisRepositoryKind] { lock.withLock { kinds } }
        }
        let cache = JarvisCache(storage: JarvisInMemoryCacheStorage())
        await cache.bind(account: "owner")
        let announced = Kinds()
        await cache.observe { announced.add($0) }
        let reads = Reads()
        let repository = JarvisRepository<Int>(cache: cache, kind: .tasks, scope: "open") { _ in
            .modified(await reads.next(), validator: nil)
        }

        let first = await repository.cachedOrResolved()
        let again = await repository.cachedOrResolved()
        XCTAssertEqual(first.value, 1)
        XCTAssertEqual(again.value, 1)
        XCTAssertEqual(announced.all, [.tasks])

        // A saved note can move task lines, so the open tasks are dropped and read again.
        await cache.invalidateAll(kind: .notes)
        XCTAssertEqual(announced.all, [.tasks, .notes, .tasks])
        let after = await repository.cachedOrResolved()
        XCTAssertEqual(after.value, 2)
        let count = await reads.count
        XCTAssertEqual(count, 2)
    }
}

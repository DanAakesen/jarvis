import XCTest
@testable import JarvisCore

final class JarvisRepositoryOrderingTests: XCTestCase {
    /// Health reads stay fresh five minutes, so a quick return reads only today's figures again.
    func testAQuickReturnKeepsWhatIsShownAndALongOrNextDayReturnReadsAgain() {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "Europe/Copenhagen")!
        let noon = calendar.date(from: DateComponents(year: 2026, month: 12, day: 30, hour: 12))!
        let beforeMidnight = calendar.date(from: DateComponents(year: 2026, month: 12, day: 30, hour: 23, minute: 59))!
        let isOutdated = { (leftAt: Date, away: TimeInterval) in
            JarvisRepositoryKind.health.isOutdated(leftAt: leftAt, now: leftAt.addingTimeInterval(away), calendar: calendar)
        }
        XCTAssertFalse(isOutdated(noon, 60), "one minute later")
        XCTAssertFalse(isOutdated(noon, 299))
        XCTAssertTrue(isOutdated(noon, -1), "clock corrected backwards")
        XCTAssertTrue(isOutdated(noon, 300))
        XCTAssertTrue(isOutdated(beforeMidnight, 90), "a new day, though only moments away")
    }

    private struct Gate: Sendable {
        private let entered = AsyncStream<Void>.makeStream()
        private let released = AsyncStream<Void>.makeStream()

        func pause() async {
            entered.continuation.finish()
            for await _ in released.stream { break }
        }
        func wait() async throws {
            try await withDeadline(.seconds(2)) { for await _ in entered.stream { break } }
        }
        func open() { released.continuation.finish() }
    }

    /// Hold just the first storage call of each requested kind. Other calls can overtake it.
    private actor Storage: JarvisCacheStorage {
        enum Step { case write, key, group, clear }
        let base = JarvisInMemoryCacheStorage()
        private var gates: [Step: Gate]
        init(_ gates: [Step: Gate]) { self.gates = gates }

        func read(account: String, key: String) async -> JarvisCacheEntry? {
            await base.read(account: account, key: key)
        }
        func write(_ entry: JarvisCacheEntry, account: String, key: String) async {
            await gates.removeValue(forKey: .write)?.pause()
            await base.write(entry, account: account, key: key)
        }
        func remove(account: String, key: String) async {
            await gates.removeValue(forKey: .key)?.pause()
            await base.remove(account: account, key: key)
        }
        func remove(account: String, keyPrefix: String) async {
            await gates.removeValue(forKey: .group)?.pause()
            await base.remove(account: account, keyPrefix: keyPrefix)
        }
        func removeAll() async {
            await gates.removeValue(forKey: .clear)?.pause()
            await base.removeAll()
        }
    }

    private actor Calls {
        var count = 0
        func next() -> Int { count += 1; return count }
    }

    func testHealthAndSleepGoalCheckFollowForcedPullInsteadOfReturningFreshOldCopy() async throws {
        for sleepGoal in [false, true] {
            let cache = JarvisCache(storage: JarvisInMemoryCacheStorage())
            await cache.bind(account: "owner")
            let check = Gate(), pull = Gate(), calls = Calls()
            defer { check.open(); pull.open() }
            let repository = JarvisRepository<JarvisSleepTarget>(cache: cache, kind: .health, scope: "goal") { _ in
                let count = await calls.next()
                if count == 2 { await check.pause() }
                if count == 3 { await pull.pause() }
                return .modified(.init(targets: .init(sleepHours: Double(count + 5))), validator: nil)
            }
            @Sendable func read(force: Bool = false, cacheOnly: Bool = false) async -> Double? {
                if sleepGoal {
                    return await JarvisSharedSleepGoal.read(repository, cacheOnly: cacheOnly, force: force)?.hours
                }
                let mode = JarvisHealthLoadMode(cacheOnly: cacheOnly, force: force).forSharedGoals
                guard case .value(let value, nil) = await mode.answer(from: repository) else { return nil }
                return value.targets.sleepHours
            }
            let seed = await read()
            XCTAssertEqual(seed, 6)
            let checking = Task { await read() }
            try await check.wait()
            let pulling = Task { await read(force: true) }
            try await pull.wait()
            check.open()
            let displayed = await read(force: true, cacheOnly: true)
            XCTAssertEqual(displayed, 6, "only an explicit cache-only paint can show the previous value")
            try await Task.sleep(for: .milliseconds(50))
            pull.open()
            let checked = await checking.value, pulled = await pulling.value
            XCTAssertEqual(checked, 8)
            XCTAssertEqual(pulled, 8)
            let total = await calls.count
            XCTAssertEqual(total, 3, "one seed, one check, one pull")
        }
    }

    private final class Clock: @unchecked Sendable {
        private let lock = NSLock()
        private var time = Date(timeIntervalSince1970: 1_000)
        var now: Date { lock.withLock { time } }

        @discardableResult
        func advance(_ seconds: TimeInterval = 10) -> Date {
            lock.withLock {
                time = time.addingTimeInterval(seconds)
                return time
            }
        }
    }

    private static func task(_ name: String) -> VaultTask {
        VaultTask(id: name, text: name, done: false, dueDate: nil, dueTime: nil, dueAt: nil, priority: .normal,
                  path: "Personal/Tasks.md", line: 1, heading: nil, version: name)
    }

    /// A list the server cut off at 500: a pinned task can exist without being in it.
    private static func list(_ names: [String]) -> VaultTaskList {
        let filler = (names.count..<500).map { task("filler\($0)") }
        return VaultTaskList(items: names.map(task) + filler, readAt: "2026-12-28T12:00:00Z", today: "2026-12-28",
                             total: 600, truncated: true)
    }

    private static func pins(_ names: [String], at time: Date, after earlier: JarvisTaskPinChanges = .init())
        -> JarvisTaskPinChanges {
        var changes = earlier
        changes.pinsChanged(to: names.map { task($0).pinKey }, at: time)
        return changes
    }

    private static func names(_ list: VaultTaskList) -> [String] {
        list.items.map(\.id).filter { !$0.hasPrefix("filler") }
    }

    /// The names of the first tasks of each answer a page sees, in order.
    private static func visit(
        _ repository: JarvisRepository<VaultTaskList>, _ changes: JarvisTaskPinChanges = .init(),
        onlyIfRequired: Bool = false
    ) async -> [[String]] {
        var seen: [[String]] = []
        let updates = repository.updates(
            newerThan: { changes.readNeeded(for: $0.items) }, onlyIfRequired: onlyIfRequired)
        for await update in updates {
            let value: VaultTaskList? = switch update {
            case .cached(let value, _): value
            case .fresh(let value): value
            case .failed, .refreshing: nil
            }
            guard let value else { continue }
            if seen.last != names(value) { seen.append(names(value)) }
        }
        return seen
    }

    /// What Home and Tasks do after a healthy preferences sync, changed or not.
    private static func sync(
        _ repository: JarvisRepository<VaultTaskList>, _ changes: JarvisTaskPinChanges, showing rows: [String]
    ) async -> [String] {
        guard changes.readNeeded(for: list(rows).items) != nil else { return rows }
        return await visit(repository, changes, onlyIfRequired: true).last ?? rows
    }

    private static func scripted(
        _ cache: JarvisCache, _ calls: Calls, _ answer: @escaping @Sendable (Int) async throws -> [String]
    ) -> JarvisRepository<VaultTaskList> {
        JarvisRepository(cache: cache, kind: .tasks, scope: "open") { _ in
            let call = await calls.next()
            return .modified(list(try await answer(call)), validator: "\(call)")
        }
    }

    func testAFailedRequiredReadIsRetriedByTheNextSyncAndThenLeftAlone() async throws {
        let calls = Calls(), clock = Clock()
        let cache = JarvisCache(storage: JarvisInMemoryCacheStorage(), now: { clock.now })
        await cache.bind(account: "one")
        let repository = Self.scripted(cache, calls) { call in
            if call == 2 { throw JarvisClientError.serviceUnavailable }
            return [call == 1 ? "draft" : "final"]
        }
        var changes = Self.pins(["draft"], at: clock.now)
        var rows = await Self.visit(repository, changes).last ?? []
        XCTAssertEqual(rows, ["draft"])

        // Edited on the PC: the pin moves to the new text. Another pin names a task no list will ever hold.
        changes.pinsChanged(
            to: [Self.task("final").pinKey, Self.task("gone").pinKey], at: clock.advance(), fromServer: true)
        clock.advance()
        rows = await Self.sync(repository, changes, showing: rows)
        XCTAssertEqual(rows, ["draft"], "The older rows stay when the read fails")

        // The next preferences answer is unchanged.
        clock.advance()
        rows = await Self.sync(repository, changes, showing: rows)
        XCTAssertEqual(rows, ["final"])

        // The orphan pin asks nothing more, however old the copy gets.
        clock.advance(3_600)
        for _ in 0..<3 { rows = await Self.sync(repository, changes, showing: rows) }
        XCTAssertEqual(rows, ["final"])
        let count = await calls.count
        XCTAssertEqual(count, 3)
    }

    func testACompletionElsewhereDuringAStaleReadLeavesTheRowsOnTheNextSync() async throws {
        let gate = Gate(), calls = Calls(), clock = Clock()
        defer { gate.open() }
        let cache = JarvisCache(storage: JarvisInMemoryCacheStorage(), now: { clock.now })
        await cache.bind(account: "one")
        let repository = Self.scripted(cache, calls) { call in
            if call == 2 { await gate.pause() }
            if call == 3 { throw JarvisClientError.serviceUnavailable }
            return call < 3 ? ["done", "kept"] : ["kept"]
        }
        var changes = Self.pins(["done", "kept"], at: clock.now)
        var rows = await Self.visit(repository, changes).last ?? []
        clock.advance(600)
        let beforeCompletion = changes
        let stale = Task { await JarvisRepositoryOrderingTests.visit(repository, beforeCompletion) }
        try await gate.wait()

        // Completed on the PC: its pin goes while that read is still on the way, and the follow-up fails.
        changes.pinsChanged(to: [Self.task("kept").pinKey], at: clock.advance(), fromServer: true)
        let completed = changes, shown = rows
        let syncing = Task { await JarvisRepositoryOrderingTests.sync(repository, completed, showing: shown) }
        _ = try? await withDeadline(.milliseconds(50)) { await syncing.value }
        clock.advance()
        gate.open()
        rows = await syncing.value
        _ = await stale.value
        XCTAssertEqual(rows, ["done", "kept"])

        clock.advance()
        rows = await Self.sync(repository, changes, showing: rows)
        XCTAssertEqual(rows, ["kept"])
        clock.advance(3_600)
        rows = await Self.sync(repository, changes, showing: rows)
        var count = await calls.count
        XCTAssertEqual(count, 4)

        // Unpinning a task that stays open reads once.
        changes.pinsChanged(to: [], at: clock.advance(), fromServer: true)
        for _ in 0..<3 {
            clock.advance()
            rows = await Self.sync(repository, changes, showing: rows)
        }
        XCTAssertEqual(rows, ["kept"])
        count = await calls.count
        XCTAssertEqual(count, 5)
    }

    func testPinsArrivingDuringAReadShareOneFollowUpAfterIt() async throws {
        let gate = Gate(), calls = Calls(), clock = Clock()
        defer { gate.open() }
        let storage = JarvisInMemoryCacheStorage()
        let cache = JarvisCache(storage: storage, now: { clock.now })
        await cache.bind(account: "one")
        let repository = JarvisRepository<VaultTaskList>(cache: cache, kind: .tasks, scope: "open") { _ in
            let call = await calls.next()
            if call == 1 { await gate.pause() }
            return .modified(Self.list(call == 1 ? ["old"] : ["old", "first", "second"]), validator: "\(call)")
        }
        let running = Task { await JarvisRepositoryOrderingTests.visit(repository) }
        try await gate.wait()
        // Two pins arrive back to back while that read is still on its way.
        let first = Self.pins(["first"], at: clock.advance())
        let second = Self.pins(["first", "second"], at: clock.advance(), after: first)
        let onePin = Task { await JarvisRepositoryOrderingTests.visit(repository, first) }
        let twoPins = Task { await JarvisRepositoryOrderingTests.visit(repository, second) }
        _ = try? await withDeadline(.milliseconds(50)) { await running.value }
        let started = clock.advance()
        gate.open()

        let shown = await running.value
        XCTAssertEqual(shown, [["old"]])
        for page in [onePin, twoPins] {
            let seen = await page.value
            XCTAssertEqual(seen.last, ["old", "first", "second"])
        }
        let count = await calls.count
        XCTAssertEqual(count, 2)
        let stored = await storage.read(account: "one", key: JarvisRepositoryKind.tasks.key(scope: "open"))
        XCTAssertEqual(stored?.fetchedAt, started)
    }

    func testAReadThatAlreadyHoldsTheNewPinAsksOnlyOnce() async throws {
        let gate = Gate(), calls = Calls(), clock = Clock()
        defer { gate.open() }
        let cache = JarvisCache(storage: JarvisInMemoryCacheStorage(), now: { clock.now })
        await cache.bind(account: "one")
        let repository = JarvisRepository<VaultTaskList>(cache: cache, kind: .tasks, scope: "open") { _ in
            _ = await calls.next()
            await gate.pause()
            return .modified(Self.list(["new"]), validator: "1")
        }
        let running = Task { await JarvisRepositoryOrderingTests.visit(repository) }
        try await gate.wait()
        let pinned = Self.pins(["new"], at: clock.advance())
        let joining = Task { await JarvisRepositoryOrderingTests.visit(repository, pinned) }
        _ = try? await withDeadline(.milliseconds(50)) { await running.value }
        gate.open()

        let seen = await joining.value
        XCTAssertEqual(seen, [["new"]])
        _ = await running.value
        let count = await calls.count
        XCTAssertEqual(count, 1)
    }

    func testReleasesAreDatedByTheirRequestOnReopeningSwitchingSlowAnswersAndOldCopies() async throws {
        struct Offline: Error {}
        let calls = Calls(), clock = Clock()
        let cache = JarvisCache(storage: JarvisInMemoryCacheStorage(), now: { clock.now })
        await cache.bind(account: "one")
        let first = try Self.releases("1"), second = try Self.releases("2")
        /// A new screen: its own repository over the same phone cache.
        func open(_ view: FactoryReleaseView, offline: Bool = false) async -> [Date?] {
            let repository = JarvisRepository<FactoryReleaseView>(
                cache: cache, kind: .factory, scope: "releases:\(view.project.id)"
            ) { _ in
                _ = await calls.next()
                if offline { throw Offline() }
                clock.advance(15) // A slow answer.
                return .modified(view, validator: nil)
            }
            var shown: [Date?] = []
            for await (update, askedAt) in repository.datedUpdates() {
                switch update {
                case .cached, .fresh: shown.append(askedAt)
                case .failed, .refreshing: break
                }
            }
            return shown
        }

        let asked = clock.now
        var shown = await open(first)
        XCTAssertEqual(shown, [asked], "Dated by the request, not by the late answer")
        clock.advance()
        shown = await open(first)
        XCTAssertEqual(shown, [asked], "Reopening shows the saved time")
        var count = await calls.count
        XCTAssertEqual(count, 1, "A fresh copy costs no request")
        let askedSecond = clock.now
        shown = await open(second)
        XCTAssertEqual(shown, [askedSecond])
        shown = await open(first)
        XCTAssertEqual(shown, [asked], "Each project keeps its own time")

        clock.advance(86_400)
        shown = await open(first, offline: true)
        XCTAssertEqual(shown, [asked], "A day-old copy keeps its time when the refresh fails")
        let askedAgain = clock.now
        shown = await open(first)
        XCTAssertEqual(shown, [asked, askedAgain])
        count = await calls.count
        XCTAssertEqual(count, 4)
        // A one-shot read dates the value it returns the same way, so nothing has to ask the cache a second time.
        clock.advance()
        let oneShot = await JarvisRepository<FactoryReleaseView>(cache: cache, kind: .factory, scope: "releases:1") {
            _ in throw Offline()
        }.resolve()
        XCTAssertEqual(oneShot.askedAt, askedAgain)
    }

    private static func releases(_ project: String) throws -> FactoryReleaseView {
        try JSONDecoder().decode(FactoryReleaseView.self, from: Data(#"""
        {"project":{"id":"\#(project)","name":"Example","repo":"example/example","defaultBranch":"main"},
        "releases":[],"pullRequests":[],"workflowRuns":[],"deployments":[],"graph":null}
        """#.utf8))
    }

    func testAMissingPinReadsOnceAfterItArrivedAndNotForADeletedOrUnlistedTask() async throws {
        let calls = Calls(), clock = Clock()
        let storage = JarvisInMemoryCacheStorage()
        let cache = JarvisCache(storage: storage, now: { clock.now })
        await cache.bind(account: "one")
        let answers = [["old"], ["old", "windows"], ["old", "windows"]]
        let repository = JarvisRepository<VaultTaskList>(cache: cache, kind: .tasks, scope: "open") { _ in
            let call = await calls.next()
            return .modified(Self.list(answers[min(call, answers.count) - 1]), validator: "\(call)")
        }
        // A cold first visit reads once, although one pin names a task the cut list will never hold.
        let unlisted = Self.pins(["unlisted"], at: clock.advance())
        let cold = await Self.visit(repository, unlisted)
        XCTAssertEqual(cold, [["old"]])
        var count = await calls.count
        XCTAssertEqual(count, 1)

        // Back from Chat: Windows made and pinned a task while the cached list was still fresh.
        let pinned = Self.pins(["unlisted", "windows"], at: clock.advance(), after: unlisted)
        clock.advance()
        let returning = await Self.visit(repository, pinned)
        XCTAssertEqual(returning, [["old"], ["old", "windows"]])
        clock.advance()
        let again = await Self.visit(repository, pinned)
        XCTAssertEqual(again, [["old", "windows"]])
        count = await calls.count
        XCTAssertEqual(count, 2)
    }

    func testAReadThatBeganBeforeThePinIsNotTrustedOnTheNextVisit() async throws {
        let gate = Gate(), calls = Calls(), clock = Clock()
        defer { gate.open() }
        let cache = JarvisCache(storage: JarvisInMemoryCacheStorage(), now: { clock.now })
        await cache.bind(account: "one")
        let repository = JarvisRepository<VaultTaskList>(cache: cache, kind: .tasks, scope: "open") { _ in
            let call = await calls.next()
            if call == 1 { await gate.pause() }
            return .modified(Self.list(call == 1 ? ["old"] : ["old", "windows"]), validator: "\(call)")
        }
        let prefetch = Task { await JarvisRepositoryOrderingTests.visit(repository) }
        try await gate.wait()
        let pinned = Self.pins(["windows"], at: clock.advance())
        clock.advance()
        gate.open()
        _ = await prefetch.value

        let next = await Self.visit(repository, pinned)
        XCTAssertEqual(next, [["old"], ["old", "windows"]])
        let count = await calls.count
        XCTAssertEqual(count, 2)
    }

    func testAnAccountChangeEndsAPinFollowUpAndTheNextAccountReadsItsOwnTasks() async throws {
        let gate = Gate(), calls = Calls(), clock = Clock()
        defer { gate.open() }
        let cache = JarvisCache(storage: JarvisInMemoryCacheStorage(), now: { clock.now })
        await cache.bind(account: "one")
        let repository = JarvisRepository<VaultTaskList>(cache: cache, kind: .tasks, scope: "open") { _ in
            let call = await calls.next()
            if call == 1 { await gate.pause() }
            return .modified(Self.list([call == 1 ? "theirs" : "mine"]), validator: "\(call)")
        }
        let running = Task { await JarvisRepositoryOrderingTests.visit(repository) }
        try await gate.wait()
        let pinned = Self.pins(["windows"], at: clock.advance())
        let waiting = Task { await JarvisRepositoryOrderingTests.visit(repository, pinned) }
        _ = try? await withDeadline(.milliseconds(50)) { await running.value }
        await cache.bind(account: "two")
        gate.open()

        let earlier = await running.value, abandoned = await waiting.value
        XCTAssertEqual(earlier + abandoned, [])
        clock.advance()
        let next = await Self.visit(repository)
        XCTAssertEqual(next, [["mine"]])
        let count = await calls.count
        XCTAssertEqual(count, 2)
    }

    func testRevalidationSinceAReturnFetchesOnceAndJoinsARunningRead() async throws {
        let left = Date()
        let gate = Gate(), calls = Calls()
        defer { gate.open() }
        let storage = JarvisInMemoryCacheStorage()
        let cache = JarvisCache(storage: storage, now: { left.addingTimeInterval(10) })
        await cache.bind(account: "one")
        let stale = JarvisCacheEntry(data: Data("1".utf8), fetchedAt: left.addingTimeInterval(-600), validator: "old")
        await storage.write(stale, account: "one", key: JarvisRepositoryKind.tasks.key(scope: "open"))
        let repository = JarvisRepository<Int>(cache: cache, kind: .tasks, scope: "open") { _ in
            let call = await calls.next()
            if call == 1 { await gate.pause() }
            return .modified(call + 1, validator: "new")
        }
        @Sendable func latest(_ newerThan: Date?) async -> Int? {
            var latest: Int?
            for await update in repository.updates(newerThan: { _ in newerThan }) {
                if case .cached(let value, _) = update { latest = value }
                if case .fresh(let value) = update { latest = value }
            }
            return latest
        }
        // Another reader of the open tasks is already refreshing when the returning page asks.
        let running = Task { await latest(nil) }
        try await gate.wait()
        let returning = Task { await latest(left) }
        let early = try? await withDeadline(.milliseconds(50)) { await returning.value }
        XCTAssertNil(early)
        gate.open()
        let first = await running.value, second = await returning.value
        XCTAssertEqual([first, second], [2, 2])
        // A copy fetched since the return is used as it is; a later return reads again although it is still fresh.
        let again = await latest(left)
        let later = await latest(left.addingTimeInterval(60))
        XCTAssertEqual([again, later], [2, 3])
        let count = await calls.count
        XCTAssertEqual(count, 2)
    }

    /// What launch reads ahead: a page opened while that read is on its way joins it instead of asking again.
    func testAPageOpenedDuringAReadAheadJoinsItAndSendsNothingMore() async throws {
        let cache = JarvisCache(storage: JarvisInMemoryCacheStorage())
        await cache.bind(account: "one")
        for (kind, scope) in [(JarvisRepositoryKind.notes, "graph"), (.notes, "tree"), (.settings, ""),
                              (.proactive, "status"), (.proactive, "items"), (.health, "training-targets"),
                              (.settings, "sleepTarget"), (.workspaces, "saved"), (.usage, "2026-12"),
                              (.status, ""), (.calendar, "week")] {
            let gate = Gate(), calls = Calls()
            defer { gate.open() }
            let repository = JarvisRepository<Int>(cache: cache, kind: kind, scope: scope) { _ in
                let call = await calls.next()
                if call == 1 { await gate.pause() }
                return .modified(call, validator: nil)
            }
            let readAhead = Task { await repository.resolve().value }
            try await gate.wait()
            let page = Task { await repository.resolve().value }
            let early = try? await withDeadline(.milliseconds(50)) { await page.value }
            XCTAssertNil(early, "\(kind) \(scope) asked on its own")
            gate.open()
            let first = await readAhead.value, second = await page.value
            XCTAssertEqual([first, second], [1, 1], "\(kind) \(scope)")
            let count = await calls.count
            XCTAssertEqual(count, 1, "\(kind) \(scope)")
        }
    }

    func testReturnShowsRowsBeforeTheDelayedCheckThenAcceptsAnEditAndDeletion() async throws {
        let clock = Clock(), gate = Gate(), calls = Calls()
        defer { gate.open() }
        let cache = JarvisCache(storage: JarvisInMemoryCacheStorage(), now: { clock.now })
        await cache.bind(account: "one")
        let repository = JarvisRepository<[Int]>(cache: cache, kind: .workspaces, scope: "saved") { _ in
            let call = await calls.next()
            if call == 2 { await gate.pause() }
            return .modified(call == 1 ? [1, 2] : [3], validator: nil)
        }
        var page = JarvisCardState<[Int]>.loading
        for await update in repository.updates() { page.apply(update) }
        for await update in repository.updates() { page.apply(update) }
        let initialReads = await calls.count
        XCTAssertEqual(initialReads, 1)
        clock.advance(61)
        var updates = repository.updates().makeAsyncIterator()
        let first = await updates.next()
        guard case .cached(let rows, isStale: true) = first else { return XCTFail("First paint must be cached") }
        XCTAssertEqual(rows, [1, 2])
        try await gate.wait()
        let joined = Task { await repository.resolve(revalidate: true) }
        let early = try? await withDeadline(.milliseconds(50)) { await joined.value }
        XCTAssertNil(early)
        gate.open()
        while let update = await updates.next() { page.apply(update) }
        let checked = await joined.value
        XCTAssertEqual(page.value, [3])
        XCTAssertEqual(checked.value, [3])
        let reads = await calls.count
        XCTAssertEqual(reads, 2)
    }

    func testHealthKeepsOnlyMatchingHistoriesAndNeverKeepsRowsAfterDenial() throws {
        let period = try XCTUnwrap(JarvisHealthPeriod(startDate: "2026-12-01", endDate: "2026-12-30"))
        let short = try JarvisHealthQuery(source: .metrics, period: period, metric: "steps", limit: 100)
        let full = try JarvisHealthQuery(source: .metrics, period: period, metric: "steps", limit: 500)
        XCTAssertNotEqual(short.historyScope, full.historyScope)
        let rows = JarvisHealthRead(items: [["value": .number(5)]])
        XCTAssertEqual(JarvisHealthRead(error: JarvisClientError.networkFailure, previous: rows).items, rows.items)
        XCTAssertTrue(JarvisHealthRead(error: JarvisClientError.notOwner, previous: rows).items.isEmpty)
    }

    func testOfflineReturnKeepsTheRowsButRevocationRemovesThemFromPageAndCache() async {
        for error in [JarvisClientError.notOwner, .signInRequired, .httpStatus(403), .httpStatus(404), .httpStatus(410)] {
            let cache = JarvisCache(storage: JarvisInMemoryCacheStorage())
            await cache.bind(account: "one")
            let calls = Calls()
            let repository = JarvisRepository<[Int]>(cache: cache, kind: .workspaces, scope: "saved") { _ in
                switch await calls.next() {
                case 1: return .modified([1], validator: "before")
                case 2: throw JarvisClientError.networkFailure
                default: throw error
                }
            }
            var page = JarvisCardState<[Int]>.loading
            for await update in repository.updates() { page.apply(update) }
            for await update in repository.updates(force: true) { page.apply(update) }
            XCTAssertEqual(page.value, [1])
            XCTAssertTrue(page.refreshFailed)
            for await update in repository.updates(force: true) { page.apply(update) }
            XCTAssertNil(page.value)
            let stored = await repository.cachedValue()
            XCTAssertNil(stored)
            let next = await repository.resolve()
            XCTAssertNil(next.value)
            XCTAssertEqual(next.error as? JarvisClientError, error)
        }
    }

    func testAPullOrASaveReplacesAReadAheadWhoseLateAnswerIsDropped() async throws {
        for pulls in [true, false] {
            let gate = Gate(), calls = Calls()
            defer { gate.open() }
            let cache = JarvisCache(storage: JarvisInMemoryCacheStorage())
            await cache.bind(account: "one")
            let repository = JarvisRepository<Int>(cache: cache, kind: .settings) { _ in
                let call = await calls.next()
                if call == 1 { await gate.pause() }
                return .modified(call, validator: nil)
            }
            let readAhead = Task { await repository.resolve() }
            try await gate.wait()
            if !pulls { await cache.invalidate(kind: .settings) }
            let page = await repository.resolve(force: pulls)
            XCTAssertEqual(page.value, 2)
            gate.open()
            _ = await readAhead.value
            let kept = await repository.cachedValue()
            XCTAssertEqual(kept, 2, pulls ? "pull" : "save")
            let count = await calls.count
            XCTAssertEqual(count, 2)
        }
    }

    private static let old = JarvisCacheEntry(data: Data("1".utf8), fetchedAt: Date(), validator: "old")

    private func checkWarm(
        _ cache: JarvisCache, _ storage: Storage, _ kind: JarvisRepositoryKind, account: String = "one"
    ) async {
        let disk = await storage.base.read(account: account, key: kind.key())
        XCTAssertEqual(disk?.data, Data("2".utf8))
        XCTAssertEqual(disk?.validator, "new")
        let reopened = await JarvisRepository<Int>(cache: cache, kind: kind) { _ in
            XCTFail("Warm return fetched again")
            return .modified(-1, validator: nil)
        }.resolve()
        XCTAssertEqual(reopened.value, 2)
    }

    func testSingleRemovalProtectsWarmOpenWithoutBlockingSiblingOrCancelledReader() async throws {
        for kind in [JarvisRepositoryKind.settings, .notifications] {
            let key = Gate()
            defer { key.open() }
            let storage = Storage([.key: key])
            let cache = JarvisCache(storage: storage, now: { Self.old.fetchedAt })
            await cache.bind(account: "one")
            await storage.base.write(Self.old, account: "one", key: kind.key())
            await storage.base.write(Self.old, account: "one", key: "settings:deployments")
            let removal = Task { await cache.invalidate(kind: kind) }
            try await key.wait()
            let page = Task {
                await JarvisRepository<Int>(cache: cache, kind: kind) { validator in
                    XCTAssertNil(validator)
                    return .modified(2, validator: "new")
                }.resolve()
            }
            let leaving = Task {
                await JarvisRepository<Int>(cache: cache, kind: kind) { _ in
                    XCTFail("Cancelled reader fetched")
                    return .modified(-1, validator: nil)
                }.resolve()
            }
            let other = try await withDeadline(.seconds(2)) { await cache.read("settings:deployments") }
            XCTAssertEqual(other, Self.old)
            let early = try? await withDeadline(.milliseconds(50)) { await page.value }
            XCTAssertNil(early)
            leaving.cancel()
            let cancelled = try await withDeadline(.seconds(2)) { await leaving.value }
            XCTAssertNil(cancelled.value)
            key.open()
            await removal.value
            let result = await page.value
            XCTAssertEqual(result.value, 2)
            await checkWarm(cache, storage, kind)
        }
    }

    func testOlderWriteAndNotModifiedCannotRestoreAnInvalidatedEntry() async throws {
        for kind in [JarvisRepositoryKind.notifications, .factory, .tasks] {
            let write = Gate()
            defer { write.open() }
            let storage = Storage([.write: write])
            let cache = JarvisCache(storage: storage)
            await cache.bind(account: "one")
            let scope = kind == .tasks ? "open" : kind == .factory ? "projects" : ""
            let key = kind.key(scope: scope)
            await storage.base.write(Self.old, account: "one", key: key)
            let page = Task {
                await JarvisRepository<Int>(cache: cache, kind: kind, scope: scope) { _ in
                    kind == .factory ? .modified(1, validator: "older") : .notModified
                }.resolve(force: true)
            }
            try await write.wait()
            let removal = Task {
                if kind == .notifications { await cache.invalidate(kind: kind) }
                else { await cache.invalidateAll(kind: kind == .tasks ? .notes : .factory) }
            }
            let early = try? await withDeadline(.milliseconds(50)) { await removal.value; return true }
            XCTAssertNil(early)
            write.open()
            await removal.value
            let old = await page.value
            XCTAssertTrue(old.superseded)
            let stored = await storage.base.read(account: "one", key: key)
            XCTAssertNil(stored)
        }
    }

    func testOverlappingRemovalsFinishingInReverseOrderKeepTheReplacement() async throws {
        let key = Gate(), group = Gate()
        defer { key.open(); group.open() }
        let storage = Storage([.key: key, .group: group])
        let cache = JarvisCache(storage: storage)
        await cache.bind(account: "one")
        let single = Task { await cache.invalidate(kind: .settings) }
        try await key.wait()
        let all = Task { await cache.invalidateAll(kind: .settings) }
        try await group.wait()
        group.open()
        await all.value
        let page = Task {
            await JarvisRepository<Int>(cache: cache, kind: .settings) { _ in
                .modified(2, validator: "new")
            }.resolve()
        }
        let early = try? await withDeadline(.milliseconds(50)) { await page.value }
        XCTAssertNil(early)
        key.open()
        await single.value
        let result = await page.value
        XCTAssertEqual(result.value, 2)
        await checkWarm(cache, storage, .settings)
    }

    func testLate304AndRepeatedClearCannotResurrectOldDataOrEraseNewSession() async throws {
        for owner in ["one", "two"] {
            let write = Gate(), clear = Gate()
            defer { write.open(); clear.open() }
            let storage = Storage([.write: write, .clear: clear])
            let cache = JarvisCache(storage: storage)
            await cache.bind(account: "one")
            await storage.base.write(Self.old, account: "one", key: "settings")
            await storage.base.write(Self.old, account: "one", key: "notifications")
            let retiring = Task {
                await JarvisRepository<Int>(cache: cache, kind: .settings) { _ in .notModified }.resolve(force: true)
            }
            try await write.wait()
            let reset = Task {
                if owner == "one" { await cache.clear() }
                else { await cache.bind(account: owner) }
            }
            try await withDeadline(.seconds(2)) {
                while await cache.currentAccount == "one" { try Task.checkCancellation(); await Task.yield() }
            }
            write.open()
            try await clear.wait()
            let old = await retiring.value
            XCTAssertNil(old.value)
            if owner == "one" { try await withDeadline(.seconds(2)) { await cache.clear() } }
            await cache.bind(account: owner)
            guard let session = await cache.session() else { return XCTFail("Missing new session") }
            let replacement = Task {
                await cache.write(data: Data("2".utf8), validator: "new", key: "settings", session: session)
            }
            let early = try? await withDeadline(.milliseconds(50)) { await replacement.value; return true }
            XCTAssertNil(early)
            reset.cancel()
            clear.open()
            await reset.value
            await replacement.value
            let sentinel = await storage.base.read(account: "one", key: "notifications")
            XCTAssertNil(sentinel)
            if owner != "one" {
                let previous = await storage.base.read(account: "one", key: "settings")
                XCTAssertNil(previous)
            }
            await checkWarm(cache, storage, .settings, account: owner)
        }
    }
}

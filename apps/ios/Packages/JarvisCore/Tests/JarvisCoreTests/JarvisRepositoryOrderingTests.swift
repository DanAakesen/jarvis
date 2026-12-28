import XCTest
@testable import JarvisCore

final class JarvisRepositoryOrderingTests: XCTestCase {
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

    private static func pins(_ names: [String], at time: Date, after earlier: JarvisTaskPinArrivals = .init())
        -> JarvisTaskPinArrivals {
        var arrivals = earlier
        arrivals.pinsChanged(to: names.map { task($0).pinKey }, at: time)
        return arrivals
    }

    /// The names of the first tasks of each answer a page sees, in order.
    private static func visit(
        _ repository: JarvisRepository<VaultTaskList>, _ arrivals: JarvisTaskPinArrivals = .init()
    ) async -> [[String]] {
        var seen: [[String]] = []
        for await update in repository.updates(newerThan: { arrivals.readNeeded(for: $0.items) }) {
            let value: VaultTaskList? = switch update {
            case .cached(let value, _): value
            case .fresh(let value): value
            case .failed, .refreshing: nil
            }
            guard let value else { continue }
            let names = value.items.map(\.id).filter { !$0.hasPrefix("filler") }
            if seen.last != names { seen.append(names) }
        }
        return seen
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
        let running = Task { await Self.visit(repository) }
        try await gate.wait()
        // Two pins arrive back to back while that read is still on its way.
        let first = Self.pins(["first"], at: clock.advance())
        let second = Self.pins(["first", "second"], at: clock.advance(), after: first)
        let onePin = Task { await Self.visit(repository, first) }
        let twoPins = Task { await Self.visit(repository, second) }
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
        let running = Task { await Self.visit(repository) }
        try await gate.wait()
        let pinned = Self.pins(["new"], at: clock.advance())
        let joining = Task { await Self.visit(repository, pinned) }
        _ = try? await withDeadline(.milliseconds(50)) { await running.value }
        gate.open()

        let seen = await joining.value
        XCTAssertEqual(seen, [["new"]])
        _ = await running.value
        let count = await calls.count
        XCTAssertEqual(count, 1)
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
        let prefetch = Task { await Self.visit(repository) }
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
        let running = Task { await Self.visit(repository) }
        try await gate.wait()
        let pinned = Self.pins(["windows"], at: clock.advance())
        let waiting = Task { await Self.visit(repository, pinned) }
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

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

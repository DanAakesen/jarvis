import Foundation
#if canImport(os)
import os
#endif

/// The kinds of cached data and how long each stays fresh. Within the window no request is made; after it the cached
/// value is shown and refreshed in the background.
public enum JarvisRepositoryKind: String, CaseIterable, Sendable {
    case notes, tasks, calendar, factory, usage, status, proactive, health, settings, notifications, workspaces

    public var freshness: Duration {
        switch self {
        case .calendar: .seconds(120)
        case .notes: .zero // Chat, Voice and Obsidian can write outside the Notes screen.
        case .tasks: .seconds(300)
        case .factory: .seconds(60)
        case .usage: .seconds(120)
        case .status: .zero
        case .proactive: .seconds(120)
        case .health: .seconds(300)
        case .settings: .seconds(600)
        case .notifications: .seconds(30)
        case .workspaces: .seconds(60)
        }
    }

    /// The longest one refresh may take before the page shows its error state and offers a retry.
    public static let refreshTimeout: Duration = .seconds(20)

    /// Whether a page open since `leftAt` must read everything again on return: it was away as long as its reads stay
    /// fresh, or a new day began. A shorter absence keeps what it shows.
    public func isOutdated(leftAt: Date, now: Date, calendar: Calendar) -> Bool {
        let parts = freshness.components
        return now < leftAt || now.timeIntervalSince(leftAt) >= Double(parts.seconds) || !calendar.isDate(leftAt, inSameDayAs: now)
    }

    /// The storage key for one kind and an optional scope (a project, a period, a folder).
    public func key(scope: String = "") -> String {
        scope.isEmpty ? rawValue : "\(rawValue):\(scope)"
    }
}

/// What a fetch returned: a new value (with the server validator, if any) or "not modified" for a conditional request.
public enum JarvisFetchResult<Value: Sendable>: Sendable {
    case modified(Value, validator: String?)
    case notModified
}

/// A temporary failure can keep the previous answer. An explicit refusal or deletion withdraws it,
/// including from a page that already received the cached update.
public enum JarvisReadFailure {
    public static func withdrawsValue(_ error: any Error) -> Bool {
        switch error {
        case JarvisClientError.signInRequired, JarvisClientError.notOwner,
             JarvisClientError.httpStatus(401), JarvisClientError.httpStatus(403),
             JarvisClientError.httpStatus(404), JarvisClientError.httpStatus(410),
             JarvisSettingsClientError.signInRequired, JarvisSettingsClientError.notOwner,
             JarvisSettingsClientError.notFound, JarvisNotesClientError.noteNotFound,
             WorkspacesClientError.itemNotFound, JarvisFactoryClientError.taskNotFound:
            true
        default:
            false
        }
    }

    /// The server refused or removed the value itself, so counts taken from it go too. A lapsed sign-in keeps them for
    /// the same owner.
    public static func confirmsLoss(_ error: any Error) -> Bool {
        withdrawsValue(error) && error as? JarvisClientError != .signInRequired
    }
}

/// One state a screen sees while a repository loads. A failure carries the last usable value, if any.
public enum JarvisRepositoryUpdate<Value: Sendable>: Sendable {
    case cached(Value, isStale: Bool)
    case refreshing
    case fresh(Value)
    case failed(any Error, cached: Value?)
}

/// The outcome of `JarvisRepository.resolve`: the best value available and, when the refresh failed, why.
public struct JarvisResolved<Value: Sendable>: Sendable {
    public let value: Value?
    public let error: (any Error)?
    /// The entry was invalidated while this refresh ran (a write elsewhere changed the data), so the result was dropped
    /// and `value` is at most the value cached before. Asking again reads the changed data.
    public let superseded: Bool
    /// When the request behind `value` began; nil for a copy read without one.
    public let askedAt: Date?

    public init(value: Value?, error: (any Error)?, superseded: Bool = false, askedAt: Date? = nil) {
        self.value = value
        self.error = error
        self.superseded = superseded
        self.askedAt = askedAt
    }
}

/// A saved read, or entries a write elsewhere dropped, which hold nothing until read again.
public enum JarvisCacheChange: Equatable, Sendable {
    case stored(JarvisRepositoryKind)
    case dropped(JarvisRepositoryKind)
}

/// Owns the per-account cache. Switching account or signing out removes everything stored for the previous account.
public actor JarvisCache {
    private let storage: any JarvisCacheStorage
    private let now: @Sendable () -> Date
    private var account: String?
    private var generation = UUID()
    private var revisions: [String: UUID] = [:]
    // Revisions are unique per account and scope. Only identical, automatic reads may share a task.
    fileprivate struct RefreshID: Hashable {
        let revision: UUID
        let valueType: ObjectIdentifier
        let timeout: Duration
    }
    private struct Pending {
        var task: Task<any Sendable, any Error>?
        var startedAt = Date.distantPast
        var readers: Set<UUID> = []
    }
    private var pending: [RefreshID: Pending] = [:]
    private var mutations: [Task<Void, Never>: StorageMutation] = [:]
    private var observers: [(kinds: Set<JarvisRepositoryKind>, tell: @Sendable (JarvisCacheChange) -> Void)] = []

    public init(storage: any JarvisCacheStorage, now: @escaping @Sendable () -> Date = { Date() }) {
        self.storage = storage
        self.now = now
    }

    public var currentAccount: String? { account }

    /// Told what of these kinds was saved or dropped, so a figure counted from it can be counted again.
    public func observe(
        _ kinds: Set<JarvisRepositoryKind>, _ observer: @escaping @Sendable (JarvisCacheChange) -> Void
    ) {
        observers.append((kinds, observer))
    }

    private func observed(_ kind: JarvisRepositoryKind) -> Bool {
        observers.contains { $0.kinds.contains(kind) }
    }

    private func announce(_ change: JarvisCacheChange, of kind: JarvisRepositoryKind) {
        for observer in observers where observer.kinds.contains(kind) { observer.tell(change) }
    }

    private static func kind(of key: String) -> JarvisRepositoryKind? {
        JarvisRepositoryKind(rawValue: String(key.prefix { $0 != ":" }))
    }

    /// Binds the cache to the signed-in account. A different account clears all cached data first.
    public func bind(account newAccount: String) async {
        if account != newAccount {
            cancelPending()
            generation = UUID()
            revisions.removeAll()
            let hadAccount = account != nil
            account = newAccount
            if hadAccount { await persist(.clear) }
        }
    }

    /// Sign-out: drop every cached entry and the account binding.
    public func clear() async {
        cancelPending()
        generation = UUID()
        revisions.removeAll()
        account = nil
        await persist(.clear)
    }

    func session() -> UUID? { account == nil ? nil : generation }

    func isCurrent(_ session: UUID) -> Bool { account != nil && generation == session }

    func revision(for key: String, replacingFor session: UUID? = nil) -> UUID {
        if let revision = revisions[key] {
            guard let session, isCurrent(session) else { return revision }
            // A pull or change event must not join an earlier read or let it write over the new answer.
            cancelPending(revision: revision)
        }
        let revision = UUID()
        revisions[key] = revision
        return revision
    }

    func isCurrent(_ session: UUID, key: String, revision: UUID) -> Bool {
        isCurrent(session) && revisions[key] == revision
    }

    // Register before reading storage. Even a very fast refresh must stay available until every
    // concurrent reader has decided whether its copy needs refreshing.
    fileprivate func join(_ id: RefreshID, reader: UUID) {
        pending[id, default: Pending()].readers.insert(reader)
    }

    /// Joins the running request for `id`, or starts one, and returns its outcome with when it began. With `after`,
    /// a request that began earlier is only waited for, and the next one is started or joined.
    fileprivate func sharedRefresh<Value: Sendable>(
        _ id: RefreshID, after: Date?, operation: @escaping @Sendable (_ requestedAt: Date) async throws -> Value
    ) async throws -> (Result<Value, any Error>, startedAt: Date) {
        if let after, let entry = pending[id], let earlier = entry.task, entry.startedAt < after {
            _ = await earlier.result
            if pending[id]?.task == earlier { pending[id]?.task = nil }
        }
        guard var entry = pending[id], !Task.isCancelled else { throw CancellationError() }
        if entry.task == nil {
            let requestedAt = now()
            entry.startedAt = requestedAt
            entry.task = Task<any Sendable, any Error> { try await operation(requestedAt) }
            pending[id] = entry
        }
        guard let task = entry.task else { throw JarvisClientError.networkFailure }
        let outcome: Result<Value, any Error> = await task.result.flatMap { raw in
            (raw as? Value).map { .success($0) } ?? .failure(JarvisClientError.networkFailure)
        }
        return (outcome, entry.startedAt)
    }

    fileprivate func leave(_ id: RefreshID, reader: UUID) {
        guard pending[id]?.readers.remove(reader) != nil, pending[id]?.readers.isEmpty == true else { return }
        pending.removeValue(forKey: id)?.task?.cancel()
    }

    private func cancelPending(revision: UUID? = nil) {
        for id in pending.keys where revision == nil || id.revision == revision {
            pending.removeValue(forKey: id)?.task?.cancel()
        }
    }

    private enum StorageMutation: Sendable {
        case write(account: String, key: String, entry: JarvisCacheEntry)
        case remove(account: String, key: String)
        case removeGroup(account: String, kind: JarvisRepositoryKind)
        case clear

        // A note write can add, remove or move task lines. Their identity includes the source path.
        var derivedKey: String? {
            guard case .removeGroup(_, .notes) = self else { return nil }
            return JarvisRepositoryKind.tasks.key(scope: "open")
        }

        func affects(_ account: String, _ key: String) -> Bool {
            switch self {
            case .write(let owner, let target, _), .remove(let owner, let target):
                owner == account && target == key
            case .removeGroup(let owner, let kind):
                owner == account && (key.hasPrefix(kind.rawValue) || key == derivedKey)
            case .clear:
                true
            }
        }

        func waitsFor(_ prior: Self) -> Bool {
            if case .write(let account, let key, _) = self { return prior.affects(account, key) }
            if case .write(let account, let key, _) = prior { return affects(account, key) }
            return false // Removals can overlap. A later write waits for all matching removals.
        }
    }

    // Actor scheduling can let a higher-priority storage call overtake a queued one. Register
    // each change before suspending and capture only its predecessors, so waits cannot form a cycle.
    private func persist(_ change: StorageMutation) async {
        let earlier = mutations.compactMap { change.waitsFor($0.value) ? $0.key : nil }
        let operation = Task { [storage] in
            for task in earlier { await task.value }
            switch change {
            case .write(let account, let key, let entry):
                await storage.write(entry, account: account, key: key)
            case .remove(let account, let key):
                await storage.remove(account: account, key: key)
            case .removeGroup(let account, let kind):
                if let key = change.derivedKey { await storage.remove(account: account, key: key) }
                await storage.remove(account: account, keyPrefix: kind.rawValue)
            case .clear:
                await storage.removeAll()
            }
        }
        mutations[operation] = change
        await operation.value
        mutations[operation] = nil
    }

    func read(_ key: String, session expectedSession: UUID? = nil) async -> JarvisCacheEntry? {
        let session = expectedSession ?? generation
        guard let account, isCurrent(session) else { return nil }
        for (task, change) in mutations where change.affects(account, key) { await task.value }
        guard isCurrent(session), !Task.isCancelled else { return nil }
        let entry = await storage.read(account: account, key: key)
        guard isCurrent(session), !Task.isCancelled else { return nil }
        return entry
    }

    /// An entry is stamped with the moment its request began: it holds nothing changed after that for certain.
    func write(
        data: Data, validator: String?, key: String, session: UUID, revision: UUID? = nil, requestedAt: Date? = nil
    ) async {
        guard isCurrent(session), revision == nil || revisions[key] == revision, let account else { return }
        let entry = JarvisCacheEntry(data: data, fetchedAt: requestedAt ?? now(), validator: validator)
        await persist(.write(account: account, key: key, entry: entry))
        // Said only for a save that took: a count of the old copy would undo what the read behind it answered.
        guard let kind = Self.kind(of: key), observed(kind),
              await storage.read(account: account, key: key) == entry else { return }
        announce(.stored(kind), of: kind)
    }

    func touch(_ entry: JarvisCacheEntry, key: String, session: UUID, revision: UUID, requestedAt: Date) async {
        await write(
            data: entry.data, validator: entry.validator, key: key, session: session, revision: revision,
            requestedAt: requestedAt)
    }

    fileprivate func timestamp() -> Date { now() }

    /// Remove the copy before the shared request ends. Readers must receive the refusal once,
    /// without treating it as a new edit and starting another automatic read.
    fileprivate func withdraw(_ key: String, session: UUID, revision: UUID) async {
        guard isCurrent(session, key: key, revision: revision), let account else { return }
        // A dropped notification means a successful write and asks the badge owner to fetch.
        // A refusal must not schedule that fetch.
        await persist(.remove(account: account, key: key))
    }

    /// Drops one entry after a write that changed it, so the next open fetches instead of showing the old list.
    public func invalidate(kind: JarvisRepositoryKind, scope: String = "") async {
        await invalidate(kind.key(scope: scope))
    }

    /// Drops every scope of one kind (for example all note folders after a note was saved).
    public func invalidateAll(kind: JarvisRepositoryKind) async {
        guard let account else { return }
        let change = StorageMutation.removeGroup(account: account, kind: kind)
        for key in Array(revisions.keys) where change.affects(account, key) {
            if let revision = revisions[key] { cancelPending(revision: revision) }
            revisions[key] = UUID()
        }
        await persist(change)
        announce(.dropped(kind), of: kind)
        // A note write can move task lines, so the open tasks were dropped with it.
        if kind == .notes { announce(.dropped(.tasks), of: .tasks) }
    }

    func invalidate(_ key: String) async {
        guard let account else { return }
        if let revision = revisions[key] { cancelPending(revision: revision) }
        revisions[key] = UUID()
        await persist(.remove(account: account, key: key))
        if let kind = Self.kind(of: key) { announce(.dropped(kind), of: kind) }
    }

    func age(of entry: JarvisCacheEntry) -> TimeInterval { now().timeIntervalSince(entry.fetchedAt) }
}

/// Stale-while-revalidate access to one data type. Views read from here, never from the network client.
public final class JarvisRepository<Value: Codable & Sendable & Equatable>: Sendable {
    public typealias Fetch = @Sendable (_ validator: String?) async throws -> JarvisFetchResult<Value>
    /// The moment a copy must have been asked for, judged from what it holds; nil when the copy will do.
    public typealias Requirement = @Sendable (Value) -> Date?
    private typealias Sink = @Sendable (JarvisRepositoryUpdate<Value>, _ askedAt: Date?) -> Void

    private let cache: JarvisCache
    private let key: String
    private let freshness: TimeInterval
    private let fetch: Fetch
    private let refreshTimeout: Duration
    private let sharesRefresh: Bool

    /// `refreshTimeout` bounds one refresh whatever the transport does, so a page can never wait forever.
    public init(
        cache: JarvisCache,
        kind: JarvisRepositoryKind,
        scope: String = "",
        refreshTimeout: Duration = JarvisRepositoryKind.refreshTimeout,
        fetch: @escaping Fetch
    ) {
        self.refreshTimeout = refreshTimeout
        self.cache = cache
        self.key = kind.key(scope: scope)
        // Join only scopes that identify the complete request. For example, Notes pins still take a
        // separate set of paths. A forced read replaces the in-flight answer for the same scope.
        self.sharesRefresh = switch (kind, scope) {
        case (.factory, _), (.tasks, "open"), (.notes, "graph"), (.notes, "tree"), (.settings, _),
             (.health, _), (.workspaces, _), (.calendar, _), (.status, _), (.usage, _),
             (.proactive, "status"), (.proactive, "items"): true
        default: false
        }
        let parts = kind.freshness.components
        self.freshness = Double(parts.seconds) + Double(parts.attoseconds) / 1e18
        self.fetch = fetch
    }

    /// Updates for one page open. Fresh cache: one `cached` update and no request. Stale cache: `cached`, then a quiet
    /// refresh. No cache: `refreshing`, then `fresh` or `failed`. `force` (pull to refresh) always refreshes.
    /// `newerThan` wants a copy asked for at or after a moment: an older one is refreshed even while fresh, and unlike
    /// `force` the refresh joins an identical one already running. An answer that began too early is shown and then
    /// asked for once more. With `onlyIfRequired` age never counts, so only that moment (or no copy) makes a request.
    public func updates(
        force: Bool = false, newerThan: Requirement? = nil, onlyIfRequired: Bool = false
    ) -> AsyncStream<JarvisRepositoryUpdate<Value>> {
        AsyncStream { continuation in
            let task = Task {
                await run(force: force, newerThan: newerThan, onlyIfRequired: onlyIfRequired, superseded: nil) {
                    update, _ in continuation.yield(update)
                }
                continuation.finish()
            }
            continuation.onTermination = { _ in task.cancel() }
        }
    }

    /// `updates` with the moment the request behind each value began, so a screen can say how old it is. A slow
    /// answer or a saved copy is never dated by its arrival.
    public func datedUpdates(
        force: Bool = false, newerThan: Requirement? = nil, onlyIfRequired: Bool = false
    ) -> AsyncStream<(update: JarvisRepositoryUpdate<Value>, askedAt: Date?)> {
        dated(force: force, newerThan: newerThan, onlyIfRequired: onlyIfRequired, superseded: nil)
    }

    private func dated(
        force: Bool, newerThan: Requirement?, onlyIfRequired: Bool, superseded: SupersededFlag?,
        revalidate: Bool = false
    ) -> AsyncStream<(update: JarvisRepositoryUpdate<Value>, askedAt: Date?)> {
        AsyncStream { continuation in
            let task = Task {
                await run(
                    force: force, newerThan: newerThan, onlyIfRequired: onlyIfRequired, superseded: superseded,
                    revalidate: revalidate
                ) { continuation.yield(($0, $1)) }
                continuation.finish()
            }
            continuation.onTermination = { _ in task.cancel() }
        }
    }

    /// The cached value without any request, for instant first paint.
    public func cachedValue() async -> Value? {
        guard let session = await cache.session() else { return nil }
        let revision = await cache.revision(for: key)
        guard let entry = await cache.read(key, session: session),
              await cache.isCurrent(session, key: key, revision: revision), !Task.isCancelled else { return nil }
        let value = try? JSONDecoder().decode(Value.self, from: entry.data)
        guard await cache.isCurrent(session, key: key, revision: revision), !Task.isCancelled else { return nil }
        return value
    }

    /// When the request behind the cached copy began; nil without a copy. Makes no request.
    public func cachedAskedAt() async -> Date? {
        guard let session = await cache.session() else { return nil }
        return await cache.read(key, session: session)?.fetchedAt
    }

    /// One-shot access for loaders that assemble several reads into a single screen. `cacheOnly` returns the cached
    /// value without any request (instant first paint). Otherwise the call waits for the refresh and keeps the cached
    /// value when it fails, reporting the failure beside it. `newerThan` refreshes a copy asked for before that moment,
    /// joining an identical read already running.
    /// `revalidate` checks even a young copy, joining a check already in progress. A pull or save uses
    /// `force` when it needs to replace that earlier check.
    public func resolve(
        cacheOnly: Bool = false, force: Bool = false, newerThan: Date? = nil, revalidate: Bool = false
    ) async -> JarvisResolved<Value> {
        if cacheOnly { return JarvisResolved(value: await cachedValue(), error: nil) }
        guard let session = await cache.session() else { return JarvisResolved(value: nil, error: nil) }
        var value: Value?
        var error: (any Error)?
        let superseded = SupersededFlag()
        var required: Requirement?
        var askedAt: Date?
        if let newerThan { required = { (_: Value) -> Date? in newerThan } }
        let stream = dated(
            force: force, newerThan: required, onlyIfRequired: false, superseded: superseded, revalidate: revalidate)
        for await (update, date) in stream {
            switch update {
            case .cached(let cached, _):
                value = cached
                askedAt = date
            case .fresh(let fresh):
                value = fresh
                askedAt = date
                error = nil
            case .refreshing:
                break
            case .failed(let failure, let cached):
                if JarvisReadFailure.withdrawsValue(failure) {
                    value = nil
                    askedAt = nil
                } else if let cached {
                    value = cached
                    askedAt = date
                }
                error = failure
            }
        }
        // A logout can end the stream after it emitted the old account's cached copy.
        guard await cache.isCurrent(session), !Task.isCancelled else { return JarvisResolved(value: nil, error: nil) }
        return JarvisResolved(value: value, error: error, superseded: superseded.isSet, askedAt: askedAt)
    }

    /// Marks the entry out of date (foreground, push notification) while keeping it for display.
    public func invalidate() async {
        await cache.invalidate(key)
    }

    private func run(
        force: Bool, newerThan: Requirement?, onlyIfRequired: Bool, superseded: SupersededFlag?,
        revalidate: Bool = false, send: @escaping Sink
    ) async {
        let signpost = JarvisSignpost.begin("open", key)
        defer { JarvisSignpost.end("open", signpost) }
        guard let session = await cache.session(), !Task.isCancelled else { return }
        // A live page must not interpret a superseded stream as an empty or successful load.
        // Rejoin the replacement without forcing another read. One-shot callers handle supersession themselves.
        var replace = force
        while !Task.isCancelled {
            let change = superseded ?? (sharesRefresh ? SupersededFlag() : nil)
            await readRevision(
                session, force: replace || revalidate, replace: replace,
                newerThan: newerThan, onlyIfRequired: onlyIfRequired, superseded: change,
                send: send)
            guard superseded == nil, change?.isSet == true, await cache.isCurrent(session) else { return }
            replace = false
        }
    }

    private func readRevision(
        _ session: UUID, force: Bool, replace: Bool, newerThan: Requirement?, onlyIfRequired: Bool, superseded: SupersededFlag?,
        send: @escaping Sink
    ) async {
        let revision = await cache.revision(for: key, replacingFor: sharesRefresh && replace ? session : nil)
        let id = JarvisCache.RefreshID(revision: revision, valueType: ObjectIdentifier(Value.self), timeout: refreshTimeout)
        guard sharesRefresh else {
            await read(
                session, id: id, force: force, newerThan: newerThan, onlyIfRequired: onlyIfRequired,
                superseded: superseded, send: send)
            return
        }
        let reader = UUID()
        await cache.join(id, reader: reader)
        await withTaskCancellationHandler {
            await read(
                session, id: id, force: force, newerThan: newerThan, onlyIfRequired: onlyIfRequired,
                superseded: superseded, send: send)
        } onCancel: { [cache] in
            Task { await cache.leave(id, reader: reader) }
        }
        await cache.leave(id, reader: reader)
    }

    /// `after` marks the one follow-up of a read whose answer began before what `newerThan` asked for.
    private func read(
        _ session: UUID, id: JarvisCache.RefreshID, force: Bool, newerThan: Requirement?, onlyIfRequired: Bool,
        after: Date? = nil, superseded: SupersededFlag?, send: @escaping Sink
    ) async {
        let revision = id.revision
        let cache = self.cache
        let key = self.key
        let askedAt = await cache.timestamp()
        /// Whether this run still owns the entry. An entry invalidated under the same account marks the run superseded.
        func stillCurrent() async -> Bool {
            if Task.isCancelled { return false }
            if await cache.isCurrent(session, key: key, revision: revision) { return true }
            if await cache.isCurrent(session) { superseded?.set() }
            return false
        }
        let entry = await cache.read(key, session: session)
        let value = entry.flatMap { try? JSONDecoder().decode(Value.self, from: $0.data) }
        var isFresh = false
        if freshness > 0, let entry, let value {
            let required = after ?? newerThan?(value)
            let age = await cache.age(of: entry)
            isFresh = age >= 0 && (onlyIfRequired || age < freshness) && required.map { entry.fetchedAt >= $0 } != false
        }
        guard await stillCurrent() else { return }
        if let value {
            send(.cached(value, isStale: !isFresh || force), entry?.fetchedAt)
            if isFresh && !force { return }
        } else {
            send(.refreshing, nil)
        }
        let refresh = JarvisSignpost.begin("refresh", key)
        defer { JarvisSignpost.end("refresh", refresh) }
        var began: Date?
        do {
            let validator = value == nil ? nil : entry?.validator
            let operation: @Sendable (Date) async throws -> Value = { [fetch, refreshTimeout] requestedAt in
                let result: JarvisFetchResult<Value>
                do {
                    result = try await withDeadline(refreshTimeout) { try await fetch(validator) }
                } catch {
                    if JarvisReadFailure.withdrawsValue(error) {
                        await cache.withdraw(key, session: session, revision: revision)
                    }
                    throw error
                }
                try Task.checkCancellation()
                switch result {
                case .modified(let fresh, let validator):
                    if let data = try? JSONEncoder().encode(fresh) {
                        await cache.write(
                            data: data, validator: validator, key: key, session: session, revision: revision,
                            requestedAt: requestedAt)
                    }
                    return fresh
                case .notModified:
                    guard let entry, let value else { throw JarvisClientError.networkFailure }
                    await cache.touch(entry, key: key, session: session, revision: revision, requestedAt: requestedAt)
                    return value
                }
            }
            let fresh: Value
            let requestedAt: Date
            if sharesRefresh {
                let (outcome, startedAt) = try await cache.sharedRefresh(id, after: after, operation: operation)
                began = startedAt
                (fresh, requestedAt) = (try outcome.get(), startedAt)
            } else {
                requestedAt = await cache.timestamp()
                fresh = try await operation(requestedAt)
            }
            guard await stillCurrent() else { return }
            send(.fresh(fresh), requestedAt)
            // Only a request begun after that moment can satisfy it, so there is nothing to ask before then.
            if after == nil, let required = newerThan?(fresh), requestedAt < required,
               await cache.timestamp() >= required {
                await read(
                    session, id: id, force: false, newerThan: newerThan, onlyIfRequired: onlyIfRequired,
                    after: required, superseded: superseded, send: send)
            }
        } catch {
            guard await stillCurrent() else { return }
            if JarvisReadFailure.withdrawsValue(error) {
                send(.failed(error, cached: nil), nil)
                return
            }
            // A request this read only joined, begun before what it needs, says nothing about now: one is made after it.
            var needed: Date?
            if let value { needed = newerThan?(value) } else if newerThan != nil { needed = askedAt }
            if after == nil, let needed, let began, began < min(needed, askedAt) {
                await read(
                    session, id: id, force: false, newerThan: newerThan, onlyIfRequired: onlyIfRequired,
                    after: min(needed, askedAt), superseded: superseded, send: send)
                return
            }
            send(.failed(error, cached: value), entry?.fetchedAt)
        }
    }
}

/// Set once when a refresh finds its entry invalidated under it. Written by the refresh task, read by `resolve`
/// after the stream has ended.
private final class SupersededFlag: @unchecked Sendable {
    private let lock = NSLock()
    private var value = false

    var isSet: Bool { lock.withLock { value } }
    func set() { lock.withLock { value = true } }
}

/// Runs `operation` and gives up with `JarvisClientError.timedOut` once `timeout` has passed, even when the operation
/// ignores cancellation. Cancelling the caller cancels the operation and throws `CancellationError`.
func withDeadline<Result: Sendable>(
    _ timeout: Duration,
    _ operation: @escaping @Sendable () async throws -> Result
) async throws -> Result {
    let race = DeadlineRace<Result>()
    return try await withTaskCancellationHandler {
        try await withCheckedThrowingContinuation { continuation in
            race.start(continuation, timeout: timeout, operation: operation)
        }
    } onCancel: {
        race.finish(.failure(CancellationError()))
    }
}

private final class DeadlineRace<Value: Sendable>: @unchecked Sendable {
    private let lock = NSLock()
    private var continuation: CheckedContinuation<Value, any Error>?
    private var tasks: [Task<Void, Never>] = []
    private var finished = false

    func start(
        _ continuation: CheckedContinuation<Value, any Error>,
        timeout: Duration,
        operation: @escaping @Sendable () async throws -> Value
    ) {
        let alreadyFinished = lock.withLock { () -> Bool in
            if !finished { self.continuation = continuation }
            return finished
        }
        if alreadyFinished {
            continuation.resume(throwing: CancellationError())
            return
        }
        let worker = Task { [self] in
            do { finish(.success(try await operation())) } catch { finish(.failure(error)) }
        }
        let timer = Task { [self] in
            try? await Task.sleep(for: timeout)
            if !Task.isCancelled { finish(.failure(JarvisClientError.timedOut)) }
        }
        let cancelNow = lock.withLock { () -> Bool in
            if !finished { tasks = [worker, timer] }
            return finished
        }
        if cancelNow {
            worker.cancel()
            timer.cancel()
        }
    }

    func finish(_ result: Result<Value, any Error>) {
        let (continuation, tasks) = lock.withLock { () -> (CheckedContinuation<Value, any Error>?, [Task<Void, Never>]) in
            guard !finished else { return (nil, []) }
            finished = true
            defer { self.continuation = nil; self.tasks = [] }
            return (self.continuation, self.tasks)
        }
        tasks.forEach { $0.cancel() }
        continuation?.resume(with: result)
    }
}

/// Lightweight timing around page opens and repository refreshes, visible in Instruments.
/// API: OSSignposter (os).
enum JarvisSignpost {
    #if canImport(os)
    private static let signposter = OSSignposter(subsystem: "dk.jarvis.app", category: "repository")
    typealias State = OSSignpostIntervalState
    static func begin(_ name: StaticString, _ key: String) -> State {
        let kind = String(key.prefix { $0 != ":" })
        return signposter.beginInterval(name, id: signposter.makeSignpostID(), "\(kind, privacy: .public)")
    }
    static func end(_ name: StaticString, _ state: State) {
        signposter.endInterval(name, state)
    }
    #else
    typealias State = Void
    static func begin(_ name: StaticString, _ key: String) {}
    static func end(_ name: StaticString, _ state: State) {}
    #endif
}

/// What one card or list section shows while its repository loads. A failed refresh keeps the last value, so cached
/// data stays on screen and the failure is shown beside it instead of replacing it.
public enum JarvisCardState<Value: Sendable>: Sendable {
    case loading
    case loaded(Value, refreshFailed: Bool)
    case failed(any Error)

    public var value: Value? {
        if case .loaded(let value, _) = self { return value }
        return nil
    }

    public var refreshFailed: Bool {
        if case .loaded(_, let failed) = self { return failed }
        return false
    }

    public var isLoading: Bool {
        if case .loading = self { return true }
        return false
    }

    /// Called when a repository stream ends without ever delivering a value: the section must not stay loading.
    public mutating func finishLoading() {
        if case .loading = self { self = .failed(JarvisClientError.networkFailure) }
    }

    public mutating func apply(_ update: JarvisRepositoryUpdate<Value>) {
        switch update {
        case .cached(let value, _), .fresh(let value):
            self = .loaded(value, refreshFailed: false)
        case .refreshing:
            if case .loaded = self {} else { self = .loading }
        case .failed(let error, let cached):
            if JarvisReadFailure.withdrawsValue(error) {
                self = .failed(error)
            } else if let cached {
                self = .loaded(cached, refreshFailed: true)
            } else if let value {
                self = .loaded(value, refreshFailed: true)
            } else {
                self = .failed(error)
            }
        }
    }
}

import Foundation

/// The Calendar's reads for one signed-in session. A window read once is on screen at once when it comes back, a fresh
/// one is not read again and identical reads share one request. Copies live in memory; the last window shown is also
/// kept in the app cache for a cold or offline start. The app cache decides when they stop counting: another account
/// drops them, and `invalidateAll(kind: .calendar)` (a write elsewhere) makes every one of them stale.
@MainActor
public final class JarvisCalendarWindowStore {
    public static let freshness: TimeInterval = {
        let parts = JarvisRepositoryKind.calendar.freshness.components
        return Double(parts.seconds) + Double(parts.attoseconds) / 1e18
    }()
    /// The window on screen, its neighbours and a few visited before. Older ones are read again.
    public static let capacity = 12

    public struct Copy: Equatable, Sendable {
        public let window: JarvisCalendarWindow
        public let isFresh: Bool
        /// A write, a failed read or time in the background made it untrustworthy, not only old.
        public let isOutdated: Bool
    }

    private struct Key: Hashable, Sendable {
        let range: DateInterval
        let calendars: [String]
    }

    private struct Stored {
        var window: JarvisCalendarWindow
        var isExpired: Bool
        var used: Int
    }

    private static let diskKey = JarvisRepositoryKind.calendar.key(scope: "window")

    /// Called when the account changed or signed out, so whatever is on screen goes too.
    public var onReset: (() -> Void)?

    private let cache: JarvisCache
    private let source: JarvisBackendCalendarSource
    private let now: @Sendable () -> Date
    private let timeout: Duration
    private var copies: [Key: Stored] = [:]
    private var reads: [Key: Task<JarvisCalendarWindow, any Error>] = [:]
    private var calendarList: (list: JarvisCalendarList, readAt: Date)?
    private var calendarRead: Task<JarvisCalendarList, any Error>?
    private var session: UUID?
    private var revision: UUID?
    /// Moves when window reads on their way must not be kept; `drops` moves only when everything is forgotten.
    private var generation = 0
    private var drops = 0
    private var uses = 0

    public init(cache: JarvisCache, source: JarvisBackendCalendarSource,
                now: @escaping @Sendable () -> Date = { Date() },
                timeout: Duration = JarvisRepositoryKind.refreshTimeout) {
        self.cache = cache
        self.source = source
        self.now = now
        self.timeout = timeout
    }

    // MARK: Days

    /// `days` calendar days from the day of `first`, midnight to midnight also across DST and New Year.
    public nonisolated static func span(from first: Date, days: Int, calendar: Calendar) -> DateInterval {
        let start = calendar.startOfDay(for: first)
        return DateInterval(start: start, end: calendar.date(byAdding: .day, value: days, to: start) ?? start)
    }

    /// The windows one `step` of days forward and back from the one at `first`: what a swipe reaches.
    public nonisolated static func neighbours(of first: Date, days: Int, step: Int,
                                              calendar: Calendar) -> [DateInterval] {
        [step, -step].map { offset in
            let start = calendar.date(byAdding: .day, value: offset, to: calendar.startOfDay(for: first)) ?? first
            return span(from: start, days: days, calendar: calendar)
        }
    }

    // MARK: State

    /// Picks up what happened to the app cache since the last look, without a request.
    public func sync() async {
        let currentSession = await cache.session()
        var currentRevision: UUID?
        if currentSession != nil { currentRevision = await cache.revision(for: Self.diskKey) }
        if currentSession != session {
            let hadSession = session != nil
            session = currentSession
            revision = currentRevision
            if hadSession { reset() }
        } else if currentRevision != revision {
            revision = currentRevision
            expire()
        }
    }

    /// Copies stay for display, none counts as fresh and a window already on its way is not kept.
    public func expire() {
        cancelWindowReads()
        for key in copies.keys { copies[key]?.isExpired = true }
    }

    /// Another account or lost access: nothing read so far is kept or shown.
    public func reset() {
        drop()
        onReset?()
    }

    public func cancelReads() {
        cancelWindowReads()
        calendarRead?.cancel()
        calendarRead = nil
    }

    private func cancelWindowReads() {
        generation += 1
        for task in reads.values { task.cancel() }
        reads.removeAll()
    }

    private func drop() {
        drops += 1
        cancelReads()
        copies.removeAll()
        calendarList = nil
    }

    // MARK: Calendars

    public var calendarsAreFresh: Bool {
        calendarList.map { isFresh($0.readAt) } ?? false
    }

    /// The calendar list, read only when the held one is not fresh (or `force`). Identical reads share one request.
    public func calendars(force: Bool = false) async throws -> JarvisCalendarList {
        await sync()
        if !force, let held = calendarList, isFresh(held.readAt) { return held.list }
        let account = drops
        let result = await (calendarRead ?? startCalendarRead()).result
        await sync()
        guard drops == account || isAccessLoss(result) else { throw CancellationError() }
        return try result.get()
    }

    private func startCalendarRead() -> Task<JarvisCalendarList, any Error> {
        let account = drops
        let requestedAt = now()
        let task = Task { [source, timeout] () throws -> JarvisCalendarList in
            do {
                let list = try await withDeadline(timeout) { try await source.calendars() }
                try Task.checkCancellation()
                if account == drops {
                    calendarRead = nil
                    if session != nil { calendarList = (list, requestedAt) }
                }
                return list
            } catch {
                if account == drops {
                    calendarRead = nil
                    if case JarvisCalendarSourceError.accessLost = error { drop() }
                }
                throw error
            }
        }
        calendarRead = task
        return task
    }

    // MARK: Windows

    /// The best copy of these days, without waiting: a fresh one first, else the newest read. A wider window that was
    /// read completely answers for the days inside it.
    public func snapshot(range: DateInterval, calendarIds: [String]) -> Copy? {
        var best: (key: Key, rank: (Int, Date), window: JarvisCalendarWindow)?
        for (key, stored) in copies where key.calendars == calendarIds {
            guard key.range == range || (contains(key.range, range) && stored.window.isComplete) else { continue }
            let trust = stored.isExpired ? 0 : (isFresh(stored.window.readAt) ? 2 : 1)
            let rank = (trust, stored.window.readAt)
            if best.map({ rank > $0.rank }) ?? true { best = (key, rank, stored.window) }
        }
        guard let best else { return nil }
        uses += 1
        copies[best.key]?.used = uses
        let window = best.key.range == range ? best.window : best.window.clipped(to: range)
        return Copy(window: window, isFresh: best.rank.0 == 2, isOutdated: best.rank.0 == 0)
    }

    /// For a cold or offline start: the window kept in the app cache, as a copy that is never fresh.
    public func restore(range: DateInterval, calendarIds: [String]) async {
        await sync()
        let key = Key(range: range, calendars: calendarIds)
        guard let session, copies[key] == nil else { return }
        let started = generation
        guard let entry = await cache.read(Self.diskKey, session: session),
              let window = try? JSONDecoder().decode(JarvisCalendarWindow.self, from: entry.data),
              window.matches(range: range, calendars: calendarIds),
              started == generation, copies[key] == nil else { return }
        keep(key, window, isExpired: true)
    }

    /// The window, read only when no fresh copy covers it (or `force`). A read already on its way is joined. An answer
    /// that began before a write is read again, and one for another account is never returned.
    public func read(range: DateInterval, calendarIds: [String], force: Bool = false,
                     keptForNextStart: Bool = false) async throws -> JarvisCalendarWindow {
        let key = Key(range: range, calendars: calendarIds)
        var force = force
        await sync()
        let account = session
        while true {
            try Task.checkCancellation()
            if !force, let copy = snapshot(range: range, calendarIds: calendarIds), copy.isFresh {
                return copy.window
            }
            let started = generation
            let result = await (reads[key] ?? start(key)).result
            await sync()
            try Task.checkCancellation()
            guard session == account else { throw CancellationError() }
            if isAccessLoss(result) { return try result.get() }
            guard started == generation else {
                force = false
                continue
            }
            let window = try result.get()
            if keptForNextStart { await keepForNextStart(window) }
            return window
        }
    }

    /// Reads ahead, one at a time, the windows that are not held or are outdated; an older copy is refreshed when it is
    /// shown. Stops at the first failure.
    public func warm(_ ranges: [DateInterval], calendarIds: [String]) async throws {
        for range in ranges {
            await sync()
            try Task.checkCancellation()
            if let copy = snapshot(range: range, calendarIds: calendarIds), !copy.isOutdated { continue }
            _ = try await read(range: range, calendarIds: calendarIds)
        }
    }

    // MARK: Private

    private func start(_ key: Key) -> Task<JarvisCalendarWindow, any Error> {
        let started = generation
        let requestedAt = now()
        let task = Task { [source, timeout] () throws -> JarvisCalendarWindow in
            do {
                let page = try await withDeadline(timeout) {
                    try await source.fetch(from: key.range.start, to: key.range.end, calendarIds: key.calendars)
                }
                try Task.checkCancellation()
                let window = JarvisCalendarWindow(
                    range: key.range, calendars: key.calendars, page: page, readAt: requestedAt)
                if started == generation {
                    reads[key] = nil
                    if session != nil { keep(key, window, isExpired: false) }
                }
                return window
            } catch {
                if started == generation { failed(key, error) }
                throw error
            }
        }
        reads[key] = task
        return task
    }

    private func failed(_ key: Key, _ error: any Error) {
        reads[key] = nil
        if case JarvisCalendarSourceError.accessLost = error {
            drop()
            return
        }
        // After a failed read no older copy of these days counts as fresh, so the next look asks again.
        for (other, _) in copies where other.calendars == key.calendars && contains(other.range, key.range) {
            copies[other]?.isExpired = true
        }
    }

    private func keep(_ key: Key, _ window: JarvisCalendarWindow, isExpired: Bool) {
        uses += 1
        copies[key] = Stored(window: window, isExpired: isExpired, used: uses)
        while copies.count > Self.capacity, let oldest = copies.min(by: { $0.value.used < $1.value.used }) {
            copies[oldest.key] = nil
        }
    }

    private func keepForNextStart(_ window: JarvisCalendarWindow) async {
        guard let session, let revision, let data = try? JSONEncoder().encode(window) else { return }
        await cache.write(data: data, validator: nil, key: Self.diskKey, session: session, revision: revision,
                          requestedAt: window.readAt)
    }

    private func isFresh(_ readAt: Date) -> Bool { now().timeIntervalSince(readAt) < Self.freshness }

    private func contains(_ outer: DateInterval, _ inner: DateInterval) -> Bool {
        outer.start <= inner.start && outer.end >= inner.end
    }

    private func isAccessLoss<Value>(_ result: Result<Value, any Error>) -> Bool {
        guard case .failure(let error) = result else { return false }
        if case JarvisCalendarSourceError.accessLost = error { return true }
        return false
    }
}

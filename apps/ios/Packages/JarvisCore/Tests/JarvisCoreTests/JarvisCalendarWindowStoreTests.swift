import Foundation
import XCTest
@testable import JarvisCore

@MainActor
final class JarvisCalendarWindowStoreTests: XCTestCase {
    private var calendar: Calendar {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "Europe/Copenhagen")!
        return calendar
    }

    private func day(_ year: Int, _ month: Int, _ day: Int) -> Date {
        calendar.date(from: DateComponents(year: year, month: month, day: day))!
    }

    private func fiveDays(_ first: Date) -> DateInterval {
        JarvisCalendarWindowStore.span(from: first, days: 5, calendar: calendar)
    }

    private func fiveDayNeighbours(_ first: Date) -> [DateInterval] {
        JarvisCalendarWindowStore.neighbours(of: first, days: 5, step: 5, calendar: calendar)
    }

    private func makeSource(_ backend: DelayedCalendarBackend) throws -> JarvisBackendCalendarSource {
        JarvisBackendCalendarSource(client: try JarvisClient(
            configuration: JarvisClientConfiguration(
                baseURL: URL(string: "https://api.example.invalid/api")!, retryPolicy: .init(maximumRetries: 0)
            ),
            transport: backend, tokenStore: CalendarStoreTokenStore(), accessTokenProvider: CalendarStoreTokenProvider()
        ))
    }

    private func makeStore(
        _ backend: DelayedCalendarBackend, cache: JarvisCache, clock: CalendarStoreClock = CalendarStoreClock()
    ) async throws -> JarvisCalendarWindowStore {
        await cache.bind(account: "owner")
        return JarvisCalendarWindowStore(cache: cache, source: try makeSource(backend), now: { clock.now })
    }

    private func makeCache() -> JarvisCache { JarvisCache(storage: JarvisInMemoryCacheStorage()) }

    /// What the page does for the window it shows: the held copy at once, then the read, then the neighbours.
    private func show(
        _ store: JarvisCalendarWindowStore, _ range: DateInterval, warming neighbours: [DateInterval]
    ) async throws -> (hadLoader: Bool, window: JarvisCalendarWindow) {
        await store.sync()
        let hadLoader = store.snapshot(range: range, calendarIds: ["primary"]) == nil
        let window = try await store.read(range: range, calendarIds: ["primary"], keptForNextStart: true)
        try await store.warm(neighbours, calendarIds: ["primary"])
        return (hadLoader, window)
    }

    private func days(of window: JarvisCalendarWindow) -> [String] {
        window.page.entries.map(\.id)
    }

    func testAgendaReturnsAtOnceAndTheDayViewSwipesWithoutAnyRead() async throws {
        let backend = DelayedCalendarBackend(calendar: calendar)
        let clock = CalendarStoreClock()
        let store = try await makeStore(backend, cache: makeCache(), clock: clock)
        let agenda = JarvisCalendarWindowStore.span(from: day(2026, 12, 21), days: 14, calendar: calendar)
        let weeks = JarvisCalendarWindowStore.neighbours(
            of: day(2026, 12, 21), days: 14, step: 7, calendar: calendar)

        _ = try await store.calendars()
        let opened = try await show(store, agenda, warming: weeks)
        XCTAssertTrue(opened.hadLoader)
        var requests = await backend.requests
        XCTAssertEqual(requests, [
            "calendars", "events 12-21..01-04", "events 12-28..01-11", "events 12-14..12-28",
        ])

        clock.advance(100)
        XCTAssertTrue(store.calendarsAreFresh)
        let back = try await show(store, agenda, warming: weeks)
        XCTAssertFalse(back.hadLoader)
        // Agenda to the five-day view, then A, B, C, B, A, B over New Year: every set of days is already held.
        for first in [23, 28, 33, 28, 23, 28].map({ day(2026, 12, $0) }) {
            let shown = try await show(store, fiveDays(first), warming: fiveDayNeighbours(first))
            XCTAssertFalse(shown.hadLoader)
            XCTAssertEqual(days(of: shown.window).first, DelayedCalendarBackend.id(first, calendar))
            XCTAssertEqual(days(of: shown.window).count, 5)
        }
        // Only the set beyond the last one visited is read ahead.
        requests = await backend.requests
        XCTAssertEqual(Array(requests.dropFirst(4)), ["events 01-07..01-12"])

        clock.advance(30)
        let stale = try XCTUnwrap(store.snapshot(range: agenda, calendarIds: ["primary"]))
        XCTAssertFalse(stale.isFresh)
        await backend.hold()
        let refresh = Task { try await self.show(store, agenda, warming: weeks) }
        await backend.waitForRequests(6)
        // The earlier copy stays on screen while the quiet read is on its way.
        XCTAssertEqual(store.snapshot(range: agenda, calendarIds: ["primary"])?.window, stale.window)
        await backend.release()
        let refreshed = try await refresh.value
        XCTAssertFalse(refreshed.hadLoader)
        // Old neighbours are left until they are shown.
        requests = await backend.requests
        XCTAssertEqual(requests.count, 6)
    }

    func testSwipingUnreadFiveDaysBackAndForthReadsEachSetOnce() async throws {
        let backend = DelayedCalendarBackend(calendar: calendar)
        let store = try await makeStore(backend, cache: makeCache())
        let weekA = day(2026, 12, 23)
        let weekB = day(2026, 12, 28)
        let weekC = day(2027, 1, 2)

        var loaders = 0
        for first in [weekA, weekB, weekC, weekB, weekA, weekB] {
            let shown = try await show(store, fiveDays(first), warming: fiveDayNeighbours(first))
            if shown.hadLoader { loaders += 1 }
            XCTAssertEqual(days(of: shown.window).first, DelayedCalendarBackend.id(first, calendar))
            XCTAssertEqual(days(of: shown.window).count, 5)
        }

        XCTAssertEqual(loaders, 1)
        var requests = await backend.requests
        XCTAssertEqual(requests, [
            "events 12-23..12-28", "events 12-28..01-02", "events 12-18..12-23", "events 01-02..01-07",
            "events 01-07..01-12",
        ])

        // After a write the neighbours are read again before anyone swipes to them.
        store.expire()
        _ = try await show(store, fiveDays(weekB), warming: fiveDayNeighbours(weekB))
        requests = await backend.requests
        XCTAssertEqual(requests.suffix(3), ["events 12-28..01-02", "events 01-02..01-07", "events 12-23..12-28"])
    }

    func testSwipingFasterThanTheNetworkSharesReadsAndNeverShowsAnotherWeek() async throws {
        let backend = DelayedCalendarBackend(calendar: calendar)
        let store = try await makeStore(backend, cache: makeCache())
        let weekB = day(2027, 3, 24)
        let weekC = day(2027, 3, 29)
        await backend.hold()

        let first = Task { try await store.read(range: self.fiveDays(weekB), calendarIds: []) }
        await backend.waitForRequests(1)
        let second = Task { try await store.read(range: self.fiveDays(weekC), calendarIds: []) }
        await backend.waitForRequests(2)
        first.cancel()
        let again = Task { try await store.read(range: self.fiveDays(weekB), calendarIds: []) }
        try await Task.sleep(for: .milliseconds(50))
        XCTAssertNil(store.snapshot(range: fiveDays(weekB), calendarIds: []))
        await backend.release()

        let b = try await again.value
        let c = try await second.value
        do {
            _ = try await first.value
            XCTFail("A cancelled read answered")
        } catch is CancellationError {}
        // The first week crosses the start of summer time (28 March 2027); each keeps its own five days.
        XCTAssertEqual(days(of: b), (0..<5).map { "e-03-\(24 + $0)" })
        XCTAssertEqual(days(of: c), ["e-03-29", "e-03-30", "e-03-31", "e-04-01", "e-04-02"])
        let count = await backend.requests.count
        XCTAssertEqual(count, 2)
    }

    func testAWriteElsewhereKeepsTheCopyOnScreenAndDropsTheAnswerThatBeganBeforeIt() async throws {
        let backend = DelayedCalendarBackend(calendar: calendar)
        let cache = makeCache()
        let store = try await makeStore(backend, cache: cache)
        let range = fiveDays(day(2026, 10, 23))
        _ = try await store.read(range: range, calendarIds: [])
        await backend.hold()
        let reading = Task { try await store.read(range: range, calendarIds: [], force: true) }
        await backend.waitForRequests(2)

        await cache.invalidateAll(kind: .calendar)
        await backend.setTitle("Moved")
        await store.sync()
        let shown = try XCTUnwrap(store.snapshot(range: range, calendarIds: []))
        XCTAssertFalse(shown.isFresh)
        XCTAssertEqual(shown.window.page.entries.first?.title, "Event")
        await backend.release()

        let answer = try await reading.value
        XCTAssertEqual(answer.page.entries.first?.title, "Moved")
        XCTAssertEqual(store.snapshot(range: range, calendarIds: [])?.window.page.entries.first?.title, "Moved")
        let count = await backend.requests.count
        XCTAssertEqual(count, 3)
    }

    func testAnotherAccountGetsNothingReadForTheFirstOne() async throws {
        let backend = DelayedCalendarBackend(calendar: calendar)
        let cache = makeCache()
        let store = try await makeStore(backend, cache: cache)
        var resets = 0
        store.onReset = { resets += 1 }
        _ = try await store.calendars()
        _ = try await store.read(range: fiveDays(day(2026, 12, 1)), calendarIds: [], keptForNextStart: true)
        await backend.hold()
        let late = Task { try await store.read(range: self.fiveDays(self.day(2026, 12, 6)), calendarIds: []) }
        await backend.waitForRequests(3)

        await cache.clear()
        await cache.bind(account: "owner")
        await store.sync()
        XCTAssertEqual(resets, 1)
        XCTAssertFalse(store.calendarsAreFresh)
        await backend.release()

        do {
            _ = try await late.value
            XCTFail("A late answer crossed the account change")
        } catch is CancellationError {}
        for first in [day(2026, 12, 1), day(2026, 12, 6)] {
            await store.restore(range: fiveDays(first), calendarIds: [])
            XCTAssertNil(store.snapshot(range: fiveDays(first), calendarIds: []))
        }
    }

    func testOfflineKeepsTheCopyAndALaterStartShowsTheStoredWeek() async throws {
        let backend = DelayedCalendarBackend(calendar: calendar)
        let cache = makeCache()
        let store = try await makeStore(backend, cache: cache)
        let range = fiveDays(day(2026, 12, 30))
        _ = try await store.read(range: range, calendarIds: [], keptForNextStart: true)
        await backend.setStatus(nil)

        do {
            _ = try await store.read(range: range, calendarIds: [], force: true)
            XCTFail("Offline read answered")
        } catch JarvisTodayDataError.offline {}
        let kept = try XCTUnwrap(store.snapshot(range: range, calendarIds: []))
        XCTAssertFalse(kept.isFresh)
        XCTAssertEqual(kept.window.page.entries.count, 5)

        let nextStart = try await makeStore(backend, cache: cache)
        await nextStart.restore(range: range, calendarIds: [])
        let restored = try XCTUnwrap(nextStart.snapshot(range: range, calendarIds: []))
        XCTAssertFalse(restored.isFresh)
        XCTAssertEqual(restored.window.page.entries, kept.window.page.entries)
    }

    func testLosingAccessDropsEveryCopy() async throws {
        let backend = DelayedCalendarBackend(calendar: calendar)
        let store = try await makeStore(backend, cache: makeCache())
        let range = fiveDays(day(2026, 12, 1))
        _ = try await store.calendars()
        _ = try await store.read(range: range, calendarIds: [])
        await backend.setStatus(403)

        do {
            _ = try await store.read(range: fiveDays(day(2026, 12, 6)), calendarIds: [])
            XCTFail("A refused read answered")
        } catch JarvisCalendarSourceError.accessLost {}
        XCTAssertNil(store.snapshot(range: range, calendarIds: []))
        XCTAssertFalse(store.calendarsAreFresh)
    }

    func testAWiderWindowAnswersForItsDaysOnlyWhenComplete() async throws {
        let backend = DelayedCalendarBackend(calendar: calendar)
        let store = try await makeStore(backend, cache: makeCache())
        let wide = JarvisCalendarWindowStore.span(from: day(2026, 12, 28), days: 14, calendar: calendar)
        _ = try await store.read(range: wide, calendarIds: [])
        let inside = try XCTUnwrap(store.snapshot(range: fiveDays(day(2026, 12, 31)), calendarIds: []))
        XCTAssertTrue(inside.isFresh)
        XCTAssertEqual(days(of: inside.window), ["e-12-31", "e-01-01", "e-01-02", "e-01-03", "e-01-04"])
        XCTAssertNil(store.snapshot(range: fiveDays(day(2026, 12, 31)), calendarIds: ["work"]))

        await backend.setTruncated(true)
        _ = try await store.read(range: wide, calendarIds: [], force: true)
        XCTAssertNil(store.snapshot(range: fiveDays(day(2026, 12, 31)), calendarIds: []))
    }

    func testOnlyTheLatestWindowsAreKeptAndCalendarReadsAreShared() async throws {
        let backend = DelayedCalendarBackend(calendar: calendar)
        let store = try await makeStore(backend, cache: makeCache())
        await backend.hold()
        let one = Task { try await store.calendars(force: true) }
        await backend.waitForRequests(1)
        let two = Task { try await store.calendars(force: true) }
        try await Task.sleep(for: .milliseconds(50))
        await backend.release()
        _ = try await one.value
        _ = try await two.value
        var count = await backend.requests.count
        XCTAssertEqual(count, 1)

        let firsts = (0...JarvisCalendarWindowStore.capacity).map {
            calendar.date(byAdding: .day, value: 5 * $0, to: day(2027, 1, 1))!
        }
        for first in firsts { _ = try await store.read(range: fiveDays(first), calendarIds: []) }
        XCTAssertNil(store.snapshot(range: fiveDays(firsts[0]), calendarIds: []))
        XCTAssertNotNil(store.snapshot(range: fiveDays(firsts[1]), calendarIds: []))
        count = await backend.requests.count
        XCTAssertEqual(count, 1 + firsts.count)
    }

    func testAnUnansweredSaveMarksTheCalendarAsUntrustedAndARefusedOneDoesNot() async throws {
        let backend = DelayedCalendarBackend(calendar: calendar)
        let source = try makeSource(backend)
        func save() async -> JarvisCalendarEditSession {
            var draft = CalendarEventDraft(start: day(2026, 12, 1))
            draft.title = "Lunch"
            let session = JarvisCalendarEditSession(
                draft: draft, source: source, calendar: calendar, readOnly: false, calendarName: nil,
                onSaved: {}, onDeleted: { _ in }
            )
            _ = await session.save()
            return session
        }
        await backend.setStatus(400)
        let refused = await save()
        XCTAssertFalse(refused.hasUnconfirmedChange)
        await backend.setStatus(nil)
        let unanswered = await save()
        XCTAssertTrue(unanswered.hasUnconfirmedChange)
    }
}

/// A calendar backend that can be held, so reads overlap as on a slow network. Every window holds one event a day.
private actor DelayedCalendarBackend: HTTPTransport {
    private(set) var requests: [String] = []
    private let calendar: Calendar
    private var title = "Event"
    private var status: Int? = 200
    private var truncated = false
    private var isHolding = false
    private var held: [CheckedContinuation<Void, Never>] = []

    init(calendar: Calendar) {
        self.calendar = calendar
    }

    static func id(_ date: Date, _ calendar: Calendar) -> String {
        let parts = calendar.dateComponents([.month, .day], from: date)
        return String(format: "e-%02d-%02d", parts.month ?? 0, parts.day ?? 0)
    }

    func setTitle(_ value: String) { title = value }
    func setStatus(_ value: Int?) { status = value }
    func setTruncated(_ value: Bool) { truncated = value }
    func hold() { isHolding = true }

    func release() {
        isHolding = false
        held.forEach { $0.resume() }
        held.removeAll()
    }

    func waitForRequests(_ count: Int) async {
        for _ in 0..<10_000 where requests.count < count {
            try? await Task.sleep(for: .milliseconds(1))
        }
    }

    func send(_ request: HTTPRequest) async throws -> HTTPResponse {
        let items = URLComponents(url: request.url, resolvingAgainstBaseURL: false)?.queryItems ?? []
        let formatter = ISO8601DateFormatter()
        let from = items.first { $0.name == "from" }?.value.flatMap(formatter.date)
        let to = items.first { $0.name == "to" }?.value.flatMap(formatter.date)
        if let from, let to {
            requests.append("events \(Self.id(from, calendar).dropFirst(2))..\(Self.id(to, calendar).dropFirst(2))")
        } else {
            requests.append(request.url.lastPathComponent)
        }
        let answeredTitle = title
        if isHolding { await withCheckedContinuation { held.append($0) } }
        guard let status else { throw HTTPTransportFailure.network }
        if status == 400 { return HTTPResponse(statusCode: 400, body: Data(#"{"error":"Not allowed"}"#.utf8)) }
        guard status == 200 else { return HTTPResponse(statusCode: status) }
        guard let from, let to else {
            return HTTPResponse(statusCode: 200, body: Data(#"{"status":"ok","calendars":[]}"#.utf8))
        }
        var events: [[String: Any]] = []
        var day = from
        while day < to {
            let start = calendar.date(byAdding: .hour, value: 9, to: day)!
            events.append([
                "id": Self.id(day, calendar), "subject": answeredTitle,
                "start": formatter.string(from: start), "end": formatter.string(from: start.addingTimeInterval(3600)),
            ])
            day = calendar.date(byAdding: .day, value: 1, to: day)!
        }
        let body = try JSONSerialization.data(withJSONObject: [
            "events": events, "truncated": truncated, "timeZone": calendar.timeZone.identifier,
        ])
        return HTTPResponse(statusCode: 200, body: body)
    }
}

private final class CalendarStoreClock: @unchecked Sendable {
    private let lock = NSLock()
    private var date = Date(timeIntervalSince1970: 1_800_000_000)

    var now: Date { lock.withLock { date } }
    func advance(_ seconds: TimeInterval) { lock.withLock { date += seconds } }
}

private struct CalendarStoreTokenStore: TokenStore {
    func read() async throws -> String? { "session.fixture.token" }
    func write(_ token: String) async throws {}
    func delete() async throws {}
}

private struct CalendarStoreTokenProvider: AccessTokenProvider {
    func currentToken(for request: HTTPRequest) async throws -> String { "entra.fixture.token" }
    func requestSignIn() async {}
}

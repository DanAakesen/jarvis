import Foundation
import Observation

/// How the Home card steps through the messages and cuts a message into plain and accented runs. Mirrors the Windows
/// helpers (`apps/windows/src/home/home-briefing.mjs`) so both Homes read the same.
public enum JarvisHomeBriefingSelection {
    /// The next index, wrapping at both ends.
    public static func step(from index: Int, by offset: Int, count: Int) -> Int {
        guard count > 0 else { return 0 }
        return ((index + offset) % count + count) % count
    }

    /// Keeps the same message when it is still there, else the same position, clamped to the list.
    public static func reselect(_ items: [JarvisHomeBriefingItem], id: String?, index: Int) -> String? {
        guard !items.isEmpty else { return nil }
        if let id, items.contains(where: { $0.id == id }) { return id }
        return items[min(max(index, 0), items.count - 1)].id
    }

    public struct Run: Equatable, Sendable {
        public let text: String
        public let isAccent: Bool
    }

    /// Cuts `text` at the first exact, case-sensitive match of each phrase in `accents`. Phrases that are not found
    /// are skipped; overlapping matches keep the earlier one.
    public static func runs(_ text: String, accents: [String]) -> [Run] {
        var ranges: [Range<String.Index>] = []
        for phrase in accents where !phrase.isEmpty {
            guard let range = text.range(of: phrase, options: .literal),
                  !ranges.contains(where: { $0.overlaps(range) }) else { continue }
            ranges.append(range)
        }
        ranges.sort { $0.lowerBound < $1.lowerBound }
        var result: [Run] = []
        var cursor = text.startIndex
        for range in ranges {
            if cursor < range.lowerBound { result.append(Run(text: String(text[cursor..<range.lowerBound]), isAccent: false)) }
            result.append(Run(text: String(text[range]), isAccent: true))
            cursor = range.upperBound
        }
        if cursor < text.endIndex { result.append(Run(text: String(text[cursor...]), isAccent: false)) }
        return result.isEmpty ? [Run(text: text, isAccent: false)] : result
    }

    /// The headline and body runs of one message: at most two phrases are accented in all, the headline first, and a
    /// phrase found in the headline is not looked for again in the body.
    public static func accents(for item: JarvisHomeBriefingItem) -> (headline: [Run], body: [Run]) {
        var inHeadline: [String] = []
        var inBody: [String] = []
        for phrase in item.highlights.prefix(2) {
            if item.headline.contains(phrase) { inHeadline.append(phrase) } else if item.body.contains(phrase) { inBody.append(phrase) }
        }
        return (runs(item.headline, accents: inHeadline), runs(item.body, accents: inBody))
    }
}

/// The one iPhone holder of the Home briefing. The Home card, the Lock Screen widget and the tap from the widget all
/// read and change this store; nothing else asks the backend for the briefing. It reads `GET /home/briefing` only
/// when its copy is old, records a vote or a dismissal through the feedback endpoint, and never asks for a new
/// briefing or calls a model. It follows the Windows store (`apps/windows/src/home/briefing-store.mjs`).
@MainActor @Observable
public final class JarvisHomeBriefingStore {
    public enum Failure: Equatable, Sendable {
        /// The server has no Home briefing yet.
        case olderServer
        case offline
        case error
    }

    /// A line the card says once about what just happened.
    public enum Notice: Equatable, Sendable {
        /// A vote or dismissal was refused because the message changed; the latest is shown.
        case changed
        case saveFailed
        case busy
        /// The message the Lock Screen showed was revised after that.
        case updated
        /// The message the Lock Screen showed has expired, been dismissed or replaced.
        case gone
    }

    /// What the card draws.
    public enum Phase: Equatable, Sendable {
        case loading, ready, empty, unavailable
        case failed(Failure)
    }

    public static let freshWithItems: TimeInterval = 300
    public static let freshWithoutItems: TimeInterval = 60
    public static let freshAfterFailure: TimeInterval = 30
    static let rememberedGone = 200

    /// Live messages in the order the server sent them.
    public private(set) var items: [JarvisHomeBriefingItem] = []
    public private(set) var server: JarvisHomeBriefing.State?
    public private(set) var failure: Failure?
    public private(set) var isLoading = false
    public private(set) var pending: Set<String> = []
    public private(set) var notice: Notice?
    public private(set) var selectedID: String?
    public private(set) var isConnected = false
    /// The server's own time of the briefing held, so an older answer never replaces a newer one.
    public private(set) var generatedAt: Date?
    /// When the last read succeeded; the Lock Screen widget stops drawing messages when this is overdue.
    public private(set) var readAt: Date?

    @ObservationIgnored public var onChange: (() -> Void)?
    @ObservationIgnored private var reader: (any JarvisHomeBriefingReading)?
    @ObservationIgnored private let now: @Sendable () -> Date
    @ObservationIgnored private var session = UUID()
    @ObservationIgnored private var checkedAt: Date?
    @ObservationIgnored private var gone: [String] = []
    @ObservationIgnored private var epoch = 0
    @ObservationIgnored private var inflight: Task<Void, Never>?
    @ObservationIgnored private var expiry: Task<Void, Never>?

    public init(now: @escaping @Sendable () -> Date = { Date() }) {
        self.now = now
    }

    // MARK: Derived

    public var phase: Phase {
        if !items.isEmpty { return .ready }
        if let failure { return .failed(failure) }
        if server == .unavailable { return .unavailable }
        if server == nil { return .loading }
        return .empty
    }

    public var selectedIndex: Int {
        items.firstIndex { $0.id == selectedID } ?? 0
    }

    public var selected: JarvisHomeBriefingItem? {
        items.first { $0.id == selectedID } ?? items.first
    }

    /// Messages are shown with their old text only while the last read could not be refreshed.
    public var isShowingOldItems: Bool { !items.isEmpty && failure != nil }

    /// A follow-up needs a message that is true now and a store that is not mid-failure.
    public func isCurrent(_ item: JarvisHomeBriefingItem) -> Bool {
        item.expiresAt > now() && failure == nil && !isLoading
    }

    // MARK: Connection

    /// Starts serving one account. A second call with the reader already set is ignored.
    public func connect(_ reader: any JarvisHomeBriefingReading) {
        guard !isConnected else { return }
        self.reader = reader
        isConnected = true
    }

    /// Forgets everything: another account, a sign-out. The widget copy is cleared through `onChange`.
    public func disconnect() {
        session = UUID()
        inflight?.cancel()
        expiry?.cancel()
        inflight = nil
        expiry = nil
        reader = nil
        isConnected = false
        items = []
        server = nil
        failure = nil
        isLoading = false
        pending = []
        notice = nil
        selectedID = nil
        generatedAt = nil
        readAt = nil
        checkedAt = nil
        gone = []
        epoch += 1
        onChange?()
    }

    // MARK: Reading

    /// Reads only when the copy is old. Safe to call from every refresh path.
    public func ensure() async {
        guard isConnected else { return }
        let age = checkedAt.map { now().timeIntervalSince($0) }
        let limit = failure != nil ? Self.freshAfterFailure : (items.isEmpty ? Self.freshWithoutItems : Self.freshWithItems)
        if let age, age >= 0, age < limit { return }
        await reload()
    }

    /// Reads now. Reads that overlap share one request.
    public func reload() async {
        guard isConnected, let reader else { return }
        if let inflight {
            await inflight.value
            return
        }
        let current = session
        let started = epoch
        isLoading = true
        let task = Task { [weak self] in
            let result: Result<JarvisHomeBriefingClient.Reading, Error>
            do { result = .success(try await reader.read()) } catch { result = .failure(error) }
            self?.finishRead(result, session: current, epoch: started)
        }
        inflight = task
        await task.value
    }

    private func finishRead(_ result: Result<JarvisHomeBriefingClient.Reading, Error>, session read: UUID, epoch started: Int) {
        guard read == session else { return }
        inflight = nil
        isLoading = false
        if case .failure(let error) = result, error is CancellationError { return }
        guard started == epoch else {
            // A vote or dismissal finished meanwhile: this answer may predate it, so read again next time.
            checkedAt = nil
            return
        }
        checkedAt = now()
        switch result {
        case .success(.briefing(let briefing)):
            adopt(briefing)
        case .success(.olderServer):
            items = []
            server = nil
            generatedAt = nil
            selectedID = nil
            readAt = now()
            failure = .olderServer
            changed()
        case .failure(let error):
            failure = Self.isOffline(error) ? .offline : .error
            changed()
        }
    }

    // MARK: Selection

    public func select(id: String) {
        guard items.contains(where: { $0.id == id }) else { return }
        selectedID = id
    }

    /// Steps to the previous (-1) or next (+1) message, wrapping.
    public func step(_ offset: Int) {
        guard items.count > 1 else { return }
        selectedID = items[JarvisHomeBriefingSelection.step(from: selectedIndex, by: offset, count: items.count)].id
    }

    public func clearNotice() { notice = nil }

    /// Opens the message a Lock Screen tap named: reads the briefing again, then selects exactly that message, says so
    /// when it was revised since the widget drew it and says so when it is gone. Nothing is shown as current when the
    /// read failed.
    public func focus(_ ref: JarvisHomeBriefingRef?) async {
        await reload()
        guard isConnected else { return }
        guard failure == nil else {
            if let ref { select(id: ref.id) }
            return
        }
        switch JarvisHomeBriefingOpening.resolve(ref, live: items, state: server ?? .empty) {
        case .current(let item):
            selectedID = item.id
        case .revised(let item):
            selectedID = item.id
            notice = .updated
        case .gone(let remaining):
            selectedID = remaining.first?.id
            notice = .gone
        case .nothing:
            break
        }
    }

    // MARK: Feedback

    /// A vote or a dismissal. Repeating the vote the message already has, and a second tap while one is running, do
    /// nothing. The server's answer replaces the whole briefing, so the new revision and a dismissed message are
    /// never guessed here.
    public func act(_ action: JarvisHomeBriefingAction, on id: String) async {
        guard isConnected, let reader, !pending.contains(id), let item = items.first(where: { $0.id == id }) else { return }
        if (action == .up && item.feedback == .up) || (action == .down && item.feedback == .down) { return }
        let current = session
        pending.insert(id)
        notice = nil
        epoch += 1
        do {
            let result = try await reader.send(action, id: id, expectedRevision: item.revision)
            guard current == session else { return }
            switch result {
            case .briefing(let briefing):
                if action == .dismiss { forget(id) }
                adopt(briefing)
            case .stale(let latest):
                notice = .changed
                if let latest {
                    adopt(latest)
                } else {
                    checkedAt = nil
                }
            case .olderServer:
                notice = .saveFailed
            }
        } catch is CancellationError {
            guard current == session else { return }
        } catch {
            guard current == session else { return }
            if case JarvisClientError.rateLimited = error { notice = .busy } else { notice = .saveFailed }
        }
        pending.remove(id)
        epoch += 1
        changed()
        if checkedAt == nil { await reload() }
    }

    // MARK: Expiry

    /// Drops the messages that have stopped being true. Called by the timer and by tests.
    public func expire() {
        let live = items.filter { $0.expiresAt > now() }
        guard live.count != items.count else {
            scheduleExpiry()
            return
        }
        let index = selectedIndex
        items = live
        selectedID = JarvisHomeBriefingSelection.reselect(live, id: selectedID, index: index)
        changed()
    }

    // MARK: Private

    private func forget(_ id: String) {
        gone.removeAll { $0 == id }
        gone.append(id)
        if gone.count > Self.rememberedGone { gone.removeFirst(gone.count - Self.rememberedGone) }
    }

    private func adopt(_ briefing: JarvisHomeBriefing) {
        if let incoming = briefing.generatedAt, let held = generatedAt, incoming < held { return }
        let index = selectedIndex
        let live = briefing.live(at: now()).filter { !gone.contains($0.id) }
        server = briefing.state
        readAt = now()
        checkedAt = readAt
        if briefing.state == .unavailable {
            // The sources could not be read: what is still true stays, and the failure is said.
            items = items.filter { $0.expiresAt > now() }
            failure = items.isEmpty ? nil : .error
        } else {
            items = live
            failure = nil
            generatedAt = briefing.generatedAt ?? generatedAt
        }
        selectedID = JarvisHomeBriefingSelection.reselect(items, id: selectedID, index: index)
        changed()
    }

    private func changed() {
        scheduleExpiry()
        onChange?()
    }

    private func scheduleExpiry() {
        expiry?.cancel()
        expiry = nil
        let current = now()
        guard isConnected, let next = items.map(\.expiresAt).filter({ $0 > current }).min() else { return }
        let wait = min(max(next.timeIntervalSince(current), 0.05), 3_600)
        expiry = Task { [weak self] in
            try? await Task.sleep(for: .seconds(wait))
            guard !Task.isCancelled else { return }
            self?.expire()
        }
    }

    private static func isOffline(_ error: Error) -> Bool {
        if let error = error as? JarvisClientError { return error == .networkFailure || error == .timedOut }
        if let error = error as? URLError {
            return [.notConnectedToInternet, .networkConnectionLost, .dataNotAllowed, .timedOut].contains(error.code)
        }
        return false
    }
}

public extension JarvisHomeBriefingStore {
    /// What the Lock Screen widget keeps of the briefing this store holds. Nothing is published before the first read
    /// or after a disconnect, so the widget never draws a message of another account.
    func widgetSection() -> JarvisWidgetSnapshot.Section<JarvisHomeBriefingWidgetData> {
        guard isConnected else { return .init() }
        guard let readAt else {
            switch failure {
            case .offline: return .init(status: .offline)
            case .error: return .init(status: .error)
            case .olderServer, nil: return .init()
            }
        }
        let state: JarvisHomeBriefingWidgetData.State
        switch phase {
        case .ready: state = .ready
        case .failed(.olderServer): state = .olderServer
        default: state = server == .unavailable ? .unavailable : .empty
        }
        let entries = items.map {
            JarvisHomeBriefingWidgetData.Entry(
                id: $0.id, revision: $0.revision, headline: $0.headline, highlights: $0.highlights, expiresAt: $0.expiresAt
            )
        }
        let data = JarvisHomeBriefingWidgetData(generatedAt: readAt, state: state, serverGeneratedAt: generatedAt, entries: entries)
        let status: JarvisWidgetSnapshot.Section<JarvisHomeBriefingWidgetData>.Status =
            failure == .offline ? .offline : (failure == .error ? .error : .ok)
        return .init(status: status, value: data)
    }
}
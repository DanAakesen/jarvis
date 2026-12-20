import Foundation
import Observation

// What Proactive says about the Home briefing, in the same words and with the same rules as the Windows app
// (`HomeBriefingStatus`). Reading the status and the briefing is free and never asks a model. "Ask Jarvis to look
// again" is the only paid action: the owner taps it, it is sent once and never retried, and it is never started by
// opening a page, reloading or watching the status.

public enum JarvisHomeAssessment: String, Decodable, Equatable, Sendable {
    case never, ready, empty, expired, dismissed
}

public enum JarvisHomeRun: String, Decodable, Equatable, Sendable {
    case idle, queued, running, failed, paused, budget, unavailable
}

/// The Home budget the owner chooses: share the existing limits, or a monthly amount of its own (0 turns paid looks off).
public enum JarvisHomeCeiling: Equatable, Sendable {
    case inherit
    case amount(Double)

    public static let maximumDkk = 1000.0

    /// A ceiling the backend accepts: finite, 0 to 1000 DKK and at most four decimals.
    public static func validAmount(_ value: Double) -> Double? {
        guard value.isFinite, (0...maximumDkk).contains(value) else { return nil }
        guard (value * 1e4).rounded() / 1e4 == value else { return nil }
        return value
    }
}

public struct JarvisHomeBriefingStatus: Decodable, Equatable, Sendable {
    public let assessment: JarvisHomeAssessment
    public let run: JarvisHomeRun
    public let generatedAt: String?
    public let retryAfterSeconds: Int?
    public let revision: String
    public let monthlyCeilingDkk: Double?
    public let spentDkk: Double?
    public let reservedDkk: Double?

    public var generatedDate: Date? { generatedAt.flatMap(JarvisInsightsDates.parse) }

    public var ceiling: JarvisHomeCeiling {
        monthlyCeilingDkk.map { .amount($0) } ?? .inherit
    }

    var isValid: Bool {
        !revision.isEmpty && revision.count <= 128
            && (monthlyCeilingDkk.map { JarvisHomeCeiling.validAmount($0) != nil } ?? true)
            && (spentDkk.map { $0.isFinite && $0 >= 0 } ?? true)
            && (reservedDkk.map { $0.isFinite && $0 >= 0 } ?? true)
            && (retryAfterSeconds.map { $0 >= 0 } ?? true)
    }
}

public enum JarvisHomeRefreshOutcome: String, Decodable, Equatable, Sendable {
    case queued, coalesced, cooldown, paused, budget, unavailable
}

/// The answer to "ask again". `current` is the briefing already on Home, read with the shared `JarvisHomeBriefing.decode`;
/// it is nil when the server sent one that does not pass, which never hides the outcome of a request that was sent.
public struct JarvisHomeRefreshResult: Equatable, Sendable {
    public let outcome: JarvisHomeRefreshOutcome
    public let retryAfterSeconds: Int?
    public let current: JarvisHomeBriefing?

    static func decode(_ data: Data) -> JarvisHomeRefreshResult? {
        guard let root = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              let word = root["outcome"] as? String, let outcome = JarvisHomeRefreshOutcome(rawValue: word) else { return nil }
        var wait: Int?
        switch root["retryAfterSeconds"] {
        case nil, is NSNull: break
        case let value as Int where value >= 0: wait = value
        default: return nil
        }
        let current = root["current"].flatMap { try? JSONSerialization.data(withJSONObject: $0) }.flatMap(JarvisHomeBriefing.decode)
        return JarvisHomeRefreshResult(outcome: outcome, retryAfterSeconds: wait, current: current)
    }
}

public enum JarvisHomeCeilingWrite: Equatable, Sendable {
    case saved(JarvisHomeBriefingStatus)
    case conflict(JarvisHomeBriefingStatus?)
}

// MARK: - Requests

/// The Proactive side of the Home briefing: the status, the separate ceiling and the one paid request. It extends the
/// shared client, so the briefing itself is read, decoded and shown by the same code as Home and the widgets.
extension JarvisHomeBriefingClient {
    private static let statusLimit = 100_000

    /// Free, owner-only read of the status. Never starts a look and never calls a model.
    func status() async throws -> JarvisHomeBriefingStatus {
        let response = try await client.performAuthenticatedRequest(method: .get, path: ["home", "briefing", "status"], idempotent: true)
        return try Self.readStatus(response)
    }

    /// The paid action. Sent once with an empty body and never retried, so a silent failure cannot become two requests.
    func askAgain() async throws -> JarvisHomeRefreshResult {
        let response = try await client.performAuthenticatedRequest(
            method: .post,
            path: ["home", "briefing", "refresh"],
            body: Data("{}".utf8),
            idempotent: false
        )
        guard response.statusCode == 200, response.body.count <= Self.statusLimit,
              let result = JarvisHomeRefreshResult.decode(response.body) else { throw JarvisClientError.responseDecodingFailure }
        return result
    }

    /// `.inherit` shares the existing limits. A stale revision is `.conflict` with the status the server holds now.
    func updateCeiling(_ ceiling: JarvisHomeCeiling, expectedRevision: String) async throws -> JarvisHomeCeilingWrite {
        struct Body: Encodable {
            let expectedRevision: String
            let monthlyCeilingDkk: Double?
            func encode(to encoder: Encoder) throws {
                var c = encoder.container(keyedBy: Keys.self)
                try c.encode(expectedRevision, forKey: .expectedRevision)
                if let monthlyCeilingDkk { try c.encode(monthlyCeilingDkk, forKey: .monthlyCeilingDkk) } else { try c.encodeNil(forKey: .monthlyCeilingDkk) }
            }
            enum Keys: String, CodingKey { case expectedRevision, monthlyCeilingDkk }
        }
        let amount: Double?
        switch ceiling {
        case .inherit: amount = nil
        case .amount(let value):
            guard let valid = JarvisHomeCeiling.validAmount(value) else { throw JarvisClientError.invalidRequest }
            amount = valid
        }
        let response = try await client.performAuthenticatedRequest(
            method: .patch,
            path: ["home", "briefing", "settings"],
            body: try JSONEncoder().encode(Body(expectedRevision: expectedRevision, monthlyCeilingDkk: amount)),
            idempotent: false,
            additionalSuccessStatuses: [409]
        )
        if response.statusCode == 409 {
            struct Conflict: Decodable { let current: JarvisHomeBriefingStatus? }
            let current = (try? JSONDecoder().decode(Conflict.self, from: response.body))?.current
            return .conflict(current.flatMap { $0.isValid ? $0 : nil })
        }
        return .saved(try Self.readStatus(response))
    }

    private static func readStatus(_ response: HTTPResponse) throws -> JarvisHomeBriefingStatus {
        guard response.statusCode == 200, response.body.count <= statusLimit,
              let status = try? JSONDecoder().decode(JarvisHomeBriefingStatus.self, from: response.body), status.isValid
        else { throw JarvisClientError.responseDecodingFailure }
        return status
    }
}

/// `Result(catching:)` for async work.
private func capture<Value: Sendable>(_ body: @Sendable () async throws -> Value) async -> Result<Value, Error> {
    do { return .success(try await body()) } catch { return .failure(error) }
}

// MARK: - Words

public enum JarvisHomeRequestKind: String, Equatable, Sendable {
    case queued, coalesced, cooldown, paused, budget, unavailable
    case limited, refused, unconfirmed, offline, old

    init(_ outcome: JarvisHomeRefreshOutcome) { self = JarvisHomeRequestKind(rawValue: outcome.rawValue) ?? .refused }

    public var words: String {
        switch self {
        case .queued: "Jarvis will check at the next opportunity."
        case .coalesced: "A check is already waiting. Jarvis will look at the next opportunity."
        case .cooldown: "Jarvis checked recently. Try again later."
        case .paused: "Jarvis is not checking right now."
        case .budget: "Jarvis has reached its limit for now."
        case .unavailable: "Jarvis cannot check right now."
        case .limited: "Jarvis is limiting requests. Try again shortly."
        case .refused: "Jarvis could not look again."
        case .unconfirmed: "The request was not confirmed and may still be queued."
        case .offline: "Offline. The request was not sent."
        case .old: "This server cannot look again yet."
        }
    }
}

public enum JarvisHomeReadFailure: Equatable, Sendable {
    case old, offline, error
}

/// Why the short watch after a request to look again ended. `completed` only when the status shows a newer look.
public enum JarvisHomeWatchEnd: String, Equatable, Sendable {
    case completed, failed, paused, budget, unavailable, unconfirmed, stopped, old, offline, error
}

public struct JarvisHomeBriefingPresentation: Equatable, Sendable {
    public struct Budget: Equatable, Sendable {
        public let ceiling: String
        public let spent: String
        public let reserved: String
    }

    public let headline: String
    public let lines: [String]
    public let request: String
    public let run: [String]
    public let budget: Budget?
    public let canAsk: Bool
    public let askWhy: String
    public let reloadWait: String
}

public enum JarvisHomeBriefingWords {
    /// Whole kroner without decimals; up to four decimals exactly; an amount the server did not send is "not known", never zero.
    public static func dkk(_ amount: Double?) -> String {
        guard let amount, amount.isFinite else { return "not known" }
        if amount == amount.rounded() { return String(Int(amount)) + " DKK" }
        if (amount * 1e4).rounded() / 1e4 == amount {
            var text = String(format: "%.4f", amount)
            while text.hasSuffix("0") { text.removeLast() }
            return text + " DKK"
        }
        var text = String(format: "%.4f", amount)
        while text.hasSuffix("0") { text.removeLast() }
        return "about " + text + " DKK"
    }

    public static func runLine(_ run: JarvisHomeRun) -> String? {
        switch run {
        case .idle: nil
        case .queued: "A look is queued. Jarvis weighs it at its next eligible check."
        case .running: "Jarvis is looking now."
        case .failed: "The last look did not finish. The messages on Home stay as they are."
        case .paused: "Proactive checks are paused, so Jarvis is not looking."
        case .budget: "The Home budget is used up for now."
        case .unavailable: "Jarvis cannot look right now."
        }
    }

    public static func watchLine(_ end: JarvisHomeWatchEnd) -> String? {
        switch end {
        case .unconfirmed: "Jarvis has not reported back yet. Reload to check."
        case .stopped: "Stopped checking while this page was away. Reload to check."
        case .old: "This server cannot report on a look yet."
        case .offline: "Offline. Could not check whether Jarvis looked."
        case .error: "Could not check whether Jarvis looked. Reload to try again."
        default: nil
        }
    }

    public static func ceilingLine(_ ceiling: Double?) -> String {
        switch ceiling {
        case nil: "No separate Home ceiling. Home looks stay within Jarvis's existing limits."
        case 0?: "Off. Home makes no paid looks of its own."
        case let value?: dkk(value) + " a month"
        }
    }
}

// MARK: - Store

@MainActor @Observable
public final class JarvisHomeBriefingModel {
    static let between = Duration.seconds(8)
    static let afterFailure = Duration.seconds(30)
    static let longest = Duration.seconds(6 * 3600)
    static let polls: [Duration] = [.seconds(2), .seconds(5), .seconds(10), .seconds(20), .seconds(40)]
    static let longestPoll = Duration.seconds(600)

    public private(set) var status: JarvisHomeBriefingStatus?
    public private(set) var statusFailure: JarvisHomeReadFailure?
    public private(set) var loading = false
    public private(set) var refreshing = false
    public private(set) var watching = false
    public private(set) var watchEnd: JarvisHomeWatchEnd?
    public private(set) var lastRefresh: (kind: JarvisHomeRequestKind, at: Date)?
    public private(set) var coolUntil = Date.distantPast
    public private(set) var ceilingNotice = ""
    public private(set) var requestCount = 0
    /// A refusal of "ask again" by an older server; the next successful briefing answer clears it.
    private var askFailure: JarvisHomeReadFailure?
    private var ownHold = Date.distantPast

    /// The ceiling saves in place like the other settings on the phone; a typed amount waits until the field is left.
    public let ceilingField = JarvisGuardedAutosave<JarvisHomeCeiling, String>()

    /// The one Home briefing this phone holds. The page reads, counts and dates the briefing only through it, so Home,
    /// the Lock Screen widget and this page cannot disagree. The app injects the shared store; a model made without
    /// one (tests, previews) keeps a private store of its own, which it alone connects and disconnects.
    @ObservationIgnored private let store: JarvisHomeBriefingStore
    @ObservationIgnored private let ownsStore: Bool
    @ObservationIgnored private var client: JarvisHomeBriefingClient?
    @ObservationIgnored private var onFailure: (@MainActor (Error) -> Void)?
    @ObservationIgnored private let now: @Sendable () -> Date
    @ObservationIgnored private let sleeper: @Sendable (Duration) async throws -> Void
    @ObservationIgnored private var generation = 0
    @ObservationIgnored private var statusEpoch = 0
    @ObservationIgnored private var watchTask: Task<Void, Never>?
    @ObservationIgnored private var askTask: Task<Void, Never>?

    public init(
        client: JarvisHomeBriefingClient? = nil,
        briefing: JarvisHomeBriefingStore? = nil,
        now: @escaping @Sendable () -> Date = { Date() },
        sleeper: @escaping @Sendable (Duration) async throws -> Void = { try await Task.sleep(for: $0) }
    ) {
        self.client = client
        self.store = briefing ?? JarvisHomeBriefingStore(now: now)
        self.ownsStore = briefing == nil
        self.now = now
        self.sleeper = sleeper
        ceilingField.bind { [weak self] ceiling, revision in
            guard let self else { throw CancellationError() }
            return try await self.writeCeiling(ceiling, revision)
        }
    }

    public func bind(client: JarvisHomeBriefingClient?, onFailure: (@MainActor (Error) -> Void)? = nil) {
        self.client = client
        self.onFailure = onFailure ?? self.onFailure
        // The shared store belongs to the app, which connects and disconnects it with the account.
        if ownsStore { store.disconnect() }
    }

    public func reset() {
        generation += 1
        statusEpoch += 1
        watchTask?.cancel(); watchTask = nil
        status = nil; statusFailure = nil; askFailure = nil
        loading = false; refreshing = false; watching = false; watchEnd = nil
        lastRefresh = nil; coolUntil = .distantPast; ownHold = .distantPast; ceilingNotice = ""
        ceilingField.reset()
        if ownsStore { store.disconnect() }
    }

    private func connectStore() {
        guard let client, !store.isConnected else { return }
        store.connect(client)
    }

    // MARK: What the shared store holds

    /// The server's word on the briefing (`ready`, `empty`, `unavailable`); nil before any answer.
    public var serverState: String? { store.server?.rawValue }

    /// Messages that are still true now; nil before any answer. Expired and dismissed messages are never counted.
    public var messageCount: Int? {
        store.server == nil ? nil : liveCount(at: now())
    }

    public var briefingGeneratedAt: Date? { store.generatedAt }

    public var failure: JarvisHomeReadFailure? {
        if let askFailure { return askFailure }
        switch store.failure {
        case .olderServer?: return .old
        case .offline?: return .offline
        case .error?: return .error
        case nil: return nil
        }
    }

    /// The later of the page's own wait and the one the store holds for the briefing; `.distantPast` when neither is set.
    public var holdUntil: Date { max(ownHold, store.holdUntil ?? .distantPast) }

    private func liveCount(at date: Date) -> Int {
        store.items.filter { $0.expiresAt > date }.count
    }

    /// A page that shows the status went away: a watch in progress ends, so nothing keeps reading in the background.
    public func stopWatching() {
        guard watching else { return }
        endWatch(.stopped)
    }

    public var held: Bool { now() < holdUntil }

    public var canReload: Bool { !loading && !refreshing && !held }

    private func hold(retryAfter: Duration?) {
        guard let retryAfter, retryAfter > .zero else { return }
        let seconds = min(3600, Double(retryAfter.components.seconds))
        ownHold = max(ownHold, now().addingTimeInterval(seconds))
    }

    private func readFailure(_ error: Error) -> (JarvisHomeReadFailure, transient: Bool, retryAfter: Duration?) {
        switch error as? JarvisClientError {
        case .httpStatus(let code)? where [404, 405, 501].contains(code): return (.old, false, nil)
        case .rateLimited(let wait)?: return (.error, true, wait)
        case .serviceUnavailable?: return (.error, true, nil)
        case .networkFailure?, .timedOut?: return (.offline, false, nil)
        default: return (.error, false, nil)
        }
    }

    // MARK: Free reads

    /// Reload: the briefing, through the shared store, and the status. It sends no request that could start a paid
    /// look. The owner's Reload reads the briefing now; opening the page (`force: false`) reads it only when the
    /// store's copy is old, so a page opened after Home sends no second read. Reads in flight are shared.
    public func reload(force: Bool = true) async {
        guard let client, canReload else { return }
        connectStore()
        let started = generation
        let epoch = statusEpoch
        loading = true
        defer { if started == generation { loading = false } }
        async let statusRead = capture { try await client.status() }
        if force { await store.reload() } else { await store.ensure() }
        let statusResult = await statusRead
        guard started == generation else { return }
        if store.failure == nil { askFailure = nil }
        if epoch == statusEpoch { _ = apply(statusResult) }
    }

    private enum StatusRead {
        case status(JarvisHomeBriefingStatus, stale: Bool)
        case failed(JarvisHomeReadFailure, transient: Bool, retryAfter: Duration?)
    }

    /// An answer older than what is already known says nothing new: it is neither shown nor counted as progress.
    private func apply(_ result: Result<JarvisHomeBriefingStatus, Error>) -> StatusRead {
        switch result {
        case .success(let next):
            let known = [status?.generatedDate, briefingGeneratedAt].compactMap { $0 }.max()
            if let at = next.generatedDate, let known, at < known { return .status(next, stale: true) }
            status = next
            statusFailure = nil
            adoptCeiling(next)
            return .status(next, stale: false)
        case .failure(let error):
            let (kind, transient, wait) = readFailure(error)
            statusFailure = kind
            if transient { hold(retryAfter: wait) }
            onFailure?(error)
            return .failed(kind, transient: transient, retryAfter: wait)
        }
    }

    private func adoptCeiling(_ next: JarvisHomeBriefingStatus) {
        guard !ceilingField.isSaving else { return }
        ceilingField.adopt(.init(value: next.ceiling, revision: next.revision))
    }

    // MARK: Ask Jarvis to look again (the one paid action, owner-initiated)

    public func canAsk(at date: Date) -> Bool {
        if refreshing || date < coolUntil { return false }
        if failure == .old, (messageCount ?? 0) == 0 { return false }
        return true
    }

    /// Sent once. Whatever the answer, or the silence, it is never repeated by the app: only the owner asks again, and
    /// not before the pause below.
    public func askAgain() async {
        guard let client, canAsk(at: now()), !refreshing else { return }
        connectStore()
        let started = generation
        refreshing = true
        requestCount += 1
        var wait = Duration.zero
        var kind: JarvisHomeRequestKind?
        var base: Date?
        do {
            let result = try await client.askAgain()
            guard started == generation else { return }
            if let current = result.current {
                store.accept(current)
                if store.failure == nil { askFailure = nil }
            }
            kind = JarvisHomeRequestKind(result.outcome)
            if kind == .queued || kind == .coalesced {
                base = [result.current?.generatedAt, briefingGeneratedAt, status?.generatedDate].compactMap { $0 }.max()
            }
            let named = result.retryAfterSeconds.map { min(Self.longest, Duration.seconds($0)) }
            wait = max(Self.between, named ?? (kind == .queued || kind == .coalesced ? Self.between : Self.afterFailure))
        } catch {
            guard started == generation else { return }
            switch error as? JarvisClientError {
            case .rateLimited(let named)?:
                kind = .limited
                wait = max(Self.afterFailure, named.map { min(Self.longest, $0) } ?? .zero)
            case .httpStatus(let code)? where code == 404 || code == 405:
                askFailure = .old
                kind = .old
            case .serviceUnavailable?:
                kind = .refused
                wait = Self.afterFailure
            case .networkFailure?:
                kind = .offline
            case .signInRequired?, .notOwner?:
                kind = .refused
                onFailure?(error)
            default:
                // No answer was read: the request may still have arrived, so it is not offered again at once.
                kind = .unconfirmed
                wait = Self.afterFailure
            }
        }
        refreshing = false
        if let kind { lastRefresh = (kind, now()) }
        if wait > .zero { coolUntil = now().addingTimeInterval(Self.seconds(wait)) }
        if kind == .queued || kind == .coalesced { startWatch(base: base) }
    }

    private static func seconds(_ duration: Duration) -> TimeInterval {
        Double(duration.components.seconds) + Double(duration.components.attoseconds) / 1e18
    }

    // MARK: Bounded watch (free status reads only)

    private func startWatch(base: Date?) {
        endWatch(nil)
        watching = true
        watchEnd = nil
        let started = generation
        watchTask = Task { @MainActor [weak self] in
            guard let self else { return }
            await self.watch(base: base, started: started)
        }
    }

    /// Ends a watch from outside it (the page went away, or a new one starts): the reads in flight are cancelled.
    private func endWatch(_ end: JarvisHomeWatchEnd?) {
        watchTask?.cancel()
        watchTask = nil
        finishWatch(end)
    }

    private func finishWatch(_ end: JarvisHomeWatchEnd?) {
        watching = false
        if let end { watchEnd = end }
    }

    /// At most five free status reads, spaced out. It ends as soon as the status shows a newer look, or the run has
    /// stopped without one. Queued, running or unchanged is "not done yet" and is never reported as done.
    private func watch(base: Date?, started: Int) async {
        var hint = Duration.zero
        for step in Self.polls {
            do { try await sleeper(min(Self.longestPoll, max(step, hint))) } catch { return }
            guard started == generation, watching, !Task.isCancelled else { return }
            guard let client else { finishWatch(.error); return }
            statusEpoch += 1
            let epoch = statusEpoch
            let result = await capture { try await client.status() }
            guard started == generation, epoch == statusEpoch, watching, !Task.isCancelled else { return }
            switch apply(result) {
            case .failed(let kind, let transient, let wait):
                if !transient { finishWatch(kind == .old ? .old : kind == .offline ? .offline : .error); return }
                hint = wait ?? .zero
            case .status(let next, let stale):
                hint = next.retryAfterSeconds.map { .seconds($0) } ?? .zero
                guard !stale else { continue }
                if let at = next.generatedDate, base.map({ at > $0 }) ?? true {
                    finishWatch(.completed)
                    await readBriefingAfterLook()
                    return
                }
                switch next.run {
                case .failed: finishWatch(.failed); return
                case .paused: finishWatch(.paused); return
                case .budget: finishWatch(.budget); return
                case .unavailable: finishWatch(.unavailable); return
                case .idle, .queued, .running: break
                }
            }
        }
        finishWatch(.unconfirmed)
    }

    /// One read through the shared store, which every surface sees at once; never a request for a new briefing.
    private func readBriefingAfterLook() async {
        let started = generation
        connectStore()
        await store.reloadAfterLook()
        if started == generation, store.failure == nil { askFailure = nil }
    }

    /// Resolves once an in-progress watch has finished (used by tests).
    func settleWatch() async { await watchTask?.value }

    // MARK: Home ceiling

    /// The amount on screen: the owner's draft while typing, else what is saved.
    public var displayedCeiling: JarvisHomeCeiling? { ceilingField.displayed }

    public var canEditCeiling: Bool { status != nil && statusFailure != .old }

    /// Stages a ceiling. An amount outside 0 to 1000 DKK or with more than four decimals is refused and nothing is staged.
    @discardableResult
    public func editCeiling(_ ceiling: JarvisHomeCeiling, timing: JarvisAutosaveTiming = .staged) -> Bool {
        guard canEditCeiling else { return false }
        var ceiling = ceiling
        if case .amount(let value) = ceiling {
            guard let valid = JarvisHomeCeiling.validAmount(value) else {
                ceilingNotice = "Enter an amount from 0 to 1000 DKK, with at most four decimals."
                return false
            }
            ceiling = .amount(valid)
        }
        ceilingNotice = ""
        ceilingField.edit(ceiling, timing: timing)
        return true
    }

    private func writeCeiling(_ ceiling: JarvisHomeCeiling, _ revision: String) async throws -> JarvisGuardedWrite<JarvisHomeCeiling, String> {
        guard let client else { throw JarvisClientError.invalidBaseURL }
        if held { throw JarvisClientError.rateLimited(retryAfter: .seconds(Int(max(1, holdUntil.timeIntervalSince(now()))))) }
        let started = generation
        // An older status read still on its way must not overwrite what this save answers.
        statusEpoch += 1
        let result: JarvisHomeCeilingWrite
        do {
            result = try await client.updateCeiling(ceiling, expectedRevision: revision)
        } catch {
            if case .rateLimited(let wait)? = error as? JarvisClientError { hold(retryAfter: wait) }
            throw error
        }
        guard started == generation else { throw CancellationError() }
        switch result {
        case .saved(let next):
            status = next
            statusFailure = nil
            ceilingNotice = next.ceiling == ceiling ? "" : "Jarvis answered with a different Home budget than the one you entered. Check the value shown."
            return .saved(.init(value: next.ceiling, revision: next.revision))
        case .conflict(let current):
            let latest: JarvisHomeBriefingStatus?
            if let current { latest = current } else { latest = try? await client.status() }
            guard started == generation else { throw CancellationError() }
            if let latest { status = latest; statusFailure = nil }
            ceilingNotice = "The Home budget was changed somewhere else. Showing the current values. Your entry is still here."
            return .conflict(latest.map { .init(value: $0.ceiling, revision: $0.revision) })
        }
    }

    // MARK: Words

    public func presentation(now date: Date, when: (Date) -> String) -> JarvisHomeBriefingPresentation {
        let generatedDate = briefingGeneratedAt ?? status?.generatedDate
        let count = liveCount(at: date)
        var lines: [String] = []
        let headline: String
        func stamp() -> String { generatedDate.map(when) ?? "" }
        if count > 0 {
            headline = "\(count) message\(count == 1 ? "" : "s") on Home"
            lines.append(generatedDate != nil ? "Jarvis last looked \(stamp())" : "The server did not say when these were made.")
            if failure == .old { lines.append("This server does not offer Home yet.") }
            else if failure != nil { lines.append("Jarvis could not confirm these just now. They are the last messages it sent.") }
        } else if failure == .old { headline = "This server does not offer Home yet." }
        else if failure == .offline { headline = "Offline. Home could not be read." }
        else if failure == .error { headline = "Home could not be read." }
        else if serverState == nil || loading { headline = "Reading Home…" }
        else if serverState == "unavailable" { headline = "Home is unavailable right now." }
        else if serverState == "ready" {
            headline = "Earlier Home messages have expired."
            if generatedDate != nil { lines.append("Last made \(stamp())") }
        } else if status?.assessment == .never { headline = "Jarvis has not made a Home briefing yet." }
        else if status?.assessment == .expired {
            headline = "Earlier Home messages have expired."
            if generatedDate != nil { lines.append("Last made \(stamp())") }
        } else if status?.assessment == .dismissed { headline = "You dismissed the latest Home messages." }
        else if generatedDate != nil { headline = "Jarvis looked \(stamp()) and had nothing for Home." }
        else { headline = "Jarvis has not made a Home briefing yet." }

        let request = lastRefresh.map { "\($0.kind.words) (\(when($0.at)))" } ?? ""
        var run: [String] = []
        if let status, let line = JarvisHomeBriefingWords.runLine(status.run) { run.append(line) }
        if watching { run.append("Checking whether Jarvis has looked…") }
        else if let watchEnd, let line = JarvisHomeBriefingWords.watchLine(watchEnd) { run.append(line) }
        let budget = status.map {
            JarvisHomeBriefingPresentation.Budget(
                ceiling: JarvisHomeBriefingWords.ceilingLine($0.monthlyCeilingDkk),
                spent: JarvisHomeBriefingWords.dkk($0.spentDkk),
                reserved: JarvisHomeBriefingWords.dkk($0.reservedDkk)
            )
        }
        var canAsk = true
        var why = ""
        if refreshing { canAsk = false; why = "Asking Jarvis…" }
        else if date < coolUntil { canAsk = false; why = "You can ask again at \(when(coolUntil))." }
        else if failure == .old, count == 0 { canAsk = false; why = "This server does not offer Home yet." }
        let wait = date < holdUntil ? "Jarvis asked the app to wait. Reload and the budget are available again at \(when(holdUntil))." : ""
        return JarvisHomeBriefingPresentation(
            headline: headline, lines: lines, request: request, run: run, budget: budget,
            canAsk: canAsk, askWhy: why, reloadWait: wait
        )
    }
}

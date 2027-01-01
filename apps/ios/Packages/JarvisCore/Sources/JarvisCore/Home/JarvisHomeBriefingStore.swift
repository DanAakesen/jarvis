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
        accents(headline: item.headline, body: item.body, highlights: item.highlights)
    }

    /// The same rule for a surface that holds the parts of a message rather than the item (the Watch page).
    public static func accents(headline: String, body: String, highlights: [String]) -> (headline: [Run], body: [Run]) {
        var inHeadline: [String] = []
        var inBody: [String] = []
        for phrase in highlights.prefix(2) {
            if headline.contains(phrase) { inHeadline.append(phrase) } else if body.contains(phrase) { inBody.append(phrase) }
        }
        return (runs(headline, accents: inHeadline), runs(body, accents: inBody))
    }

    /// The highlights the headline does not already carry, for a glance that draws only the headline. Same rule as
    /// `accents(for:)`: the first two, and a phrase found in the headline is already the emphasis there. Order and
    /// wording are the backend's.
    public static func highlightsOutsideHeadline(headline: String, highlights: [String]) -> [String] {
        highlights.prefix(2).filter { !$0.isEmpty && !headline.contains($0) }
    }
}

/// How a sideways swipe moves the Home card. Nothing wraps: where there is no further message, with a single message
/// too, the card gives a little and springs back.
public enum JarvisHomeBriefingPaging {
    /// A released swipe turns the page past this share of the card, or with a flick.
    public static let turnShare = 0.25
    public static let flickSpeed = 400.0
    /// How much less the card follows the finger where there is no further message.
    public static let endResistance = 3.0

    /// How far the card follows a finger that has travelled `translation` on page `index` of `count`. It stays put when
    /// nothing may move: Reduce Motion, or Jarvis Motion off (a scale of 0).
    public static func travel(
        _ translation: Double, index: Int, count: Int, motionScale: Double, reduceMotion: Bool
    ) -> Double {
        guard !reduceMotion, motionScale > 0 else { return 0 }
        return page(after: translation, index: index, count: count) == nil ? translation / endResistance : translation
    }

    /// The page a released swipe turns to, or nil when the card springs back. A flick decides by its own direction, so
    /// flicking back cancels a long drag.
    public static func turn(_ translation: Double, velocity: Double, width: Double, index: Int, count: Int) -> Int? {
        let turns = abs(velocity) > flickSpeed ? velocity * translation > 0 : abs(translation) > width * turnShare
        return turns ? page(after: translation, index: index, count: count) : nil
    }

    private static func page(after translation: Double, index: Int, count: Int) -> Int? {
        let next = index + (translation < 0 ? 1 : -1)
        return translation != 0 && (0..<count).contains(next) ? next : nil
    }
}

/// Home's one refresh for a message a Voice call could not use: refused at the start, or lost while the call ran.
public struct JarvisHomeBriefingRefusal {
    private var refresh: (@MainActor () -> Void)?

    public init(_ refresh: (@MainActor () -> Void)? = nil) {
        self.refresh = refresh
    }

    /// Asked after every change of the call. The refresh runs the first time `lost` is true, and not again.
    @MainActor
    public mutating func report(lost: Bool) {
        guard lost, let refresh else { return }
        self.refresh = nil
        refresh()
    }
}

/// The one iPhone holder of the Home briefing. The Home card, the Lock Screen widget and the tap from the widget all
/// read and change this store; nothing else asks the backend for the briefing. It reads `GET /home/briefing` only
/// when its copy is old (the app also sends the first read as the account connects), records that Dan saw a message
/// only when he says so with the eye, and never asks for a new briefing or calls a model. The last answer is kept for
/// that sign-in, so a cold start shows it while the first read runs.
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
        /// The message changed before it could be marked seen; the latest is read.
        case changed
        case saveFailed
        case busy
        /// The message the Lock Screen named has another revision now. The server changes the revision for a vote as
        /// well as for new text, so this says only that the latest version is shown, never that the content changed.
        case latest
        /// The message the Lock Screen showed has expired, been dismissed or replaced.
        case gone
    }

    /// What the eye says about one revision of a message.
    public enum SeenState: Equatable, Sendable {
        case unseen
        /// The receipt is on its way.
        case saving
        /// The server has confirmed it.
        case seen
        /// Not saved. The eye sends it again, and so does the next successful read.
        case failed
    }

    /// What the card draws.
    public enum Phase: Equatable, Sendable {
        case loading, ready
        /// Messages are still true and Dan has marked every one of them seen.
        case caughtUp
        /// The server itself said, in a read that is not overdue, that it has nothing for Home.
        case empty
        /// No message is live and the server has not confirmed that none is coming: the last one expired here, or the
        /// last confirmation is overdue. Never drawn as "empty"; the one read that follows settles it.
        case unconfirmed
        case unavailable
        case failed(Failure)
    }

    public static let freshWithItems: TimeInterval = 300
    public static let freshWithoutItems: TimeInterval = 60
    public static let freshAfterFailure: TimeInterval = 30
    static let rememberedSeen = 50
    /// A read that answers this soon after Home appears is part of arriving.
    static let arrivalWindow: TimeInterval = 1

    /// Live messages in the order the server sent them, seen ones included.
    public private(set) var items: [JarvisHomeBriefingItem] = []
    /// A seen message Dan opened by name (a Lock Screen tap). Home keeps showing it until he presses its eye or leaves.
    private var openedID: String?
    public private(set) var server: JarvisHomeBriefing.State?
    public private(set) var failure: Failure?
    public private(set) var isLoading = false
    public private(set) var notice: Notice?
    public private(set) var selectedID: String?
    public private(set) var isConnected = false
    /// The server's own time of the briefing held, so an older answer never replaces a newer one.
    public private(set) var generatedAt: Date?
    /// When the last read succeeded; the Lock Screen widget stops drawing messages when this is overdue.
    public private(set) var readAt: Date?
    /// True only when the server itself answered "empty" and nothing has been shown since. Messages that ran out here
    /// are not that: the briefing may have changed, and only a new read can say.
    public private(set) var isConfirmedEmpty = false

    @ObservationIgnored public var onChange: (() -> Void)?
    @ObservationIgnored private var reader: (any JarvisHomeBriefingReading)?
    @ObservationIgnored private let now: @Sendable () -> Date
    /// Waits for the expiry, the read after it and the end of a named wait; tests drive these without real time.
    @ObservationIgnored private let sleep: @Sendable (TimeInterval) async throws -> Void
    @ObservationIgnored private var session = UUID()
    @ObservationIgnored private var checkedAt: Date?
    /// The host refused a follow-up from this copy; the next usable answer of the server clears it.
    @ObservationIgnored private var isOutdated = false
    @ObservationIgnored private var epoch = 0
    @ObservationIgnored private var inflight: Task<Void, Never>?
    @ObservationIgnored private var expiry: Task<Void, Never>?
    /// The one read after the last message expired. It waits for the freshness window and for any wait the server named.
    @ObservationIgnored private var recovery: Task<Void, Never>?
    /// No read is sent before this instant: the server named a wait (Retry-After) on a read or a receipt. Observed so
    /// the card can say it and enable Retry again when the wait is over (`holdRelease` clears it).
    public private(set) var holdUntil: Date?
    @ObservationIgnored private var holdRelease: Task<Void, Never>?
    /// True while the automatic read after an expiry or a wait is in flight. A wait the server names on that read is
    /// kept and extended, but never arms another automatic read: one automatic read per initiating read or expiry.
    @ObservationIgnored private var recoveringRead = false
    /// Ends the trust in an "empty" answer once, when it turns overdue, so the card stops saying it. It reads nothing.
    @ObservationIgnored private var confirmationTimer: Task<Void, Never>?
    /// Set by `confirmationTimer`; the next answer of the server clears it.
    public private(set) var confirmationLapsed = false
    /// The last message ran out while the app was waiting on the server (a read had failed, a Retry-After held). The
    /// failure itself is kept, but the card has no message left that it could be about, so `phase` is `.unconfirmed`
    /// until the next answer or failed read. Cleared by either, and by a disconnect.
    @ObservationIgnored private var expiredUnderWait = false
    /// Counts the answers of the server that reached the store, so a tap can tell that one arrived after it began.
    @ObservationIgnored private var confirmations = 0
    @ObservationIgnored private var deferredFocus: DeferredFocus?

    /// A widget tap that arrived before an account was connected. It is applied to the account that connects within
    /// `deferredFocusWindow`, after that account's own first read, and dropped by a disconnect.
    private struct DeferredFocus {
        let ref: JarvisHomeBriefingRef?
        let at: Date
    }

    static let deferredFocusWindow: TimeInterval = 30

    // MARK: Seen

    /// Names this sign-in in the copies the widgets and the Watch keep, so a receipt that arrives later is recorded only
    /// while it still holds.
    public private(set) var account: String?
    /// Messages Dan marked seen whose receipt the server has not answered, oldest first. Kept across a restart.
    private var unsentSeen: [JarvisHomeBriefingRef] = []
    /// Revisions the server says are seen, from this app's receipt or a read. Kept with the receipts, so an answer
    /// without the field takes nothing back.
    private var confirmedSeen: [JarvisHomeBriefingRef] = []
    /// Receipts the server refused for good. The eye sends one again.
    private var refusedSeen: Set<JarvisHomeBriefingRef> = []
    private var isSendingSeen = false
    /// False once the server answers that it cannot record what was seen.
    public private(set) var canMarkSeen = true
    /// A receipt that will never be recorded: the server cannot, refuses it or has a newer message, or it belongs to
    /// another sign-in. The Watch offers its eye again; nothing here retries it.
    @ObservationIgnored public var onSeenNotRecorded: ((JarvisHomeSeenReceipt) -> Void)?
    @ObservationIgnored private var seenSend: Task<Void, Never>?
    /// Accepted receipts, and how many of them the briefing held was read after.
    @ObservationIgnored private var recordedSeen = 0
    @ObservationIgnored private var reflectedSeen = 0
    @ObservationIgnored private let defaults: UserDefaults?

    static let maxUnsentSeen = 20
    static let seenKey = "home.briefing.seen.v1"
    /// Receipts waiting after a lapsed sign-in, out of sight until the owner signs in again.
    static let lapsedSeenKey = "home.briefing.seen.lapsed.v1"
    private struct SavedSeen: Codable {
        var account: String
        var unsent: [[String]]
        var confirmed: [[String]]?
    }

    // MARK: Saved copy

    /// The one entry of `copies`, under the sign-in's own folder.
    nonisolated static let copyKey = "homeBriefing"
    /// The last answer's text. A storage of its own: forgetting removes everything in it, whoever it was for.
    @ObservationIgnored private let copies: (any JarvisCacheStorage)?
    /// Its reads, writes and removals run one after the other, so a late write never brings back what was forgotten.
    @ObservationIgnored private var copyWork: Task<Void, Never>?

    // MARK: Visit

    /// A new visit reads again when the copy is older than this, or a receipt may have changed the server's order.
    public static let freshOnVisit: TimeInterval = 30
    @ObservationIgnored private var visitedOrder: [String] = []
    /// Counts what Dan did with the card, so a visit still reading does not move it under him.
    @ObservationIgnored private var holds = 0
    @ObservationIgnored private var focusing = 0

    public init(
        now: @escaping @Sendable () -> Date = { Date() },
        sleep: @escaping @Sendable (TimeInterval) async throws -> Void = { try await Task.sleep(for: .seconds($0)) },
        defaults: UserDefaults? = nil,
        copies: (any JarvisCacheStorage)? = nil
    ) {
        self.now = now
        self.sleep = sleep
        self.defaults = defaults
        self.copies = copies
    }

    // MARK: Derived

    /// What Home pages through, in server order: the live messages Dan has not marked seen.
    public var pages: [JarvisHomeBriefingItem] {
        items.filter { !isSeen($0) || $0.id == openedID }
    }

    private func isSeen(_ item: JarvisHomeBriefingItem) -> Bool {
        item.seen == true || confirmedSeen.contains(item.ref)
    }

    /// Messages not yet marked seen, for the icon badge; nil until the server has answered for this account.
    public var unseenCount: Int? {
        guard isConnected, server == .ready || server == .empty else { return nil }
        return items.filter { !isSeen($0) }.count
    }

    public var phase: Phase {
        if !pages.isEmpty { return .ready }
        if let failure { return expiredUnderWait ? .unconfirmed : .failed(failure) }
        if server == .unavailable { return .unavailable }
        if server == nil { return .loading }
        if !items.isEmpty { return .caughtUp }
        return isConfirmedEmpty && !confirmationLapsed && !isConfirmationOverdue ? .empty : .unconfirmed
    }

    /// The same limit after which the Lock Screen widget stops trusting a read.
    private var isConfirmationOverdue: Bool {
        guard let readAt else { return true }
        return now().timeIntervalSince(readAt) >= JarvisWidgetPolicy.staleAfter(.briefing)
    }

    public var selectedIndex: Int {
        pages.firstIndex { $0.id == selectedID } ?? 0
    }

    public var selected: JarvisHomeBriefingItem? {
        pages.first { $0.id == selectedID } ?? pages.first
    }

    /// Messages are shown with their old text only while the last read could not be refreshed.
    public var isShowingOldItems: Bool { !pages.isEmpty && failure != nil }

    /// A follow-up needs a message that is true now and a store that is not mid-failure.
    public func isCurrent(_ item: JarvisHomeBriefingItem) -> Bool {
        item.expiresAt > now() && failure == nil && !isLoading
    }

    /// A Live call may be opened for this message: it is current and the host has not refused this copy.
    public func canFollowUp(_ item: JarvisHomeBriefingItem) -> Bool {
        !isOutdated && isCurrent(item)
    }

    // MARK: Connection

    /// Starts serving one account. A second call with the reader already set is ignored.
    public func connect(_ reader: any JarvisHomeBriefingReading) {
        guard !isConnected else { return }
        self.reader = reader
        isConnected = true
        // Only the owner's session reaches this, so what a lapse left is theirs.
        let saved = savedSeen(Self.lapsedSeenKey) ?? savedSeen(Self.seenKey)
        defaults?.removeObject(forKey: Self.lapsedSeenKey)
        account = saved?.account ?? UUID().uuidString
        unsentSeen = Self.refs(saved?.unsent)
        confirmedSeen = Self.refs(saved?.confirmed)
        saveSeen()
        restoreCopy()
        if let deferred = deferredFocus {
            deferredFocus = nil
            if now().timeIntervalSince(deferred.at) <= Self.deferredFocusWindow {
                Task { [weak self] in await self?.focus(deferred.ref) }
            }
        }
    }

    /// Shows this sign-in's last answer while the first read runs, without holding that read or this call. Only a recent
    /// one comes back, and only messages that are still true and not marked seen.
    private func restoreCopy() {
        guard let account else { return }
        let current = session
        queueCopy { [weak self] copies in
            guard let entry = await copies.read(account: account, key: Self.copyKey) else { return }
            await self?.restore(entry, session: current)
        }
    }

    /// `server` stays unknown and no follow-up is offered until the server answers. An answer that arrived first, or a
    /// sign-out meanwhile, makes the copy history.
    private func restore(_ entry: JarvisCacheEntry, session read: UUID) {
        guard read == session, readAt == nil, items.isEmpty,
              let saved = try? JSONDecoder().decode([JarvisHomeBriefingItem].self, from: entry.data) else { return }
        let age = now().timeIntervalSince(entry.fetchedAt)
        guard age >= 0, age < JarvisWidgetPolicy.staleAfter(.briefing) else { return }
        let live = saved.filter {
            $0.expiresAt > now() && $0.seen != true && !confirmedSeen.contains($0.ref) && !unsentSeen.contains($0.ref)
        }
        guard !live.isEmpty else { return }
        items = live
        readAt = entry.fetchedAt
        selectedID = live.first?.id
        isOutdated = true
        scheduleExpiry()
    }

    private func keepCopy() {
        guard let account, let readAt, !items.isEmpty, let data = try? JSONEncoder().encode(items) else {
            forgetCopy()
            return
        }
        let entry = JarvisCacheEntry(data: data, fetchedAt: readAt, validator: nil)
        queueCopy { await $0.write(entry, account: account, key: Self.copyKey) }
    }

    private func forgetCopy() {
        queueCopy { await $0.removeAll() }
    }

    private func queueCopy(_ work: @escaping @Sendable (any JarvisCacheStorage) async -> Void) {
        guard let copies else { return }
        let earlier = copyWork
        copyWork = Task {
            await earlier?.value
            await work(copies)
        }
    }

    /// Waits for the saved copy's reads and writes.
    func settleCopies() async { await copyWork?.value }

    /// Dan signed out on this iPhone, or its session was revoked: nothing owed survives, also after a lapse. This is
    /// the only thing that discards it.
    public func signOut() {
        disconnect()
        defaults?.removeObject(forKey: Self.lapsedSeenKey)
    }

    /// The sign-in lapsed or is not there: everything shown goes, the saved copy with it, and the widget copy is
    /// cleared through `onChange`. What the owner marked seen waits out of sight for him to sign in again.
    public func disconnect() {
        forgetCopy()
        if let owed = defaults?.data(forKey: Self.seenKey) {
            defaults?.set(owed, forKey: Self.lapsedSeenKey)
            defaults?.removeObject(forKey: Self.seenKey)
        }
        session = UUID()
        inflight?.cancel()
        expiry?.cancel()
        recovery?.cancel()
        holdRelease?.cancel()
        confirmationTimer?.cancel()
        confirmationTimer = nil
        confirmationLapsed = false
        recoveringRead = false
        expiredUnderWait = false
        inflight = nil
        expiry = nil
        recovery = nil
        holdRelease = nil
        holdUntil = nil
        deferredFocus = nil
        isConfirmedEmpty = false
        reader = nil
        isConnected = false
        items = []
        openedID = nil
        server = nil
        failure = nil
        isLoading = false
        notice = nil
        selectedID = nil
        generatedAt = nil
        readAt = nil
        checkedAt = nil
        isOutdated = false
        seenSend?.cancel()
        seenSend = nil
        account = nil
        unsentSeen = []
        confirmedSeen = []
        refusedSeen = []
        isSendingSeen = false
        canMarkSeen = true
        recordedSeen = 0
        reflectedSeen = 0
        visitedOrder = []
        epoch += 1
        onChange?()
    }

    // MARK: Reading

    /// Reads only when the copy is old. Safe to call from every refresh path.
    public func ensure() async {
        guard isConnected else { return }
        let age = checkedAt.map { now().timeIntervalSince($0) }
        if let age, age >= 0, age < freshLimit { return }
        await reload()
    }

    private var freshLimit: TimeInterval {
        failure != nil ? Self.freshAfterFailure : (pages.isEmpty ? Self.freshWithoutItems : Self.freshWithItems)
    }

    /// True while the server's own Retry-After holds back every read, the owner's retry included.
    public var isHeld: Bool {
        guard let holdUntil else { return false }
        return now() < holdUntil
    }

    /// Sends the first read without waiting for a surface to ask. The app calls it as soon as the account connects, so
    /// the briefing is not behind other reads. Home opens on this read, so a fault that may pass is asked about once
    /// more as part of it: two requests at most, and whoever joins it gets the final answer.
    public func prefetch() {
        startRead(atLaunch: true)
    }

    /// Reads now, unless the server named a wait. Reads that overlap share one request.
    public func reload() async {
        await startRead()?.value
    }

    /// Sends that read, or hands back the one in flight. Nil when nothing may be sent.
    @discardableResult
    private func startRead(atLaunch: Bool = false) -> Task<Void, Never>? {
        guard isConnected, let reader, !isHeld else { return nil }
        if let inflight { return inflight }
        let current = session
        let started = epoch
        let seenBefore = recordedSeen
        isLoading = true
        let task = Task { [weak self] in
            var result = await Self.answer(reader, once: atLaunch)
            if atLaunch, let again = await self?.retryAtLaunch(reader, after: result) { result = again }
            self?.finishRead(result, session: current, epoch: started, seenBefore: seenBefore)
        }
        inflight = task
        return task
    }

    private static func answer(
        _ reader: any JarvisHomeBriefingReading, once: Bool
    ) async -> Result<JarvisHomeBriefingClient.Reading, Error> {
        do { return .success(try await (once ? reader.readOnce() : reader.read())) } catch { return .failure(error) }
    }

    /// The second answer of the launch read, or nil when the first one stands: a 429 keeps its hold, and a sign-in, a
    /// refusal or an older server would only answer the same. A short wait named on a 503 is waited out first.
    private func retryAtLaunch(
        _ reader: any JarvisHomeBriefingReading, after first: Result<JarvisHomeBriefingClient.Reading, Error>
    ) async -> Result<JarvisHomeBriefingClient.Reading, Error>? {
        switch first {
        case .success(.briefing(let briefing)): guard briefing.state == .unavailable else { return nil }
        case .success(.olderServer): return nil
        case .failure(let busy as JarvisHomeBriefingBusy):
            guard busy.retryAfter <= .seconds(10) else { return nil }
            try? await sleep(JarvisHomeBriefingModel.seconds(busy.retryAfter))
        case .failure(JarvisClientError.serviceUnavailable): break
        case .failure(JarvisClientError.httpStatus(let status)): guard status >= 500 else { return nil }
        case .failure(let error): guard Self.isOffline(error) else { return nil }
        }
        guard !Task.isCancelled, !isHeld else { return nil }
        return await Self.answer(reader, once: true)
    }

    /// The one read after Proactive saw that Jarvis looked again. A read already in flight may predate the look, so it
    /// is awaited and one more is sent; with none in flight this is a single read, shared with every surface. It never
    /// asks for a new briefing, and a wait the server named holds it like any other read.
    public func reloadAfterLook() async {
        guard isConnected, !isHeld else { return }
        let current = session
        if let inflight {
            await inflight.value
            guard isConnected, session == current else { return }
        }
        await reload()
    }

    /// Chat was refused `ref`, or a reply it follows named no message. A copy that no longer holds that exact message
    /// has already moved on and is not read again.
    public func reloadAfterRefusal(of ref: JarvisHomeBriefingRef?) async {
        if let ref, !items.contains(where: { $0.ref == ref }) { return }
        await reloadAfterRefusal()
    }

    /// The host refused a follow-up as stale or unavailable, so this copy is behind however young it is. Reads again
    /// unless the server named a wait; a read already in flight is dropped. No message is offered for another
    /// follow-up until a usable answer arrives.
    public func reloadAfterRefusal() async {
        guard isConnected else { return }
        isOutdated = true
        checkedAt = nil
        epoch += 1
        let current = session
        if let inflight {
            await inflight.value
            guard isConnected, session == current else { return }
        }
        await reload()
    }

    /// Takes the briefing the server returned with a request to look again, under the rules of a read: an older answer
    /// never replaces a newer one.
    public func accept(_ briefing: JarvisHomeBriefing) {
        guard isConnected else { return }
        adopt(briefing)
        // This answer does not say what he has seen, so the next negotiated read does.
        if items.contains(where: { $0.seen == nil && !confirmedSeen.contains($0.ref) }) { checkedAt = nil }
    }

    private func finishRead(
        _ result: Result<JarvisHomeBriefingClient.Reading, Error>, session read: UUID, epoch started: Int, seenBefore: Int
    ) {
        guard read == session else { return }
        inflight = nil
        isLoading = false
        if case .failure(let error) = result, error is CancellationError { return }
        guard started == epoch else {
            // Chat refused a message meanwhile: this answer may predate it, so read again next time. A wait a 503
            // named still stands.
            if case .failure(let busy as JarvisHomeBriefingBusy) = result { hold(after: busy) }
            checkedAt = nil
            return
        }
        checkedAt = now()
        switch result {
        case .success(.briefing(let briefing)):
            reflectedSeen = seenBefore
            adopt(briefing)
            // The server answered, so receipts kept while it could not be reached go now.
            sendSeen()
        case .success(.olderServer):
            forgetCopy()
            items = []
            server = nil
            generatedAt = nil
            selectedID = nil
            isConfirmedEmpty = false
            readAt = now()
            scheduleConfirmationLapse()
            expiredUnderWait = false
            failure = .olderServer
            changed()
        case .failure(let error):
            hold(after: error)
            expiredUnderWait = false
            failure = Self.isOffline(error) ? .offline : .error
            changed()
        }
    }

    private func hold(after error: Error) {
        // A 503's wait left by the launch read holds like a 429's, but that read has had its retry, so it arms no other.
        let busy = error as? JarvisHomeBriefingBusy
        var named = busy?.retryAfter
        if case JarvisClientError.rateLimited(let wait) = error { named = wait }
        guard let named else { return }
        let seconds = min(JarvisHomeBriefingModel.seconds(named), 3_600)
        guard seconds > 0 else { return }
        let until = max(holdUntil ?? .distantPast, now().addingTimeInterval(seconds))
        holdUntil = until
        scheduleHoldRelease(until: until)
        // With nothing to show, the wait ends in one read rather than in a card that waits for a tap. The read that
        // ends a wait does not arm another, so a server that keeps answering 429 is asked once per initiating read.
        if items.isEmpty, busy == nil, !recoveringRead { scheduleReadAfterLastExpiry() }
    }

    var isHoldReleaseScheduled: Bool { holdRelease != nil }

    private func scheduleHoldRelease(until: Date) {
        holdRelease?.cancel()
        let current = session
        let wait = min(max(until.timeIntervalSince(now()), 0) + 0.005, 3_600)
        let sleep = sleep
        holdRelease = Task { [weak self] in
            try? await sleep(wait)
            guard !Task.isCancelled, let self, self.session == current else { return }
            self.holdRelease = nil
            if self.holdUntil == until { self.holdUntil = nil }
        }
    }

    // MARK: Selection

    public func select(id: String) {
        guard pages.contains(where: { $0.id == id }) else { return }
        holds += 1
        if id != selected?.id { notice = nil }
        selectedID = id
    }

    /// Steps to the previous (-1) or next (+1) message. It stops at the ends, as a swipe does.
    public func step(_ offset: Int) {
        let pages = pages
        let index = selectedIndex + offset
        guard pages.indices.contains(index) else { return }
        select(id: pages[index].id)
    }

    /// Applies a change to what Home pages through and keeps the selection: the same message, else the one that took
    /// its place.
    private func reselecting(_ change: () -> Void) {
        let shown = selected?.id
        let index = selectedIndex
        change()
        selectedID = JarvisHomeBriefingSelection.reselect(pages, id: shown, index: index)
        if selectedID != shown, notice == .latest || notice == .gone { notice = nil }
    }

    // MARK: Visit

    /// Home comes into view again. It opens on what Dan has not marked seen when the server's order changed or the
    /// message he left on is seen; otherwise he keeps his place. A read that answers at once is part of arriving. A
    /// later one, a tap that asked for a message and Dan holding the card all keep what is shown, so a refresh never
    /// changes the subject while he reads.
    public func beginVisit() async {
        guard isConnected else { return }
        let current = session
        let started = now()
        let held = holds
        openOnUnread()
        let age = checkedAt.map { now().timeIntervalSince($0) }
        if recordedSeen > reflectedSeen || age.map({ $0 >= Self.freshOnVisit }) ?? true { await reload() }
        guard session == current else { return }
        if holds == held, now().timeIntervalSince(started) < Self.arrivalWindow { openOnUnread() }
        if visitedOrder.isEmpty { visitedOrder = items.map(\.id) }
    }

    /// Dan is touching the card.
    public func readerHolds() { holds += 1 }

    /// Dan left Home: a seen message he had opened again goes.
    public func endVisit() {
        if openedID != nil { reselecting { openedID = nil } }
    }

    private func openOnUnread() {
        let order = items.map(\.id)
        guard focusing == 0, !order.isEmpty else { return }
        // A receipt still on its way, or not saved: he has been through that one.
        let unread = items.first { !isSeen($0) && !unsentSeen.contains($0.ref) }
        if order != visitedOrder {
            visitedOrder = order
            selectedID = unread?.id ?? pages.first?.id
        } else if let selected, unsentSeen.contains(selected.ref), let unread {
            selectedID = unread.id
        }
    }

    // MARK: Seen

    public func seenState(of ref: JarvisHomeBriefingRef) -> SeenState {
        if confirmedSeen.contains(ref) { return .seen }
        if unsentSeen.contains(ref) { return isSendingSeen ? .saving : .failed }
        return refusedSeen.contains(ref) ? .failed : .unseen
    }

    /// Dan pressed the eye on exactly this revision, here or on the Watch. Nothing else calls this: not swiping, time in
    /// view, leaving, opening or Continue. It never votes, dismisses or changes the message; once the server has recorded
    /// it, the message leaves what the card pages through.
    public func markSeen(_ ref: JarvisHomeBriefingRef) {
        guard canMarkSeen else { return }
        // His eye on a seen message he had opened again: it goes, and nothing is sent twice.
        if let openedID, items.contains(where: { $0.id == openedID && $0.ref == ref && isSeen($0) }) {
            reselecting { self.openedID = nil }
            return
        }
        queueSeen(ref)
    }

    private func queueSeen(_ ref: JarvisHomeBriefingRef) {
        guard isConnected, !confirmedSeen.contains(ref) else { return }
        if notice == .saveFailed || notice == .busy { notice = nil }
        refusedSeen.remove(ref)
        if !unsentSeen.contains(ref) {
            unsentSeen.append(ref)
            if unsentSeen.count > Self.maxUnsentSeen { reportNotRecorded(unsentSeen.removeFirst()) }
            saveSeen()
        }
        if isHeld { say(.busy, about: ref) }
        sendSeen()
    }

    /// A receipt from the Watch. It counts only for the sign-in whose copy the Watch showed, also when it arrives before
    /// the app has connected; then it goes with the first read.
    public func receive(_ receipt: JarvisHomeSeenReceipt) async {
        guard isConnected else {
            let key = savedSeen(Self.lapsedSeenKey) == nil ? Self.seenKey : Self.lapsedSeenKey
            guard var saved = savedSeen(key), saved.account == receipt.account else {
                onSeenNotRecorded?(receipt)
                return
            }
            if !saved.unsent.contains([receipt.id, receipt.revision]) { saved.unsent.append([receipt.id, receipt.revision]) }
            for old in Self.refs(Array(saved.unsent.dropLast(Self.maxUnsentSeen))) {
                onSeenNotRecorded?(JarvisHomeSeenReceipt(account: saved.account, ref: old))
            }
            saved.unsent = Array(saved.unsent.suffix(Self.maxUnsentSeen))
            write(saved, to: key)
            return
        }
        guard receipt.account == account else {
            onSeenNotRecorded?(receipt)
            return
        }
        // The Watch's copy is behind: hand it the confirmed one.
        if confirmedSeen.contains(receipt.ref) { onChange?() }
        // His press there asks the server even if it could not record one before.
        queueSeen(receipt.ref)
        await refreshAfterSeen()
    }

    /// Reads once after receipts, so the server's new order reaches the widgets and the Watch, and Home's next visit
    /// opens on it. The message on screen stays. It reads only; nothing is generated.
    public func refreshAfterSeen() async {
        await seenSend?.value
        guard isConnected, recordedSeen > reflectedSeen || checkedAt == nil else { return }
        await reload()
    }

    /// Waits for the receipts on their way.
    func settleSeen() async { await seenSend?.value }

    /// The sign-in the copies name, also while the app is starting in the background and has not connected yet. It is
    /// nil once signed out.
    public var signedInAccount: String? { account ?? savedSeen(Self.seenKey)?.account }

    private func sendSeen() {
        guard seenSend == nil, isConnected, !isHeld, let reader, !unsentSeen.isEmpty else { return }
        let current = session
        isSendingSeen = true
        seenSend = Task { [weak self] in await self?.sendSeenReceipts(reader, session: current) }
    }

    private func sendSeenReceipts(_ reader: any JarvisHomeBriefingReading, session current: UUID) async {
        var wasChanged = false
        sending: while session == current, !isHeld, let ref = unsentSeen.first {
            let result: Result<JarvisHomeBriefingClient.Seeing, Error>
            do { result = .success(try await reader.markSeen(id: ref.id, expectedRevision: ref.revision)) } catch {
                result = .failure(error)
            }
            // A sign-out or a lapse in the meantime owns what was waiting; this answer changes nothing.
            guard session == current else { return }
            switch result {
            case .success(.recorded):
                recordedSeen += 1
                canMarkSeen = true
                if notice == .saveFailed || notice == .busy { notice = nil }
                confirm(ref)
                // Nothing else may have changed: the Watch and the widgets hear of it now.
                onChange?()
            case .success(.stale):
                wasChanged = true
                say(.changed, about: ref)
                reportNotRecorded(ref)
            case .success(.olderServer):
                canMarkSeen = false
                unsentSeen.forEach(reportNotRecorded)
                unsentSeen = []
            case .failure(let error):
                hold(after: error)
                var isLimited = false
                if case JarvisClientError.rateLimited = error { isLimited = true }
                say(isLimited ? .busy : .saveFailed, about: ref)
                if Self.isTransient(error) { break sending } // Kept for after the next successful read.
                refusedSeen.insert(ref)
                reportNotRecorded(ref)
            }
            unsentSeen.removeAll { $0 == ref }
            saveSeen()
        }
        guard session == current else { return }
        seenSend = nil
        isSendingSeen = false
        // The message he marked is another now: read it.
        if wasChanged {
            checkedAt = nil
            await reload()
        }
    }

    /// The server has this revision as seen.
    private func confirm(_ ref: JarvisHomeBriefingRef) {
        guard !confirmedSeen.contains(ref) else { return }
        reselecting {
            confirmedSeen.append(ref)
            if confirmedSeen.count > Self.rememberedSeen { confirmedSeen.removeFirst() }
            unsentSeen.removeAll { $0 == ref }
        }
        refusedSeen.remove(ref)
        saveSeen()
    }

    private func say(_ value: Notice, about ref: JarvisHomeBriefingRef) {
        if selected?.ref == ref { notice = value }
    }

    private func reportNotRecorded(_ ref: JarvisHomeBriefingRef) {
        if let account { onSeenNotRecorded?(JarvisHomeSeenReceipt(account: account, ref: ref)) }
    }

    private static func isTransient(_ error: Error) -> Bool {
        if error is CancellationError || isOffline(error) { return true }
        switch error {
        // Not answered: the receipt is still owed once the sign-in is good again.
        case JarvisClientError.signInRequired: return true
        case JarvisClientError.serviceUnavailable, JarvisClientError.rateLimited: return true
        case JarvisClientError.httpStatus(let status): return status >= 500
        default: return false
        }
    }

    private static func refs(_ pairs: [[String]]?) -> [JarvisHomeBriefingRef] {
        (pairs ?? []).compactMap { $0.count == 2 ? JarvisHomeBriefingRef(id: $0[0], revision: $0[1]) : nil }
    }

    private func savedState(_ account: String) -> SavedSeen {
        SavedSeen(account: account, unsent: unsentSeen.map { [$0.id, $0.revision] },
                  confirmed: confirmedSeen.map { [$0.id, $0.revision] })
    }

    private func savedSeen(_ key: String) -> SavedSeen? {
        defaults?.data(forKey: key).flatMap { try? JSONDecoder().decode(SavedSeen.self, from: $0) }
    }

    private func write(_ seen: SavedSeen, to key: String) {
        defaults?.set(try? JSONEncoder().encode(seen), forKey: key)
    }

    private func saveSeen() {
        guard let account else { return }
        write(savedState(account), to: Self.seenKey)
    }

    public func clearNotice() { notice = nil }

    /// Opens the message a Lock Screen tap named. The tap reads the briefing, and only an answer that arrived after the
    /// tap decides: the exact revision opens quietly, another revision says only that the latest version is shown, a
    /// message that is gone says so. A tap that has no answer (the read failed or the server asked the app to wait)
    /// claims nothing, and one that finds the account changed meanwhile does nothing. A tap before an account is
    /// connected waits for the account's first read. Opening a message does not mark it seen.
    public func focus(_ ref: JarvisHomeBriefingRef?) async {
        guard isConnected else {
            deferredFocus = DeferredFocus(ref: ref, at: now())
            return
        }
        let current = session
        let before = confirmations
        focusing += 1
        defer {
            focusing -= 1
            visitedOrder = items.map(\.id)
            holds += 1
        }
        await reload()
        guard isConnected, session == current else { return }
        guard failure == nil, confirmations > before else {
            if let ref, let held = items.first(where: { $0.id == ref.id }) { open(held) }
            return
        }
        switch JarvisHomeBriefingOpening.resolve(ref, live: items, state: server ?? .empty) {
        case .current(let item):
            open(item)
        case .revised(let item):
            open(item)
            notice = .latest
        case .gone:
            selectedID = pages.first?.id
            notice = .gone
        case .nothing:
            break
        }
    }

    /// Shows the message a tap named, seen or not: a seen one is kept for this visit, so it is never reported gone.
    private func open(_ item: JarvisHomeBriefingItem) {
        openedID = isSeen(item) ? item.id : nil
        selectedID = item.id
    }

    // MARK: Expiry

    /// Drops the messages that have stopped being true. Called by the timer and by tests. When the last one goes, one
    /// read is scheduled (like the Windows store): after the freshness window and any wait the server named, shared
    /// with any other read, never repeated and never a request for a new briefing.
    public func expire() {
        let live = items.filter { $0.expiresAt > now() }
        guard live.count != items.count else {
            scheduleExpiry()
            return
        }
        reselecting { items = live }
        if live.isEmpty {
            // Only a wait the server asked for counts; a plain offline or error failure keeps its own report.
            expiredUnderWait = failure != nil && isHeld
            scheduleReadAfterLastExpiry()
        }
        changed()
    }

    /// How long until the read after the last expiry may be sent.
    func readAfterLastExpiryDelay() -> TimeInterval {
        let current = now()
        var due = (checkedAt ?? .distantPast).addingTimeInterval(freshLimit)
        if let holdUntil { due = max(due, holdUntil) }
        return max(0, due.timeIntervalSince(current)) + 0.005
    }

    var isReadAfterLastExpiryScheduled: Bool { recovery != nil }

    private func scheduleReadAfterLastExpiry() {
        guard isConnected else { return }
        recovery?.cancel()
        let current = session
        let wait = readAfterLastExpiryDelay()
        let sleep = sleep
        recovery = Task { [weak self] in
            var wait = wait
            while true {
                try? await sleep(wait)
                guard !Task.isCancelled, let self, self.session == current else { return }
                // A wait the server named after this was scheduled moves the read; it is never sent early.
                let remaining = self.readAfterLastExpiryDelay()
                if remaining > 0.01 {
                    wait = remaining
                    continue
                }
                self.recovery = nil
                self.recoveringRead = true
                await self.ensure()
                if self.session == current { self.recoveringRead = false }
                return
            }
        }
    }

    // MARK: Private

    private func adopt(_ briefing: JarvisHomeBriefing) {
        confirmations += 1
        if let incoming = briefing.generatedAt, let held = generatedAt, incoming < held { return }
        let index = selectedIndex
        let live = briefing.live(at: now())
        for item in live where item.seen == true { confirm(item.ref) }
        if live.contains(where: { $0.seen != nil }) { canMarkSeen = true }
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
            isOutdated = false
            generatedAt = briefing.generatedAt ?? generatedAt
            keepCopy()
        }
        // An answer of the server that leaves nothing to show (empty, or all dismissed) is a confirmation; messages
        // that merely ran out here are not, and `expire()` leaves this false.
        isConfirmedEmpty = failure == nil && briefing.state != .unavailable && items.isEmpty
        confirmationLapsed = false
        expiredUnderWait = false
        scheduleConfirmationLapse()
        selectedID = JarvisHomeBriefingSelection.reselect(pages, id: selectedID, index: index)
        changed()
    }

    var isConfirmationLapseScheduled: Bool { confirmationTimer != nil }

    /// One timer per confirmed "empty" answer, with the same limit the Lock Screen widget uses. When it ends the card
    /// shows the neutral state; nothing is read, and another answer arrives only through the usual refresh paths.
    private func scheduleConfirmationLapse() {
        confirmationTimer?.cancel()
        confirmationTimer = nil
        guard isConnected, isConfirmedEmpty, let readAt else { return }
        let current = session
        let limit = JarvisWidgetPolicy.staleAfter(.briefing)
        let sleep = sleep
        let first = max(0, readAt.addingTimeInterval(limit).timeIntervalSince(now())) + 0.005
        confirmationTimer = Task { [weak self] in
            var wait = first
            while true {
                try? await sleep(wait)
                guard !Task.isCancelled, let self, self.session == current else { return }
                let remaining = readAt.addingTimeInterval(limit).timeIntervalSince(self.now())
                if remaining > 0.01 {
                    wait = remaining + 0.005
                    continue
                }
                self.confirmationTimer = nil
                if self.isConfirmedEmpty {
                    self.confirmationLapsed = true
                    self.onChange?()
                }
                return
            }
        }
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
        let sleep = sleep
        expiry = Task { [weak self] in
            try? await sleep(wait)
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
        // `empty` is claimed only for an empty answer of the server. Messages that ran out here stay `ready` with
        // nothing live, which the widget does not take for an empty briefing.
        let state: JarvisHomeBriefingWidgetData.State
        if !items.isEmpty {
            state = .ready
        } else if failure == .olderServer {
            state = .olderServer
        } else if server == .unavailable {
            state = .unavailable
        } else {
            state = isConfirmedEmpty ? .empty : .ready
        }
        let entries = items.map {
            JarvisHomeBriefingWidgetData.Entry(
                id: $0.id, revision: $0.revision, headline: $0.headline, highlights: $0.highlights, expiresAt: $0.expiresAt,
                seen: isSeen($0) ? true : nil
            )
        }
        let data = JarvisHomeBriefingWidgetData(
            generatedAt: readAt, state: state, serverGeneratedAt: generatedAt, entries: entries, account: account)
        let status: JarvisWidgetSnapshot.Section<JarvisHomeBriefingWidgetData>.Status =
            failure == .offline ? .offline : (failure == .error ? .error : .ok)
        return .init(status: status, value: data)
    }

    /// What the Watch keeps of the briefing: the widget's copy, so the glance follows the Lock Screen rule, plus the
    /// full text of each message that copy carries, so a tap on the glance can open the very same message. The text
    /// is what this store already holds from its one read; nothing is read again and no model runs. Cleared with the
    /// widget copy on a disconnect. A message is seen here only once the server has said so.
    func watchBriefing(sentAt: Date) -> WatchHomeBriefing {
        let section = widgetSection()
        let carried = Set(section.value?.entries.map(\.ref) ?? [])
        let bodies = items.filter { carried.contains($0.ref) }.map {
            WatchHomeBriefing.Body(id: $0.id, revision: $0.revision, text: $0.body,
                                   seen: isSeen($0) ? true : $0.seen)
        }
        return WatchHomeBriefing(section: section, bodies: bodies, sentAt: sentAt)
    }
}
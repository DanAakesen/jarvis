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

    /// How long a message stays before the next: 18 to 25 seconds, longer for a longer text (Windows `dwellMs`).
    public static func dwell(for item: JarvisHomeBriefingItem) -> TimeInterval {
        min(25, max(18, 14 + 0.06 * Double(item.headline.utf16.count + item.body.utf16.count)))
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
        /// The message the Lock Screen named has another revision now. The server changes the revision for a vote as
        /// well as for new text, so this says only that the latest version is shown, never that the content changed.
        case latest
        /// The message the Lock Screen showed has expired, been dismissed or replaced.
        case gone
    }

    /// What the card draws.
    public enum Phase: Equatable, Sendable {
        case loading, ready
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
    static let rememberedGone = 200
    /// A press this soon after an automatic turn was meant for the message that was there before.
    public static let settleWindow: TimeInterval = 1

    /// Live messages in the order the server sent them.
    public private(set) var items: [JarvisHomeBriefingItem] = []
    public private(set) var server: JarvisHomeBriefing.State?
    public private(set) var failure: Failure?
    public private(set) var isLoading = false
    public private(set) var pending: Set<String> = []
    public private(set) var notice: Notice?
    public private(set) var selectedID: String?
    /// What Dan last chose with pause or play; nil is the default, where messages turn unless motion is off.
    public private(set) var turnChoice: Bool?
    @ObservationIgnored private var lastTurn: (from: String, at: Date)?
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
    @ObservationIgnored private var gone: [String] = []
    @ObservationIgnored private var epoch = 0
    @ObservationIgnored private var inflight: Task<Void, Never>?
    @ObservationIgnored private var expiry: Task<Void, Never>?
    /// The one read after the last message expired. It waits for the freshness window and for any wait the server named.
    @ObservationIgnored private var recovery: Task<Void, Never>?
    /// No read is sent before this instant: the server named a wait (Retry-After) on a read or a vote. Observed so the
    /// card can say it and enable Retry again when the wait is over (`holdRelease` clears it).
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
    @ObservationIgnored private var voteWaiters: [CheckedContinuation<Void, Never>] = []
    @ObservationIgnored private var deferredFocus: DeferredFocus?

    /// A widget tap that arrived before an account was connected. It is applied to the account that connects within
    /// `deferredFocusWindow`, after that account's own first read, and dropped by a disconnect.
    private struct DeferredFocus {
        let ref: JarvisHomeBriefingRef?
        let at: Date
    }

    static let deferredFocusWindow: TimeInterval = 30

    public init(
        now: @escaping @Sendable () -> Date = { Date() },
        sleep: @escaping @Sendable (TimeInterval) async throws -> Void = { try await Task.sleep(for: .seconds($0)) }
    ) {
        self.now = now
        self.sleep = sleep
    }

    // MARK: Derived

    public var phase: Phase {
        if !items.isEmpty { return .ready }
        if let failure { return expiredUnderWait ? .unconfirmed : .failed(failure) }
        if server == .unavailable { return .unavailable }
        if server == nil { return .loading }
        return isConfirmedEmpty && !confirmationLapsed && !isConfirmationOverdue ? .empty : .unconfirmed
    }

    /// The same limit after which the Lock Screen widget stops trusting a read.
    private var isConfirmationOverdue: Bool {
        guard let readAt else { return true }
        return now().timeIntervalSince(readAt) >= JarvisWidgetPolicy.staleAfter(.briefing)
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
        if let deferred = deferredFocus {
            deferredFocus = nil
            if now().timeIntervalSince(deferred.at) <= Self.deferredFocusWindow {
                Task { [weak self] in await self?.focus(deferred.ref) }
            }
        }
    }

    /// Forgets everything: another account, a sign-out. The widget copy is cleared through `onChange`.
    public func disconnect() {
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
        server = nil
        failure = nil
        isLoading = false
        pending = []
        notice = nil
        selectedID = nil
        turnChoice = nil
        lastTurn = nil
        generatedAt = nil
        readAt = nil
        checkedAt = nil
        isOutdated = false
        gone = []
        epoch += 1
        releaseVoteWaiters()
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
        failure != nil ? Self.freshAfterFailure : (items.isEmpty ? Self.freshWithoutItems : Self.freshWithItems)
    }

    /// True while the server's own Retry-After holds back every read, the owner's retry included.
    public var isHeld: Bool {
        guard let holdUntil else { return false }
        return now() < holdUntil
    }

    /// Reads now, unless the server named a wait. Reads that overlap share one request.
    public func reload() async {
        guard isConnected, let reader, !isHeld else { return }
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
    /// never replaces a newer one, and while a vote or dismissal is on its way that answer decides.
    public func accept(_ briefing: JarvisHomeBriefing) {
        guard isConnected, pending.isEmpty else { return }
        adopt(briefing)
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
        guard case JarvisClientError.rateLimited(let retryAfter) = error, let retryAfter else { return }
        let seconds = min(Double(retryAfter.components.seconds), 3_600)
        guard seconds > 0 else { return }
        let until = max(holdUntil ?? .distantPast, now().addingTimeInterval(seconds))
        holdUntil = until
        scheduleHoldRelease(until: until)
        // With nothing to show, the wait ends in one read rather than in a card that waits for a tap. The read that
        // ends a wait does not arm another, so a server that keeps answering 429 is asked once per initiating read.
        if items.isEmpty, !recoveringRead { scheduleReadAfterLastExpiry() }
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
        guard items.contains(where: { $0.id == id }) else { return }
        lastTurn = nil
        selectedID = id
    }

    /// Steps to the previous (-1) or next (+1) message, wrapping.
    public func step(_ offset: Int) {
        guard items.count > 1 else { return }
        lastTurn = nil
        selectedID = items[JarvisHomeBriefingSelection.step(from: selectedIndex, by: offset, count: items.count)].id
    }

    // MARK: Turning

    public func wantsTurns(motionOff: Bool) -> Bool { turnChoice ?? !motionOff }

    public func setTurns(_ turns: Bool) { turnChoice = turns }

    /// Keeps the selected message for its reading time, then shows the next. The card cancels this while anything
    /// holds the message; a change of selection or revision meanwhile keeps what is shown. It reads nothing.
    public func turnAfterDwell() async {
        guard items.count > 1, let shown = selected else { return }
        let current = session
        try? await sleep(JarvisHomeBriefingSelection.dwell(for: shown))
        guard !Task.isCancelled, session == current, pending.isEmpty, items.count > 1,
              selected?.ref == shown.ref else { return }
        selectedID = items[JarvisHomeBriefingSelection.step(from: selectedIndex, by: 1, count: items.count)].id
        lastTurn = (shown.id, now())
    }

    /// Called before a press acts on the selected message. Right after an automatic turn the previous message is
    /// shown again first, so the press lands on what Dan was reading. True when it did that.
    @discardableResult
    public func settleRecentTurn() -> Bool {
        defer { lastTurn = nil }
        guard let turn = lastTurn, now().timeIntervalSince(turn.at) < Self.settleWindow,
              items.contains(where: { $0.id == turn.from }) else { return false }
        selectedID = turn.from
        return true
    }

    public func clearNotice() { notice = nil }

    /// Opens the message a Lock Screen tap named. The tap waits for a vote or dismissal in flight, then reads the
    /// briefing, and only an answer that arrived after the tap decides: the exact revision opens quietly, another
    /// revision says only that the latest version is shown, a message that is gone says so. A tap that has no answer
    /// (the read failed or the server asked the app to wait) claims nothing, and one that finds the account changed
    /// meanwhile does nothing. A tap before an account is connected waits for the account's first read.
    public func focus(_ ref: JarvisHomeBriefingRef?) async {
        guard isConnected else {
            deferredFocus = DeferredFocus(ref: ref, at: now())
            return
        }
        let current = session
        let before = confirmations
        await untilNoVote()
        guard isConnected, session == current else { return }
        await reload()
        guard isConnected, session == current else { return }
        // A turn during the read is not what he asked for, so no press goes back past the tapped message.
        lastTurn = nil
        guard failure == nil, confirmations > before else {
            if let ref, items.contains(where: { $0.id == ref.id }) { selectedID = ref.id }
            return
        }
        switch JarvisHomeBriefingOpening.resolve(ref, live: items, state: server ?? .empty) {
        case .current(let item):
            selectedID = item.id
        case .revised(let item):
            selectedID = item.id
            notice = .latest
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
            hold(after: error)
            if case JarvisClientError.rateLimited = error { notice = .busy } else { notice = .saveFailed }
        }
        pending.remove(id)
        epoch += 1
        releaseVoteWaiters()
        changed()
        if checkedAt == nil { await reload() }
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
        let index = selectedIndex
        items = live
        selectedID = JarvisHomeBriefingSelection.reselect(live, id: selectedID, index: index)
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

    /// Suspends while a vote or dismissal is being sent; its answer replaces the briefing the tap would resolve against.
    private func untilNoVote() async {
        while !pending.isEmpty, isConnected {
            await withCheckedContinuation { voteWaiters.append($0) }
        }
    }

    private func releaseVoteWaiters() {
        guard pending.isEmpty || !isConnected else { return }
        let waiters = voteWaiters
        voteWaiters = []
        for waiter in waiters { waiter.resume() }
    }

    private func forget(_ id: String) {
        gone.removeAll { $0 == id }
        gone.append(id)
        if gone.count > Self.rememberedGone { gone.removeFirst(gone.count - Self.rememberedGone) }
    }

    private func adopt(_ briefing: JarvisHomeBriefing) {
        confirmations += 1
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
            isOutdated = false
            generatedAt = briefing.generatedAt ?? generatedAt
        }
        // An answer of the server that leaves nothing to show (empty, or all dismissed) is a confirmation; messages
        // that merely ran out here are not, and `expire()` leaves this false.
        isConfirmedEmpty = failure == nil && briefing.state != .unavailable && items.isEmpty
        confirmationLapsed = false
        expiredUnderWait = false
        scheduleConfirmationLapse()
        selectedID = JarvisHomeBriefingSelection.reselect(items, id: selectedID, index: index)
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
                id: $0.id, revision: $0.revision, headline: $0.headline, highlights: $0.highlights, expiresAt: $0.expiresAt
            )
        }
        let data = JarvisHomeBriefingWidgetData(generatedAt: readAt, state: state, serverGeneratedAt: generatedAt, entries: entries)
        let status: JarvisWidgetSnapshot.Section<JarvisHomeBriefingWidgetData>.Status =
            failure == .offline ? .offline : (failure == .error ? .error : .ok)
        return .init(status: status, value: data)
    }

    /// What the Watch keeps of the briefing: the widget's copy, so the glance follows the Lock Screen rule, plus the
    /// full text of each message that copy carries, so a tap on the glance can open the very same message. The text
    /// is what this store already holds from its one read; nothing is read again and no model runs. Cleared with the
    /// widget copy on a disconnect.
    func watchBriefing(sentAt: Date) -> WatchHomeBriefing {
        let section = widgetSection()
        let carried = Set(section.value?.entries.map(\.ref) ?? [])
        let bodies = items.filter { carried.contains($0.ref) }
            .map { WatchHomeBriefing.Body(id: $0.id, revision: $0.revision, text: $0.body) }
        return WatchHomeBriefing(section: section, bodies: bodies, sentAt: sentAt)
    }
}
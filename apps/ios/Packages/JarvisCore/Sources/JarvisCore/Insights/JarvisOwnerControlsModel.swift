import Foundation
import Observation

/// One owner read: the last good value stays on screen when a later read fails, with the time it was read.
public struct JarvisOwnerSlot<Value: Equatable & Sendable>: Equatable, Sendable {
    public var value: Value?
    public var failure: JarvisInsightsFailure?
    public var isLoading = false
    public var loadedAt: Date?

    public init() {}

    /// A failed read with an older value still showing: say so instead of hiding it.
    public var isStale: Bool { value != nil && failure != nil }
}

/// The store behind the owner controls that sit inside existing pages (Proactive, Status, Settings).
/// Reads never write. Revision-guarded settings (PI budget, iPhone voice) save in place through
/// `JarvisGuardedAutosave`; a conflict or failure keeps the owner's draft.
@MainActor @Observable
public final class JarvisOwnerControlsModel {
    public enum WriteOutcome: Equatable, Sendable {
        case saved
        case unchanged
        case invalid
        case conflict
        case unavailable
        /// The rating and note are saved, but the backend could not mirror them onto the linked finding yet.
        /// `retryUnconfirmedRating` sends the same request again once the list is read.
        case partiallySaved
        /// A retry was not sent because another device has changed the message since.
        case superseded
        case failed(JarvisInsightsFailure)
    }

    /// A thumb the backend saved but could not mirror onto the finding it came from.
    public struct UnconfirmedRating: Equatable, Sendable {
        public let up: Bool
        public let note: String?
    }

    public private(set) var watches = JarvisOwnerSlot<JarvisWatchesSnapshot>()
    public private(set) var spending = JarvisOwnerSlot<JarvisSpendingBreakdown>()
    public private(set) var summary = JarvisOwnerSlot<JarvisConversationSummaryStatus>()
    public private(set) var inbox = JarvisOwnerSlot<JarvisInboxStatus>()
    public private(set) var limits = JarvisOwnerSlot<JarvisDailyLimits>()
    public private(set) var reminders = JarvisOwnerSlot<JarvisReminderList>()
    public private(set) var outreach = JarvisOwnerSlot<[JarvisOutreachRecord]>()
    public private(set) var piBudget = JarvisOwnerSlot<JarvisPiBudget>()
    public private(set) var voice = JarvisOwnerSlot<JarvisVoiceSettings>()

    /// In-place saves for the two revision-guarded settings. Reading adopts a value and never writes.
    public let budgetField = JarvisGuardedAutosave<JarvisBudgetCap, String>()
    public let voiceField = JarvisGuardedAutosave<JarvisVoiceValues, String>(
        merge: { JarvisVoiceValues.merged(draft: $0, from: $1, onto: $2) }
    )
    /// The Home briefing status and its separate monthly ceiling (shown on Proactive → Checks). Its briefing is the
    /// store it was made with, which the app shares with Home and the Lock Screen widget.
    public let homeBriefing: JarvisHomeBriefingModel

    public private(set) var writing = false
    public private(set) var reminderMessage: [String: String] = [:]
    public private(set) var ratingFailure: String?
    /// Messages whose thumb is saved but not yet mirrored onto their finding, with the thumb and note that were sent.
    public private(set) var unconfirmedRatings: [String: UnconfirmedRating] = [:]
    /// Notes the owner has typed for a message and not yet saved, by message id. Held here, not in a row, so a note
    /// survives the message moving between To review and Reviewed. A message with no entry has not been edited.
    public private(set) var outreachDrafts: [String: String] = [:]
    /// Outreach messages with a rating save on the way: a second save for the same message waits until it is done.
    public private(set) var ratingInFlight: Set<String> = []
    /// Raised each time a rating the server confirmed also moved a Proactive finding's rating (the message came from
    /// one), so the findings list reads again instead of showing the older rating.
    public private(set) var linkedItemRatingVersion = 0

    @ObservationIgnored private var client: JarvisOwnerControlsClient?
    @ObservationIgnored private var generation = 0
    @ObservationIgnored private let now: @Sendable () -> Date
    @ObservationIgnored private var onFailure: (@MainActor (Error) -> Void)?
    /// Ratings the server confirmed, with when: a list read that began before one is older than it and gets it laid over.
    /// A partial save is laid over the same way, as the message the backend holds for its own side, with no rated time.
    @ObservationIgnored private var outreachConfirmed: [String: (record: JarvisOutreachRecord, version: Int)] = [:]
    @ObservationIgnored private var outreachVersion = 0
    @ObservationIgnored private var outreachReloadQueued = false
    /// The version at which the newest successful list read began. A partial save is judged only by a read that began
    /// after it; until one succeeds, the retry stays on offer wherever the message is listed.
    @ObservationIgnored private var lastGoodReadBegan = -1
    @ObservationIgnored private var unconfirmedVersion: [String: Int] = [:]

    public init(
        client: JarvisOwnerControlsClient? = nil,
        briefing: JarvisHomeBriefingStore? = nil,
        now: @escaping @Sendable () -> Date = { Date() }
    ) {
        self.client = client
        self.now = now
        self.homeBriefing = JarvisHomeBriefingModel(briefing: briefing)
        budgetField.bind { [weak self] cap, revision in
            guard let self else { throw CancellationError() }
            return try await self.writeBudget(cap, revision)
        }
        voiceField.bind { [weak self] values, revision in
            guard let self else { throw CancellationError() }
            return try await self.writeVoice(values, revision)
        }
    }

    public func bind(client: JarvisOwnerControlsClient?, onFailure: (@MainActor (Error) -> Void)? = nil) {
        self.client = client
        self.onFailure = onFailure ?? self.onFailure
        homeBriefing.bind(client: client?.homeBriefing, onFailure: onFailure)
    }

    /// Sign-out or a new session: nothing from the last owner is kept.
    public func resetSession() {
        generation += 1
        watches = .init(); spending = .init(); summary = .init(); inbox = .init(); limits = .init()
        reminders = .init(); outreach = .init(); piBudget = .init(); voice = .init()
        budgetField.reset(); voiceField.reset(); homeBriefing.reset()
        writing = false; reminderMessage = [:]; ratingFailure = nil; unconfirmedRatings = [:]
        ratingInFlight = []; outreachConfirmed = [:]; outreachVersion = 0; linkedItemRatingVersion = 0
        outreachReloadQueued = false; outreachDrafts = [:]; lastGoodReadBegan = -1; unconfirmedVersion = [:]
    }

    // MARK: Reads (never write)

    private func run<Value: Equatable & Sendable>(
        _ slot: ReferenceWritableKeyPath<JarvisOwnerControlsModel, JarvisOwnerSlot<Value>>,
        accepting: (@MainActor (Value) -> Bool)? = nil,
        transform: (@MainActor (Value) -> Value)? = nil,
        _ fetch: @Sendable (JarvisOwnerControlsClient) async throws -> Value?
    ) async {
        guard let client else {
            if self[keyPath: slot].value == nil { self[keyPath: slot].failure = .notConfigured }
            return
        }
        guard !self[keyPath: slot].isLoading else { return }
        let started = generation
        self[keyPath: slot].isLoading = true
        defer { if started == generation { self[keyPath: slot].isLoading = false } }
        do {
            let value = try await fetch(client)
            guard started == generation else { return }
            // A read that began before a save finished is older than that save and is dropped.
            if let value, let accepting, !accepting(value) { return }
            if let value { self[keyPath: slot].value = transform?(value) ?? value }
            self[keyPath: slot].failure = value == nil ? .unavailable : nil
            if value != nil { self[keyPath: slot].loadedAt = now() }
        } catch {
            guard started == generation else { return }
            self[keyPath: slot].failure = JarvisInsightsFailure(error)
            onFailure?(error)
        }
    }

    public func loadWatches() async { await run(\.watches) { try await $0.watches() } }
    public func loadSpending() async { await run(\.spending) { try await $0.spending() } }
    public func loadSummary() async { await run(\.summary) { try await $0.conversationSummary() } }
    public func loadInbox() async { await run(\.inbox) { try await $0.inboxStatus() } }
    public func loadLimits() async { await run(\.limits) { try await $0.dailyLimits() } }
    public func loadReminders() async { await run(\.reminders) { try await $0.reminders() } }
    /// A read that began before a confirmed rating is older than it, so that rating is laid over what it returned. A call
    /// made while a read is running is not dropped: the read runs once more when the first one is done, so a change made
    /// meanwhile (on this phone or by the server) is not missed. What a read shows then settles the notes still waiting
    /// and the thumbs still unconfirmed (`reconcileOutreach`).
    public func loadOutreach() async {
        if outreach.isLoading { outreachReloadQueued = true; return }
        repeat {
            outreachReloadQueued = false
            let began = outreachVersion
            await run(\.outreach, transform: { [self] records in
                lastGoodReadBegan = max(lastGoodReadBegan, began)
                let shown = records.map { record in
                    guard let confirmed = outreachConfirmed[record.id], confirmed.version > began else { return record }
                    return confirmed.record
                }
                reconcileOutreach(with: shown, began: began)
                return shown
            }) { try await $0.outreach() }
        } while outreachReloadQueued
    }

    /// Settles local state against a list the server returned. A typed note the server already holds is dropped. A thumb
    /// that was saved but not mirrored is forgotten once a read that began after the save shows the message with a
    /// different thumb or note, or no longer lists it, so it never comes back if the message later changes again.
    private func reconcileOutreach(with records: [JarvisOutreachRecord], began: Int) {
        for (id, pending) in unconfirmedRatings where began >= (unconfirmedVersion[id] ?? 0) {
            if let record = records.first(where: { $0.id == id }), Self.matches(record, pending) { continue }
            unconfirmedRatings[id] = nil
            unconfirmedVersion[id] = nil
        }
        for (id, draft) in outreachDrafts {
            guard let record = records.first(where: { $0.id == id }) else { continue }
            let held = record.ratingNote?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            if !held.isEmpty, draft.trimmingCharacters(in: .whitespacesAndNewlines) == held { outreachDrafts[id] = nil }
        }
    }

    public func loadPiBudget() async {
        let field = budgetField
        let ticket = field.writeCount
        await run(\.piBudget, accepting: { next in
            guard field.writeCount == ticket, !field.isSaving else { return false }
            field.adopt(.init(value: next.capValue, revision: next.revision))
            return true
        }) { try await $0.piBudget() }
    }

    public func loadVoice() async {
        let field = voiceField
        let ticket = field.writeCount
        await run(\.voice, accepting: { next in
            guard field.writeCount == ticket, !field.isSaving else { return false }
            field.adopt(.init(value: JarvisVoiceValues(next), revision: next.revision))
            return true
        }) { try await $0.voiceSettings() }
    }

    // MARK: PI monthly budget (saved in place, shared with Windows and Chat)

    /// The cap on screen: the owner's draft while typing, else what is saved.
    public var displayedBudget: Double? {
        switch budgetField.displayed {
        case .custom(let value): value
        case .standard: piBudget.value?.defaultCapDkk
        case nil: nil
        }
    }

    /// Stages a cap. A value outside the server's range, or with more than two decimals, is refused and nothing is
    /// staged. A fractional amount such as 125.50 is kept exactly.
    @discardableResult
    public func editBudget(_ cap: JarvisBudgetCap, timing: JarvisAutosaveTiming = .staged) -> Bool {
        guard let saved = piBudget.value else { return false }
        var cap = cap
        if case .custom(let value) = cap {
            guard let valid = saved.validCap(value) else { return false }
            cap = .custom(valid)
        }
        budgetField.edit(cap, timing: timing)
        return true
    }

    private func writeBudget(_ cap: JarvisBudgetCap, _ revision: String) async throws -> JarvisGuardedWrite<JarvisBudgetCap, String> {
        guard let client else { throw JarvisClientError.invalidBaseURL }
        let started = generation
        let dkk: Double? = if case .custom(let value) = cap { value } else { nil }
        let result = try await client.updatePiBudget(monthlyCapDkk: dkk, expectedRevision: revision)
        guard started == generation else { throw CancellationError() }
        switch result {
        case .saved(let next):
            applyBudget(next)
            return .saved(.init(value: next.capValue, revision: next.revision))
        case .conflict(let current):
            let latest: JarvisPiBudget?
            if let current { latest = current } else { latest = try? await client.piBudget() }
            guard started == generation else { throw CancellationError() }
            if let latest { applyBudget(latest) }
            return .conflict(latest.map { .init(value: $0.capValue, revision: $0.revision) })
        }
    }

    private func applyBudget(_ next: JarvisPiBudget) {
        piBudget.value = next
        piBudget.failure = nil
        piBudget.loadedAt = now()
    }

    // MARK: Voice (this iPhone only; Windows keeps its own)

    /// Changes the displayed voice form. Dropdowns and switches save at once, the slider when it is released.
    public func editVoice(timing: JarvisAutosaveTiming = .now, _ mutation: (inout JarvisVoiceValues) -> Void) {
        guard var values = voiceField.displayed else { return }
        mutation(&values)
        values.speed = JarvisVoiceValues.quantized(values.speed)
        voiceField.edit(values, timing: timing)
    }

    private func writeVoice(_ values: JarvisVoiceValues, _ revision: String) async throws -> JarvisGuardedWrite<JarvisVoiceValues, String> {
        guard let client else { throw JarvisClientError.invalidBaseURL }
        let started = generation
        guard let base = voiceField.saved?.value else { throw JarvisClientError.invalidBaseURL }
        let patch = values.patch(against: base)
        guard !patch.isEmpty else { return .saved(.init(value: base, revision: revision)) }
        let result = try await client.updateVoiceSettings(patch, expectedRevision: revision)
        guard started == generation else { throw CancellationError() }
        switch result {
        case .saved(let next):
            applyVoice(next)
            return .saved(.init(value: JarvisVoiceValues(next), revision: next.revision))
        case .conflict(let current):
            let latest: JarvisVoiceSettings?
            if let current { latest = current } else { latest = try? await client.voiceSettings() }
            guard started == generation else { throw CancellationError() }
            if let latest { applyVoice(latest) }
            return .conflict(latest.map { .init(value: JarvisVoiceValues($0), revision: $0.revision) })
        }
    }

    private func applyVoice(_ next: JarvisVoiceSettings) {
        voice.value = next
        voice.failure = nil
        voice.loadedAt = now()
    }

    // MARK: Reminders

    /// Cancels one reminder after the owner confirmed it. A recurring reminder needs the explicit scope.
    @discardableResult
    public func cancelReminder(_ reminder: JarvisReminder, scope: JarvisReminderCancelScope) async -> WriteOutcome {
        guard let client else { return .unavailable }
        guard !writing else { return .conflict }
        let started = generation
        writing = true
        defer { writing = false }
        do {
            let result = try await client.cancelReminder(reminder, scope: scope)
            guard started == generation else { return .unavailable }
            switch result {
            case .cancelled:
                reminderMessage[reminder.id] = nil
                await loadRemindersAfterWrite()
                return .saved
            case .rejected(let code, let current):
                reminderMessage[reminder.id] = code
                if let current { replaceReminder(current) } else { await loadRemindersAfterWrite() }
                return .conflict
            }
        } catch {
            guard started == generation else { return .unavailable }
            let failure = JarvisInsightsFailure(error)
            reminderMessage[reminder.id] = "failed"
            onFailure?(error)
            return .failed(failure)
        }
    }

    private func loadRemindersAfterWrite() async {
        reminders.isLoading = false
        await loadReminders()
    }

    private func replaceReminder(_ current: JarvisReminder) {
        guard var list = reminders.value else { return }
        let items = list.reminders.map { $0.id == current.id ? current : $0 }
        list = JarvisReminderList(available: list.available, reminders: items)
        reminders.value = list
    }

    // MARK: Outreach feedback

    /// What the note box shows for a message: the owner's unsaved edit when there is one, else the saved note.
    public func outreachNote(for record: JarvisOutreachRecord) -> String {
        outreachDrafts[record.id] ?? record.ratingNote ?? ""
    }

    /// Whether the owner has typed in this message's note box since it was last saved.
    public func hasOutreachDraft(_ id: String) -> Bool { outreachDrafts[id] != nil }

    public func setOutreachNote(_ text: String, for id: String) { outreachDrafts[id] = text }

    public func discardOutreachNote(for id: String) { outreachDrafts[id] = nil }

    /// One tap on Useful or Not useful. The note sent is the one the owner typed for this message, if any; otherwise
    /// none is sent, so a note written for the opposite rating is never carried over a switch. The draft is dropped once
    /// the server holds that note (a confirmed save, or a save whose linked mirror failed: the message's own note is
    /// saved then). A note typed or changed while the save ran is never dropped, and every other outcome keeps it.
    @discardableResult
    public func rateOutreachWithDraft(_ record: JarvisOutreachRecord, up: Bool) async -> WriteOutcome {
        let typed = outreachDrafts[record.id]
        let sent = typed?.trimmingCharacters(in: .whitespacesAndNewlines)
        let outcome = await rateOutreach(record, up: up, note: (sent?.isEmpty ?? true) ? nil : sent)
        if outcome == .saved || outcome == .partiallySaved { dropDraft(record.id, ifUnchangedFrom: typed) }
        return outcome
    }

    /// Drops the draft only while it is still exactly what was typed when it was sent.
    private func dropDraft(_ id: String, ifUnchangedFrom typed: String?) {
        guard let typed, outreachDrafts[id] == typed else { return }
        outreachDrafts[id] = nil
    }

    /// Drops a draft that says what a thumb already holds, however it is spelled around the edges.
    private func dropDraft(_ id: String, matching note: String?) {
        guard let draft = outreachDrafts[id]?.trimmingCharacters(in: .whitespacesAndNewlines),
              draft == (note ?? "") else { return }
        outreachDrafts[id] = nil
    }

    /// Saves the rating with its note. `.saved` means the server returned the same message with the rating sent; then
    /// the list shows that message at once and reads again. Any other answer is `.failed` and changes nothing on screen.
    /// A thumb saved earlier but not yet mirrored stays on offer when this save fails, because the failure says nothing
    /// about it.
    @discardableResult
    public func rateOutreach(_ record: JarvisOutreachRecord, up: Bool, note: String?) async -> WriteOutcome {
        guard let client else { return .unavailable }
        if let note, JarvisOutreachRecord.noteProblem(note.trimmingCharacters(in: .whitespacesAndNewlines)) != nil {
            return .invalid
        }
        guard !ratingInFlight.contains(record.id) else { return .conflict }
        let started = generation
        ratingFailure = nil
        let earlier = unconfirmedRatings[record.id]
        unconfirmedRatings[record.id] = nil
        ratingInFlight.insert(record.id)
        defer { if started == generation { ratingInFlight.remove(record.id) } }
        do {
            let updated = try await client.rateOutreach(id: record.id, up: up, note: note)
            guard started == generation else { return .unavailable }
            outreachVersion += 1
            outreachConfirmed[updated.id] = (updated, outreachVersion)
            if var items = outreach.value, let index = items.firstIndex(where: { $0.id == updated.id }) {
                items[index] = updated
                outreach.value = items
            }
            if updated.itemId != nil { linkedItemRatingVersion += 1 }
            await loadOutreach()
            return .saved
        } catch JarvisInsightsError.linkedFeedbackUnavailable {
            guard started == generation else { return .unavailable }
            // The message's own rating and note are saved. Show it as reviewed at once, with no rated time because the
            // server has not told us one, and remember exactly what was sent. Then read the saved state: if that read
            // fails, the retry stays on offer, because nothing yet says the saved state has changed.
            let sent = note?.trimmingCharacters(in: .whitespacesAndNewlines)
            unconfirmedRatings[record.id] = UnconfirmedRating(up: up, note: (sent?.isEmpty ?? true) ? nil : sent)
            outreachVersion += 1
            unconfirmedVersion[record.id] = outreachVersion
            let base = outreach.value?.first { $0.id == record.id } ?? record
            let shown = base.rated(up: up, note: (sent?.isEmpty ?? true) ? nil : sent)
            outreachConfirmed[record.id] = (shown, outreachVersion)
            if var items = outreach.value, let index = items.firstIndex(where: { $0.id == record.id }) {
                items[index] = shown
                outreach.value = items
            }
            if record.itemId != nil { linkedItemRatingVersion += 1 }
            await loadOutreach()
            return .partiallySaved
        } catch {
            guard started == generation else { return .unavailable }
            if unconfirmedRatings[record.id] == nil { unconfirmedRatings[record.id] = earlier }
            ratingFailure = record.id
            onFailure?(error)
            return .failed(JarvisInsightsFailure(error))
        }
    }

    /// Whether the retry applies to this message: it shows the thumb and note whose linked rating is unconfirmed, or no
    /// read has finished since the partial save, so nothing says another device changed it. Once a later read shows a
    /// different thumb or note, the hint and the retry no longer apply.
    public func hasUnconfirmedRating(_ record: JarvisOutreachRecord) -> Bool {
        guard let pending = unconfirmedRatings[record.id] else { return false }
        if Self.matches(record, pending) { return true }
        return lastGoodReadBegan < (unconfirmedVersion[record.id] ?? 0)
    }

    /// Sends the unconfirmed thumb and note again, unchanged, but only after reading the list and finding the message
    /// still holding exactly that thumb and note. Otherwise the newer state wins and nothing is sent.
    @discardableResult
    public func retryUnconfirmedRating(id: String) async -> WriteOutcome {
        guard let client else { return .unavailable }
        guard let pending = unconfirmedRatings[id] else { return .unchanged }
        guard !ratingInFlight.contains(id) else { return .conflict }
        let started = generation
        // A fresh read of its own: the shared list read may already be in flight and older than a change elsewhere.
        let fresh: [JarvisOutreachRecord]
        do {
            fresh = try await client.outreach()
        } catch {
            guard started == generation else { return .unavailable }
            onFailure?(error)
            return .failed(JarvisInsightsFailure(error))
        }
        guard started == generation else { return .unavailable }
        guard let current = fresh.first(where: { $0.id == id }), Self.matches(current, pending) else {
            unconfirmedRatings[id] = nil
            unconfirmedVersion[id] = nil
            dropDraft(id, matching: pending.note)
            await loadOutreach()
            return .superseded
        }
        let outcome = await rateOutreach(current, up: pending.up, note: pending.note)
        if case .failed = outcome, started == generation, unconfirmedRatings[id] == nil { unconfirmedRatings[id] = pending }
        if outcome == .saved || outcome == .partiallySaved { dropDraft(id, matching: pending.note) }
        return outcome
    }

    private static func matches(_ record: JarvisOutreachRecord, _ pending: UnconfirmedRating) -> Bool {
        let note = record.ratingNote?.trimmingCharacters(in: .whitespacesAndNewlines)
        return record.rating == (pending.up ? "up" : "down") && (note?.isEmpty == true ? nil : note) == pending.note
    }
}

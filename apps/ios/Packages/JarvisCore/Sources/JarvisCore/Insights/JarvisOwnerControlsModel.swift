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
/// Reads never write. Writes are explicit single-field commits guarded by the revision the owner saw; a conflict
/// or failure keeps the owner's edit.
@MainActor @Observable
public final class JarvisOwnerControlsModel {
    public enum WriteOutcome: Equatable, Sendable {
        case saved
        case unchanged
        case invalid
        case conflict
        case unavailable
        case failed(JarvisInsightsFailure)
    }

    public enum BudgetEdit: Equatable, Sendable {
        case set(Int)
        case reset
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

    public private(set) var budgetEdit: BudgetEdit?
    public private(set) var budgetBaseRevision: String?
    public private(set) var voiceEdit = JarvisVoiceSettingsPatch()
    public private(set) var voiceBaseRevision: String?
    public private(set) var writing = false
    public private(set) var writeFailure: JarvisInsightsFailure?
    public private(set) var reminderMessage: [String: String] = [:]
    public private(set) var ratingFailure: String?

    @ObservationIgnored private var client: JarvisOwnerControlsClient?
    @ObservationIgnored private var generation = 0
    @ObservationIgnored private let now: @Sendable () -> Date
    @ObservationIgnored private var onFailure: (@MainActor (Error) -> Void)?

    public init(client: JarvisOwnerControlsClient? = nil, now: @escaping @Sendable () -> Date = { Date() }) {
        self.client = client
        self.now = now
    }

    public func bind(client: JarvisOwnerControlsClient?, onFailure: (@MainActor (Error) -> Void)? = nil) {
        self.client = client
        self.onFailure = onFailure ?? self.onFailure
    }

    /// Sign-out or a new session: nothing from the last owner is kept.
    public func resetSession() {
        generation += 1
        watches = .init(); spending = .init(); summary = .init(); inbox = .init(); limits = .init()
        reminders = .init(); outreach = .init(); piBudget = .init(); voice = .init()
        budgetEdit = nil; budgetBaseRevision = nil
        voiceEdit = JarvisVoiceSettingsPatch(); voiceBaseRevision = nil
        writing = false; writeFailure = nil; reminderMessage = [:]; ratingFailure = nil
    }

    // MARK: Reads (never write)

    private func run<Value: Equatable & Sendable>(
        _ slot: ReferenceWritableKeyPath<JarvisOwnerControlsModel, JarvisOwnerSlot<Value>>,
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
            if let value { self[keyPath: slot].value = value }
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
    public func loadOutreach() async { await run(\.outreach) { try await $0.outreach() } }

    public func loadPiBudget() async {
        await run(\.piBudget) { try await $0.piBudget() }
        if budgetEdit == nil { budgetBaseRevision = nil }
    }

    public func loadVoice() async {
        await run(\.voice) { try await $0.voiceSettings() }
        if voiceEdit.isEmpty { voiceBaseRevision = nil }
    }

    // MARK: PI monthly budget

    public var displayedBudget: Int? {
        switch budgetEdit {
        case .set(let value): value
        case .reset: piBudget.value?.defaultCapDkk
        case nil: piBudget.value?.effectiveCapDkk
        }
    }

    public var isBudgetStale: Bool {
        guard budgetEdit != nil, let revision = piBudget.value?.revision else { return false }
        return budgetBaseRevision != revision
    }

    public var isBudgetDirty: Bool {
        guard let edit = budgetEdit, let saved = piBudget.value else { return false }
        switch edit {
        case .set(let value): return value != saved.effectiveCapDkk || !saved.overridden
        case .reset: return saved.overridden
        }
    }

    public func stageBudget(_ edit: BudgetEdit) {
        guard let saved = piBudget.value else { return }
        if budgetEdit == nil { budgetBaseRevision = saved.revision }
        budgetEdit = edit
        writeFailure = nil
    }

    public func discardBudget() { budgetEdit = nil; budgetBaseRevision = nil; writeFailure = nil }

    /// "Changed elsewhere": keep my value, based on what is saved now.
    public func keepMyBudget() { if budgetEdit != nil { budgetBaseRevision = piBudget.value?.revision } }

    @discardableResult
    public func commitBudget() async -> WriteOutcome {
        guard let client, let saved = piBudget.value else { return .unavailable }
        guard let edit = budgetEdit else { return .unchanged }
        guard !writing, !isBudgetStale else { return .conflict }
        let cap: Int?
        switch edit {
        case .set(let value):
            guard saved.range.contains(value) else { return .invalid }
            cap = value
        case .reset:
            cap = nil
        }
        guard isBudgetDirty else { discardBudget(); return .unchanged }
        let started = generation
        writing = true
        writeFailure = nil
        defer { writing = false }
        do {
            switch try await client.updatePiBudget(monthlyCapDkk: cap, expectedRevision: saved.revision) {
            case .saved(let next):
                guard started == generation else { return .unavailable }
                piBudget.value = next
                piBudget.failure = nil
                piBudget.loadedAt = now()
                discardBudget()
                return .saved
            case .conflict(let current):
                guard started == generation else { return .unavailable }
                if let current { piBudget.value = current } else { await loadPiBudget() }
                return .conflict
            }
        } catch {
            guard started == generation else { return .unavailable }
            let failure = JarvisInsightsFailure(error)
            writeFailure = failure
            onFailure?(error)
            return .failed(failure)
        }
    }

    // MARK: Voice (this iPhone)

    public var isVoiceStale: Bool {
        guard !voiceEdit.isEmpty, let revision = voice.value?.revision else { return false }
        return voiceBaseRevision != revision
    }

    public func editVoice(_ mutation: (inout JarvisVoiceSettingsPatch) -> Void) {
        guard let saved = voice.value else { return }
        if voiceEdit.isEmpty { voiceBaseRevision = saved.revision }
        var next = voiceEdit
        mutation(&next)
        voiceEdit = next.normalized(against: saved)
        if voiceEdit.isEmpty { voiceBaseRevision = nil }
        writeFailure = nil
    }

    public func discardVoice() { voiceEdit = JarvisVoiceSettingsPatch(); voiceBaseRevision = nil; writeFailure = nil }
    public func keepMyVoice() { if !voiceEdit.isEmpty { voiceBaseRevision = voice.value?.revision } }

    @discardableResult
    public func commitVoice() async -> WriteOutcome {
        guard let client, let saved = voice.value else { return .unavailable }
        guard !voiceEdit.isEmpty else { return .unchanged }
        guard !writing, !isVoiceStale else { return .conflict }
        let started = generation
        writing = true
        writeFailure = nil
        defer { writing = false }
        do {
            switch try await client.updateVoiceSettings(voiceEdit, expectedRevision: saved.revision) {
            case .saved(let next):
                guard started == generation else { return .unavailable }
                voice.value = next
                voice.failure = nil
                voice.loadedAt = now()
                discardVoice()
                return .saved
            case .conflict(let current):
                guard started == generation else { return .unavailable }
                if let current {
                    voice.value = current
                    voiceEdit = voiceEdit.normalized(against: current)
                    if voiceEdit.isEmpty { voiceBaseRevision = nil }
                } else {
                    await loadVoice()
                }
                return .conflict
            }
        } catch {
            guard started == generation else { return .unavailable }
            let failure = JarvisInsightsFailure(error)
            writeFailure = failure
            onFailure?(error)
            return .failed(failure)
        }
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

    @discardableResult
    public func rateOutreach(_ record: JarvisOutreachRecord, up: Bool, note: String?) async -> WriteOutcome {
        guard let client else { return .unavailable }
        if let note, note.trimmingCharacters(in: .whitespacesAndNewlines).count > JarvisOutreachRecord.noteLimit {
            return .invalid
        }
        let started = generation
        ratingFailure = nil
        do {
            let updated = try await client.rateOutreach(id: record.id, up: up, note: note)
            guard started == generation else { return .unavailable }
            if var items = outreach.value, let index = items.firstIndex(where: { $0.id == updated.id }) {
                items[index] = updated
                outreach.value = items
            }
            return .saved
        } catch {
            guard started == generation else { return .unavailable }
            ratingFailure = record.id
            onFailure?(error)
            return .failed(JarvisInsightsFailure(error))
        }
    }
}
